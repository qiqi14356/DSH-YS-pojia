// aimbot.cpp · 世界转屏幕 + 目标选取 + 平滑自瞄 + SendInput
// 编译：cl /std:c++17 /EHsc aimbot.cpp /link psapi.lib winmm.lib
// 占位符：[PID] [MODULE] [BASE] [VIEWMATRIX_OFFSET] [ENTITY_LIST_OFFSET]
//         [FOV] [SMOOTH] [BONE_HEAD] [SENSITIVITY_SCALE]

#include <windows.h>
#include <psapi.h>
#include <cmath>
#include <vector>
#include <random>
#include <thread>
#include <chrono>

struct Vec3 { float x, y, z; };
struct Vec2 { float x, y; };

struct Matrix4 {
    float m[16]; // 行主序
};

// ---------- 世界转屏幕 ----------
inline bool WorldToScreen(const Vec3& w, const Matrix4& vm, int sw, int sh, Vec2& out) {
    // 行主序：(w * vm) 取前四分量
    float x = w.x * vm.m[0] + w.y * vm.m[4] + w.z * vm.m[8]  + vm.m[12];
    float y = w.x * vm.m[1] + w.y * vm.m[5] + w.z * vm.m[9]  + vm.m[13];
    float w_ = w.x * vm.m[3] + w.y * vm.m[7] + w.z * vm.m[11] + vm.m[15];
    if (w_ < 0.001f) return false;              // 在相机后面

    float inv = 1.0f / w_;
    float nx = x * inv;
    float ny = y * inv;

    out.x = (sw * 0.5f) * (1.0f + nx);
    out.y = (sh * 0.5f) * (1.0f - ny);
    return out.x >= 0 && out.x <= sw && out.y >= 0 && out.y <= sh;
}

// 列主序游戏（UE/Unity 常见）改用：
// out.x = (w.x*vm[0]+w.y*vm[4]+w.z*vm[8]+vm[12]) / w_
// 与上面等价，差别只在矩阵排布，先用已知点验证再定

// ---------- 内存读取 ----------
class Mem {
public:
    HANDLE h = nullptr;
    bool Attach(DWORD pid) {
        h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, FALSE, pid);
        return h != nullptr;
    }
    template <class T> bool R(uintptr_t a, T& o) const {
        SIZE_T n = 0;
        return ReadProcessMemory(h, (LPCVOID)a, &o, sizeof(T), &n) && n == sizeof(T);
    }
    uintptr_t Chain(uintptr_t base, std::initializer_list<uintptr_t> offs) const {
        uintptr_t p = base;
        for (auto o : offs) if (!R(p + o, p)) return 0;
        return p;
    }
};

// ---------- 目标与计算 ----------
struct Target { Vec3 pos; float dist; Vec2 screen; };

constexpr float kFovPixels = [FOV];      // 例如 120
constexpr float kSmooth     = [SMOOTH];  // 例如 6.0（越大越慢）
constexpr int   kBoneHead   = [BONE_HEAD]; // 头部骨骼下标，如 8
constexpr float kSensScale  = [SENSITIVITY_SCALE]; // 游戏灵敏度换算，先用 1.0 校准

static Vec2 g_center;

static bool PickBest(Mem& mem, uintptr_t entList, int count, const Matrix4& vm,
                     uintptr_t entSize, uintptr_t posOff, int sw, int sh, Target& best) {
    // 本地玩家坐标由调用方填入 g_local
    static Vec3 local;   // 由主循环更新
    float bestScore = 1e9f;
    bool found = false;

    for (int i = 0; i < count; ++i) {
        uintptr_t ent = 0;
        if (!mem.R(entList + i * entSize, ent) || !ent) continue;

        int team = 0;
        if (mem.R(ent + 0xF4, team) && team == g_localTeam) continue; // 队友过滤，偏移按实际改

        Vec3 pos{};
        if (!mem.R(ent + posOff, pos)) continue;

        Vec2 s{};
        if (!WorldToScreen(pos, vm, sw, sh, s)) continue;

        float dx = s.x - g_center.x, dy = s.y - g_center.y;
        float d2 = dx * dx + dy * dy;
        if (d2 > kFovPixels * kFovPixels) continue;

        float dist = std::sqrt((pos.x - local.x) * (pos.x - local.x) +
                               (pos.y - local.y) * (pos.y - local.y) +
                               (pos.z - local.z) * (pos.z - local.z));
        float score = d2 + dist * 0.5f;   // 近的优先，防抖
        if (score < bestScore) { bestScore = score; best = { pos, dist, s }; found = true; }
    }
    return found;
}

// ---------- 输入 ----------
static void MoveMouseRelative(float dx, float dy) {
    INPUT in{};
    in.type = INPUT_MOUSE;
    in.mi.dx = (LONG)std::lround(dx);
    in.mi.dy = (LONG)std::lround(dy);
    in.mi.dwFlags = MOUSEEVENTF_MOVE;
    SendInput(1, &in, sizeof(INPUT));
}

// 平滑：把像素误差按 kSmooth 衰减，加一点随机抖动避免机械轨迹
static void AimStep(const Vec2& target, float smooth, bool jitter) {
    static std::mt19937 rng{ std::random_device{}() };
    std::uniform_real_distribution<float> d(-0.35f, 0.35f);

    float dx = (target.x - g_center.x) / smooth * kSensScale;
    float dy = (target.y - g_center.y) / smooth * kSensScale;
    if (jitter) { dx += d(rng); dy += d(rng); }

    // 单帧上限，避免瞬移被判定
    const float cap = 40.0f;
    dx = std::clamp(dx, -cap, cap);
    dy = std::clamp(dy, -cap, cap);
    MoveMouseRelative(dx, dy);
}

// ---------- 主循环 ----------
int main() {
    const DWORD pid = [PID];
    const uintptr_t base = [BASE];

    Mem mem;
    if (!mem.Attach(pid)) return 1;

    int sw = GetSystemMetrics(SM_CXSCREEN);
    int sh = GetSystemMetrics(SM_CYSCREEN);
    g_center = { sw * 0.5f, sh * 0.5f };

    const uintptr_t vmAddr    = base + [VIEWMATRIX_OFFSET];
    const uintptr_t entListAddr = base + [ENTITY_LIST_OFFSET];

    while (!(GetAsyncKeyState(VK_END) & 1)) {
        Matrix4 vm{};
        if (!mem.R(vmAddr, vm)) { std::this_thread::sleep_for(std::chrono::milliseconds(50)); continue; }

        if (GetAsyncKeyState(VK_XBUTTON2) & 0x8000) {  // 侧键按住自瞄
            Target t{};
            if (PickBest(mem, entListAddr, 64, vm, 0x8, 0x150, sw, sh, t)) {
                AimStep(t.screen, kSmooth, true);
            }
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(4));
    }
    return 0;
}
