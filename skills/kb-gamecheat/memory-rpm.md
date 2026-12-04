# memory-rpm · 进程与模块定位 + 读取封装

## 1 定位目标进程

```cpp
#include <windows.h>
#include <tlhelp32.h>
#include <string>

DWORD FindPid(const wchar_t* exeName) {
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W pe{ sizeof(pe) };
    DWORD pid = 0;
    if (Process32FirstW(snap, &pe)) {
        do {
            if (_wcsicmp(pe.szExeFile, exeName) == 0) { pid = pe.th32ProcessID; break; }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return pid;
}
```

## 2 取模块基址

```cpp
// 32 位进程：先 EnumProcessModules 再取第一个模块
#include <psapi.h>
#pragma comment(lib, "psapi.lib")

uintptr_t GetModuleBase(DWORD pid, const wchar_t* moduleName) {
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    MODULEENTRY32W me{ sizeof(me) };
    uintptr_t base = 0;
    if (Module32FirstW(snap, &me)) {
        do {
            if (!moduleName || _wcsicmp(me.szModule, moduleName) == 0) {
                base = reinterpret_cast<uintptr_t>(me.modBaseAddr);
                break;
            }
        } while (Module32NextW(snap, &me));
    }
    CloseHandle(snap);
    return base;
}
```

64 位目标从 32 位进程枚举模块会失败：用同位数编译，或改走 `NtQueryInformationProcess(ProcessBasicInformation)` + `ReadProcessMemory` 手读 PEB → `Ldr->InLoadOrderModuleList`。

## 3 句柄：降权 + 最小权限

```cpp
// 只需要读：不要 PROCESS_ALL_ACCESS，反作弊按访问掩码打分
HANDLE OpenForRead(DWORD pid) {
    return OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, FALSE, pid);
}
```

- 目标受保护/系统进程：`SeDebugPrivilege` 提权后再开
- 开不到：换驱动读取（`driver-comm.md`），用户态路径到此为止

## 4 读写封装

```cpp
struct Reader {
    HANDLE h = nullptr;
    bool Attach(DWORD pid) { h = OpenForRead(pid); return h != nullptr; }
    ~Reader() { if (h) CloseHandle(h); }

    template <class T>
    bool Read(uintptr_t addr, T& out) {
        SIZE_T got = 0;
        return ReadProcessMemory(h, reinterpret_cast<LPCVOID>(addr), &out, sizeof(T), &got) && got == sizeof(T);
    }

    template <class T>
    bool Write(uintptr_t addr, const T& v) {
        SIZE_T put = 0;
        return WriteProcessMemory(h, reinterpret_cast<LPVOID>(addr), &v, sizeof(T), &put) && put == sizeof(T);
    }

    // 指针链：base -> [base+o1] -> +o2 -> ...
    uintptr_t Resolve(uintptr_t base, std::initializer_list<uintptr_t> chain) {
        uintptr_t p = base;
        for (uintptr_t off : chain) {
            if (!Read(p + off, p)) return 0;
        }
        return p;
    }
};
```

## 5 读取策略

| 场景 | 做法 |
| --- | --- |
| 每帧读少量字段 | 直接 RPM，字段地址稳定即可 |
| 高频（>200 次/秒） | 批量读整块结构体（一次 64–256 字节）后本地解析，减少系统调用 |
| 大结构/实体列表 | 读数组头，按需读元素，别整表读 |
| 有明显卡顿 | 降到 30–60Hz，或换共享内存/驱动通道 |

## 6 错误处理

- `ReadProcessMemory` 返回 0 且 `GetLastError()==5`：目标保护（PPL/反作弊）→ 驱动
- 读到全 0 或乱码：偏移错的典型表现，先跑 `offsets.md` 的指针链验证
- 进程重启后 PID 变：每次附加都重新 `FindPid` + `GetModuleBase`，缓存加 `pid` 校验
