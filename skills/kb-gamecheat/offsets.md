# offsets · 结构与偏移定位、版本更新后重定位

## 1 找本地玩家基址

1. CE 附加目标进程 → 精确值扫描当前坐标（浮点，`x,y,z` 连续三个 float）
2. 走动，过滤变动值 → 得到坐标数组地址
3. 对该地址做「找出是什么访问了此地址」→ 记下 `movss [rcx+0x150], xmm0` 这类访问指令
4. 回溯 `rcx` 来源 → 一级级记录偏移，得到指针链，如
   `base + 0x0F2A3B40 -> +0x18 -> +0x8 -> +0x150`

## 2 找实体列表

| 手段 | 做法 |
| --- | --- |
| 特征值扫描 | 已知玩家与敌人模型名/骨骼指针唯一值 |
| 数组扫描 | 相邻实体结构间距固定（`0x8` 指针数组或 `0x1A0` 结构体），按 stride 遍历 |
| 视角矩阵反查 | 找 4x4 矩阵（16 个 float，最后一行 `0 0 0 1`），回溯引用它的渲染函数 |
| 血量反查 | 扫描当前血量 100 → 受伤变值 → 定位到实体结构偏移 |

## 3 视图矩阵

- 扫描 `0.001 ~ 1.0` 范围内的 float 阵，转视角时整块变化
- 验证：随机取一个已知世界坐标，用该矩阵手算屏幕点是否落在目标上
- 常见偏移：UE4 `0x...PlayerCameraManager + 0x490`，Unity `Camera.worldToCameraMatrix`

## 4 结构体恢复

```c
typedef struct _ENTITY {
    char     pad0[0x08];
    uint64_t vtable;        // 0x08 虚表
    char     pad1[0x36C];
    int      team;          // 0x37C 队伍
    int      health;        // 0x380 血量
    Vec3     origin;        // 0x384 坐标
    Vec3     velocity;      // 0x390 速度
    uint64_t boneMatrix;    // 0x3A8 骨骼矩阵指针
} ENTITY;
```

用 CE 的结构体分析 + IDA 交叉引用补字段，一次只确认一个字段，别猜。

## 5 特征码重定位（版本更新后自动找偏移）

```cpp
// 用一段稳定字节模式定位函数，再按指令偏移取结构地址
// 模式来自 IDA：找 48 8B 05 ?? ?? ?? ?? 48 8B 88 ?? ?? ?? ?? 的引用点
struct Pattern { std::vector<int> bytes; std::string mask; }; // mask: "x??xx"

uintptr_t Scan(uintptr_t base, size_t size, const Pattern& p) {
    auto* m = reinterpret_cast<uint8_t*>(base);
    for (size_t i = 0; i + p.bytes.size() < size; ++i) {
        bool ok = true;
        for (size_t j = 0; j < p.bytes.size(); ++j) {
            if (p.mask[j] == 'x' && m[i + j] != (uint8_t)p.bytes[j]) { ok = false; break; }
        }
        if (ok) return base + i;
    }
    return 0;
}

// 命中后：相对偏移指令 -> 目标地址
// call/jmp rel32：target = hit + 5 + *(int32_t*)(hit + 1)
// mov rax, [rip+disp32]：target = hit + 7 + *(int32_t*)(hit + 3)
```

流程：IDA 里对 `viewMatrix` / 实体列表写访问点做特征 → 上线后 `Scan` 得指令地址 → 解 rip 相对 → 得到运行时地址 → 减去模块基址得到新偏移。

## 6 偏移表维护

```json
{
  "version": "1.2.3",
  "clientSize": 123456789,
  "offsets": {
    "viewMatrix": "0x0F2A3B40",
    "entityList": "0x0F1B2C30",
    "localPlayer": ["0x0F1B2C30", "0x18", "0x8"],
    "team": "0x37C",
    "health": "0x380",
    "origin": "0x384",
    "boneMatrix": "0x3A8"
  },
  "pattern": {
    "viewMatrix": { "sig": "488B05????????488B88", "deref": "rip32@3+7" }
  }
}
```

- 启动时先读 `clientSize`/版本号匹配，不匹配就走特征码重定位并回写
- 偏移失效的典型表现：读到全 0、坐标乱跳、W2S 结果飘到屏幕外

## 7 验证顺序

1. 模块基址正确（前 2 字节 `MZ`）
2. 玩家坐标随走动线性变化
3. 视图矩阵：静止时不变、转视角时整块变化
4. W2S：自机坐标投影到屏幕中心附近
5. 实体列表：数量稳定、坐标合理
6. 自瞄：单帧位移 < 40px
