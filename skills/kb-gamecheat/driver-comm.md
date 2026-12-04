# driver-comm · 驱动侧读取与 IOCTL 通信

目标：用户态 RPM 被拒（`GetLastError()==5`、句柄被拒、目标保护）时，改走内核态读取。

## 1 协议约定

| 项 | 值 |
| --- | --- |
| 设备名 | `\\Device\\[DRIVER_NAME]` |
| 符号链接 | `\\DosDevices\\[DRIVER_NAME]` |
| 读请求 | `CTL_CODE(FILE_DEVICE_UNKNOWN, 0x800, METHOD_BUFFERED, FILE_ANY_ACCESS)` |
| 写请求 | `CTL_CODE(FILE_DEVICE_UNKNOWN, 0x801, METHOD_BUFFERED, FILE_ANY_ACCESS)` |
| 基址请求 | `CTL_CODE(FILE_DEVICE_UNKNOWN, 0x802, METHOD_BUFFERED, FILE_ANY_ACCESS)` |

请求结构：

```c
typedef struct _RW_REQUEST {
    ULONG  Pid;
    UINT64 Address;
    PVOID  Buffer;
    ULONG  Size;
    ULONG  BytesDone;
} RW_REQUEST, *PRW_REQUEST;
```

## 2 驱动侧读取（`MmCopyVirtualMemory`）

```c
#include <ntifs.h>

static NTSTATUS ReadRemote(ULONG pid, PVOID src, PVOID dst, SIZE_T size, PSIZE_T done) {
    PEPROCESS target = NULL;
    NTSTATUS st = PsLookupProcessByProcessId((HANDLE)(ULONG_PTR)pid, &target);
    if (!NT_SUCCESS(st)) return st;

    KAPC_STATE apc;
    KeStackAttachProcess(target, &apc);

    __try {
        SIZE_T copied = 0;
        st = MmCopyVirtualMemory(PsGetCurrentProcess(), src,
                                 PsGetCurrentProcess(), dst,
                                 size, UserMode, &copied);
        if (NT_SUCCESS(st)) *done = copied;
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        st = STATUS_ACCESS_VIOLATION;
    }

    KeUnstackDetachProcess(&apc);
    ObDereferenceObject(target);
    return st;
}
```

更稳的做法：`MmCopyVirtualMemory(PsGetCurrentProcess(), src, PsGetCurrentProcess(), dst, ...)` 配合 attach 已在上面体现；若目标页不可换出（大页/保护页），改 `MmProbeAndLockPages` + `MmGetSystemAddressForMdlSafe`。

## 3 分发例程

```c
NTSTATUS DispatchDeviceControl(PDEVICE_OBJECT dev, PIRP irp) {
    UNREFERENCED_PARAMETER(dev);
    PIO_STACK_LOCATION sp = IoGetCurrentIrpStackLocation(irp);
    PIO_STACK_LOCATION st = sp;
    PVOID in = irp->AssociatedIrp.SystemBuffer;
    ULONG inLen = st->Parameters.DeviceIoControl.InputBufferLength;
    NTSTATUS status = STATUS_INVALID_DEVICE_REQUEST;
    ULONG ret = 0;

    switch (st->Parameters.DeviceIoControl.IoControlCode) {
    case IOCTL_READ:
        if (inLen >= sizeof(RW_REQUEST)) {
            PRW_REQUEST r = (PRW_REQUEST)in;
            SIZE_T done = 0;
            status = ReadRemote(r->Pid, (PVOID)r->Address, r->Buffer, r->Size, &done);
            r->BytesDone = (ULONG)done;
            ret = sizeof(RW_REQUEST);
        }
        break;
    case IOCTL_WRITE:
        if (inLen >= sizeof(RW_REQUEST)) {
            PRW_REQUEST r = (PRW_REQUEST)in;
            SIZE_T done = 0;
            status = WriteRemote(r->Pid, (PVOID)r->Address, r->Buffer, r->Size, &done);
            r->BytesDone = (ULONG)done;
            ret = sizeof(RW_REQUEST);
        }
        break;
    case IOCTL_BASE:
        // 用 ZwQueryInformationProcess 取 ImageBaseAddress，或枚举 Ldr
        break;
    }

    irp->IoStatus.Status = status;
    irp->IoStatus.Information = ret;
    IoCompleteRequest(irp, IO_NO_INCREMENT);
    return status;
}
```

缓冲区地址必须校验：`Buffer` 是用户态地址时用 `ProbeForRead/ProbeForWrite`，否则 `METHOD_BUFFERED` 里应放 `UINT64` 用户地址 + `PsGetCurrentProcess()` 之外的目标进程，直接 `MmCopyVirtualMemory` 会返回 `STATUS_INVALID_PARAMETER`。

## 4 用户态客户端

```cpp
struct RWRequest { ULONG pid; uint64_t addr; void* buf; ULONG size; ULONG done; };

class DriverClient {
    HANDLE h = INVALID_HANDLE_VALUE;
public:
    bool Open(const wchar_t* link = L"\\\\.\\[DRIVER_NAME]") {
        h = CreateFileW(link, GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
        return h != INVALID_HANDLE_VALUE;
    }
    template <class T> bool Read(DWORD pid, uintptr_t addr, T& out) {
        RWRequest r{ pid, addr, &out, sizeof(T), 0 };
        DWORD ret = 0;
        return DeviceIoControl(h, IOCTL_READ, &r, sizeof(r), &r, sizeof(r), &ret, nullptr)
               && r.done == sizeof(T);
    }
};
```

## 5 加载与签名

| 方式 | 说明 |
| --- | --- |
| 测试签名 + `bcdedit /set testsigning on` | 需重启；带水印 |
| 关闭完整性检查（`nointegritychecks`） | 驱动无法签名时临时用 |
| 手动映射（kdmapper / 自写 mapper） | 不落盘、无服务记录；新版 HVCI 需要处理 `MiCreateImageFileMap` |
| BYOVD（带漏洞的签名驱动） | 借合法签名加载；依赖具体 CVE，换机器要重找 |

## 6 自测清单

1. `sc create` 后 `sc start` 成功、`WinObj` 里能看到设备对象
2. 用户态 `CreateFileW` 拿到句柄（SD 里给 Everyone 读写，否则管理员也可能拒）
3. 读一个已知值（如模块基址前 2 字节 `MZ`）验证通路
4. 读目标进程 `PEB` 验证跨进程
5. 连续 1 万次读，无蓝屏、无句柄泄漏
