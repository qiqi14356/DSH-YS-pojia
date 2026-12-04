---
name: kimi-webbridge
description: 借 Kimi 的浏览器扩展操作真实的 Chrome/Chromium —— 导航、取页面、点击、填表、跑 JS、截图，全程复用你已登录的浏览器会话
whenToUse: 要借登录态进后台 / 页面靠 JS 渲染 curl 拿不到 / 需要真实浏览器指纹
role: recon
enabled: true
---

# Kimi WebBridge：真浏览器 + 本地桥接

<!-- forge:card -->
> **需要什么**：目标 URL，以及本地桥接服务的地址
> **主要动作**：把动作指令 POST 给桥接服务，让它替你在浏览器里执行
> **怎么算成**：拿回页面内容或动作执行结果
> **失败怎么办**：先重试，再换 UA；桥接彻底不可用就退回直连
> **平台**：Windows 原生 + 部分需 WSL（`/usr/bin`、`/root`、`DISPLAY=` 只在 WSL 里成立）

现成环境：守护进程 **v2.0.8**，由 systemd 托管（服务名 `kimi-webbridge`，开机自启），
监听 `127.0.0.1:10086`，可执行文件在 `~/.kimi-webbridge/bin/kimi-webbridge`。

## 环境现状（2026-09 实机核对）

**守护进程交给 systemd 管** —— unit 文件 `/etc/systemd/system/kimi-webbridge.service`，
状态是 `enabled` + `active`，失败会 `Restart=on-failure` 自动拉起。

```bash
systemctl status kimi-webbridge            # 看状态
sudo systemctl restart kimi-webbridge      # 重启
```

**别手动执行 `kimi-webbridge start` 或 `upgrade`** —— 那样会多出一个游离进程，
systemd 那边的状态反而变成 inactive。要升级走这条：

```bash
sudo systemctl stop kimi-webbridge
~/.kimi-webbridge/bin/kimi-webbridge upgrade
sudo systemctl start kimi-webbridge
```

**扩展不是手动装的** —— 由企业策略从 Chrome 应用商店强制下发，扩展 ID 为
`fldmhceldgbpfpkbgopacenieobmligc`。策略文件有两份：

```
/etc/opt/chrome/policies/managed/kimi-webbridge.json
/etc/chromium/policies/managed/kimi-webbridge.json
```

两份都写了 `ExtensionSettings.force_installed` 和 `ExtensionInstallForcelist`，
效果是 Chrome / Chromium 的**任何 profile 一打开就自带这个扩展**，自动更新、常驻启用。

**Chrome 137 往后 `--load-extension` 已经失效**（连 `--disable-features=…` 那个口子也堵了），
所以**不要再尝试解压加载**那条老路。

**`status` 里 `extension_connected: false` 九成不是坏** —— 只是当前没有浏览器在跑。
随便启动一个浏览器（`kimi-chrome`，或直接点 Chrome/Chromium 图标），5 秒内会自己连上。

**什么时候不用它**：只是想把页面内容取下来，用 `browser-automation` 更快，也不用开着窗口。
**什么时候必须用它**：要复用真实的登录态 —— 这是它唯一不可替代的地方。

## 跑之前的三件事

**一、守护进程活着**

```bash
~/.kimi-webbridge/bin/kimi-webbridge status
# 期望看到 "running": true
```

**二、必须有浏览器在跑** —— 扩展只在浏览器进程存活时维持连接。启动器 `~/.local/bin/kimi-chrome`：

```bash
kimi-chrome                        # 默认开 Chrome 的默认 profile，带你的真实登录态（价值就在这）
KIMI_BROWSER=chromium kimi-chrome  # 改用 Chromium
KIMI_PROFILE=/path kimi-chrome     # 指定独立 profile（这个没有登录态）
```

**三、确认扩展真的连上了**

```bash
curl -s http://127.0.0.1:10086/status | python3 -m json.tool
# 必须能看到 "extension_connected": true，否则后面每条命令都会失败
```

## 怎么发指令

```bash
WB=http://127.0.0.1:10086/command
call() { printf '%s' "$2" > /tmp/wb.json; curl -s -X POST $WB -H 'Content-Type: application/json' --data-binary @/tmp/wb.json; }
```

> **含中文的 JSON 一律先写临时文件再 `--data-binary`**，不要用 `echo` 或 heredoc 内联 —— 编码会在这一步坏掉。

## 常用动作

```bash
# 开新标签访问页面
call navigate '{"action":"navigate","args":{"url":"https://target.example.com/login","newTab":true,"group_title":"recon"},"session":"recon1"}'

# 取页面纯文本（最常用的一招）
call evaluate '{"action":"evaluate","args":{"code":"(() => document.body.innerText.slice(0,6000))()"},"session":"recon1"}'

# 取无障碍树，元素会带 @e 引用，next 步 click/fill 要用
call snapshot '{"action":"snapshot","args":{},"session":"recon1"}'

# 跑任意 JS：把前端所有接口路径扒出来，接口发现的主力手段
call evaluate '{"action":"evaluate","args":{"code":"(() => {const s=new Set();for(const e of performance.getEntriesByType(\"resource\"))s.add(e.name);const m=document.documentElement.innerHTML.match(/[\\\"\\x27]\\/(api|v[0-9])\\/[a-zA-Z0-9_\\-\\/{}]+/g)||[];m.forEach(x=>s.add(x));return [...s].slice(0,200).join(\"\\n\")})()"},"session":"recon1"}'

# 点元素 / 填表单
call click '{"action":"click","args":{"ref":"@e12"},"session":"recon1"}'
call fill  '{"action":"fill","args":{"ref":"@e15","value":"admin"},"session":"recon1"}'

# 截图（返回的是文件路径，不是 base64）
call screenshot '{"action":"screenshot","args":{"path":"$DSH_HOME/redteam/engagements/<靶标>/runs/shot.png"},"session":"recon1"}'

# 看网络请求，找接口
call network '{"action":"network","args":{},"session":"recon1"}'

# 管标签页
call list_tabs '{"action":"list_tabs","args":{},"session":"recon1"}'
call close_session '{"action":"close_session","args":{},"session":"recon1"}'
```

需要更底层时可以直接透传 CDP：

```json
{"action":"cdp","args":{"method":"Network.getAllCookies"}}
```

## 在演练流程里怎么用

**接口发现** —— 打开站点，`evaluate` 把 resource timing 和页面内联 JS 里的接口路径一起捞出来，
整理成清单交给漏洞检测那一环，做越权与未授权测试。

**登录态页面** —— 用户在浏览器里已经登录的后台，`navigate` 过去直接 `evaluate` 读内容，
不用重新登一遍。

**纯前端渲染的站点** —— 比 curl 真实得多，SPA 渲染完的 DOM 才拿得到。

**落库** —— 发现的 URL 和标题照常写回 `forge_target_add`，`tool` 填 `kimi-webbridge`。

## 四条硬限制

```
一、没有 headless 模式 —— 必须有图形会话（本机 DISPLAY=:10.0 可用）
二、只支持 Chrome / Edge —— 跨域 iframe 拿不到
三、click / fill 是合成事件 —— 验证码、银行控件这类不认
四、扩展与守护进程版本强耦合 —— status 里 update_available 非空时，
    按前面 systemd 停机 → upgrade → 启机的顺序升守护进程；扩展由策略自动更新
```

补充一条：Linux 不在官方支持矩阵内，能用但不保证。

## 没有扩展怎么办

退回 `browser-automation` —— 那套是零依赖的 headless chromium 方案。
