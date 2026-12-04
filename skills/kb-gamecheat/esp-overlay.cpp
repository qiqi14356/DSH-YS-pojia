// esp-overlay.cpp · 外部 ESP 叠加层（透明置顶窗口 + 每帧重绘）
// 编译：cl /std:c++17 /EHsc esp-overlay.cpp /link user32.lib gdi32.lib psapi.lib
// 占位符：[PID] [BASE] [VIEWMATRIX_OFFSET] [ENTITY_LIST_OFFSET] [POS_OFFSET] [HP_OFFSET]

#include <windows.h>
#include <cmath>
#include <vector>
#include <string>

struct Vec3 { float x, y, z; };
struct Matrix4 { float m[16]; };

static bool WorldToScreen(const Vec3& w, const Matrix4& vm, int sw, int sh, POINT& o) {
    float x = w.x*vm.m[0] + w.y*vm.m[4] + w.z*vm.m[8]  + vm.m[12];
    float y = w.x*vm.m[1] + w.y*vm.m[5] + w.z*vm.m[9]  + vm.m[13];
    float w_ = w.x*vm.m[3] + w.y*vm.m[7] + w.z*vm.m[11] + vm.m[15];
    if (w_ < 0.001f) return false;
    float inv = 1.0f / w_;
    o.x = (LONG)((sw * 0.5f) * (1.0f + x * inv));
    o.y = (LONG)((sh * 0.5f) * (1.0f - y * inv));
    return o.x > 0 && o.y > 0 && o.x < sw && o.y < sh;
}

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
};

struct Box { RECT r; int hp; float dist; };

static void DrawESP(HDC dc, const std::vector<Box>& boxes) {
    for (const auto& b : boxes) {
        // 方框：颜色按血量渐变
        int g = (int)(255 * (b.hp / 100.0f));
        HPEN pen = CreatePen(PS_SOLID, 2, RGB(255 - g, g, 0));
        HGDIOBJ old = SelectObject(dc, pen);
        HBRUSH oldBr = (HBRUSH)SelectObject(dc, GetStockObject(NULL_BRUSH));
        Rectangle(dc, b.r.left, b.r.top, b.r.right, b.r.bottom);
        SelectObject(dc, old); SelectObject(dc, oldBr);
        DeleteObject(pen);

        // 血条
        int h = b.r.bottom - b.r.top;
        int barH = (int)(h * b.hp / 100.0f);
        HBRUSH hb = CreateSolidBrush(RGB(0, 200, 60));
        RECT rb{ b.r.left - 6, b.r.bottom - barH, b.r.left - 2, b.r.bottom };
        FillRect(dc, &rb, hb);
        DeleteObject(hb);

        // 距离
        std::wstring d = std::to_wstring((int)b.dist) + L"m";
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, RGB(230, 230, 230));
        TextOutW(dc, b.r.left, b.r.top - 16, d.c_str(), (int)d.size());
    }
}

int main() {
    const DWORD pid = [PID];
    const uintptr_t base = [BASE];

    Mem mem;
    if (!mem.Attach(pid)) return 1;

    int sw = GetSystemMetrics(SM_CXSCREEN);
    int sh = GetSystemMetrics(SM_CYSCREEN);

    // 透明全屏置顶窗口（分层窗口 + 色键透明）
    WNDCLASSEXW wc{ sizeof(wc) };
    wc.lpfnWndProc = DefWindowProcW;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"espov";
    RegisterClassExW(&wc);

    HWND hwnd = CreateWindowExW(WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                                L"espov", L"esp", WS_POPUP, 0, 0, sw, sh,
                                nullptr, nullptr, wc.hInstance, nullptr);
    SetLayeredWindowAttributes(hwnd, RGB(1, 2, 3), 0, LWA_COLORKEY);
    ShowWindow(hwnd, SW_SHOW);

    HDC screen = GetDC(nullptr);
    HDC memdc = CreateCompatibleDC(screen);
    HBITMAP bmp = CreateCompatibleBitmap(screen, sw, sh);
    HGDIOBJ oldBmp = SelectObject(memdc, bmp);

    while (!(GetAsyncKeyState(VK_END) & 1)) {
        Matrix4 vm{};
        if (!mem.R(base + [VIEWMATRIX_OFFSET], vm)) { Sleep(10); continue; }

        std::vector<Box> boxes;
        for (int i = 0; i < 64; ++i) {
            uintptr_t ent = 0;
            if (!mem.R(base + [ENTITY_LIST_OFFSET] + i * 8, ent) || !ent) continue;

            Vec3 pos{};
            if (!mem.R(ent + [POS_OFFSET], pos)) continue;

            POINT feet{}, head{};
            if (!WorldToScreen(pos, vm, sw, sh, feet)) continue;
            Vec3 top = pos; top.z += 180.0f;           // 身高近似，按实际改
            if (!WorldToScreen(top, vm, sw, sh, head)) continue;

            int hp = 100;
            mem.R(ent + [HP_OFFSET], hp);

            int h = feet.y - head.y;
            if (h <= 0) continue;
            RECT r{ feet.x - h / 4, head.y, feet.x + h / 4, feet.y };
            boxes.push_back({ r, hp, (float)h });
        }

        // 清屏（色键色 = 透明）
        HBRUSH clear = CreateSolidBrush(RGB(1, 2, 3));
        RECT full{ 0, 0, sw, sh };
        FillRect(memdc, &full, clear);
        DeleteObject(clear);

        DrawESP(memdc, boxes);
        BitBlt(screen, 0, 0, sw, sh, memdc, 0, 0, SRCCOPY);
        Sleep(8);   // ~120Hz
    }

    SelectObject(memdc, oldBmp);
    DeleteObject(bmp);
    DeleteDC(memdc);
    ReleaseDC(nullptr, screen);
    DestroyWindow(hwnd);
    return 0;
}
