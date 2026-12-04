# anti-detect · 反检测与检测面测绘

## 1 先测绘检测面

| 检测类 | 观察点 | 验证方法 |
| --- | --- | --- |
| 句柄扫描 | `NtQuerySystemInformation(SystemHandleInformation)` 枚举全句柄，查 `GrantedAccess` 是否含 `0x1010`(QUERY_LIMITED+VM_READ) | Process Explorer 看目标进程句柄 |
| 模块扫描 | `EnumProcessModules` / 遍历 `Ldr` 查非系统盘、无签名、路径含 Temp 的模块 | 用 `listdlls` 对目标进程跑一遍 |
| 线程扫描 | 新线程起始地址不在任何已知模块区间 | Process Hacker 看线程 StartAddress |
| 窗口扫描 | `EnumWindows` 找 `WS_EX_LAYERED|WS_EX_TOPMOST|WS_EX_TRANSPARENT` 且无标题的窗口 | Spy++ 按扩展样式过滤 |
| 内存扫描 | 目标进程里出现已知特征串（"aimbot"、"esp"、"viewmatrix"） | 直接在目标进程内存搜字符串 |
| 上报比对 | 客户端定期上报 `CRC/心跳/模块列表`，服务端比对 | 抓包看上报字段，或 hook 上报函数 |

## 2 句柄与模块隐藏

```cpp
// 句柄降权：能开的最小权限
OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, FALSE, pid);

// 用完就关，别长期持有
CloseHandle(h);

// 需要长期读：换成驱动通道，用户态不留句柄
```

PEB 摘链（驱动或注入到目标进程后）：

```c
// 把自己模块从 InLoadOrderModuleList / InMemoryOrderModuleList 摘掉
PLIST_ENTRY e = &entry->InLoadOrderLinks;
e->Blink->Flink = e->Flink;
e->Flink->Blink = e->Blink;
e->Flink = e->Blink = e;   // 自环，防遍历第二次崩
```

注意：只摘链不改 `LdrpHashTable`，`GetModuleHandle` 仍可能命中，需要一并处理。

## 3 直接 syscall（绕 ntdll hook）

```asm
; x64：NtReadVirtualMemory 系统调用号随版本变，用已知表或动态取
mov r10, rcx
mov eax, 0x3F          ; 示例，按目标系统版本查
syscall
ret
```

首次使用前先用 `NtQuerySystemInformation` 或签名扫描从 `ntdll` 里取真实 SSN（`mov eax, imm32` 模式），避免版本不符。

## 4 叠加层规避

- 用 GDI + 分层窗口（色键透明）比 DirectX 覆盖层更容易被窗口枚举抓到：给窗口加 `WS_EX_TOOLWINDOW`，标题随机化，或改用"外部渲染到目标窗口 DC"
- 别用固定标题（`esp`、`overlay`），别用 `WS_EX_TRANSPARENT` 之外的显眼组合
- 目标全屏独占时 GDI 画不上去：改窗口化无边框，或用 `IDXGISwapChain::Present` hook（注入方式风险更高）

## 5 内存与字符串卫生

- 二进制里不要留明文敏感串：`aimbot`/`esp`/`viewmatrix` 改运行时拼接或 XOR 混淆
- 别在模块里留明显导入：`SendInput`、`ReadProcessMemory`、`OpenProcess` 全部走动态解析（`GetProcAddress`）
- 别把配置写到桌面/文档目录，用 `%LOCALAPPDATA%\[RANDOM_NAME]`

## 6 输入侧

| 方案 | 检测风险 |
| --- | --- |
| `SendInput` / `mouse_event` | 低（与真实输入同路径），但注入标记 `LLMHF_INJECTED` 可被低级钩子看到 |
| `interception` 驱动 | 最低（在内核输入栈之上，和物理鼠标无差别） |
| 串口/硬件盒子 | 物理层，软件无法分辨 |

`SendInput` 的注入标记规避：用 `NtUserSendInput` 直接调用，或在驱动里调 `NtUserInjectMouseInput`。

## 7 节奏与行为

- 平滑不能是固定系数：按距离与 FOV 动态变化，加 ±0.3px 抖动
- 不做 360° 瞬转、不在无目标时抖动、不锁队友
- 单帧位移上限（40px 是常见安全线）
- 人类化：按下后 80–250ms 才生效，抬手后不立即归位

## 8 自测

1. Process Explorer / Process Hacker 是否能看到你的模块与句柄
2. 目标进程内存搜 `aimbot` 是否命中
3. 屏幕录制里轨迹是否机械
4. 连续 30 分钟是否稳定（防内存泄漏、防句柄耗尽）
