---
name: web-crawler
description: 网页爬虫骨架（requests/httpx + bs4/lxml）：编码乱码修复、限速与重试、去重与增量断点、分页与接口发现、反爬应对、产物 JSONL 落盘与自检口径；含本机现场验证中数据
whenToUse: 需要批量抓取列表页/详情页/JSON 接口并落盘；抓回来中文乱码；需要增量续抓；被 403/429 挡；要判断该用 requests 还是浏览器渲染
role: recon
enabled: true
---

# 网页爬虫（骨架 + 现场验证中踩坑）

<!-- forge:card -->
> **输入**：起始 URL（列表页）或接口地址；可选登录态 Cookie
> **命令**：requests/httpx 抓取 → bs4/lxml 解析 → JSONL 落盘（去重 + 增量）
> **证据判据**：条数、重复数、字段完整率、耗时；乱码为 0
> **失败回退**：403/429 降速换 UA；JS 渲染改 Playwright；仍不行改抓接口
> **平台**：Windows 原生

## 本机现场验证中（2026-11-06，本地起站，3 页 × 5 条 + JSON 接口）

```
首次抓取：pages=3 · new=15 · dup=0 · 接口 3 条 · 详情页标题正常 · 1.39s
二次抓取：pages=3 · new=0  · dup=15（增量生效，不重复写）
落盘：items.jsonl 15 行，字段 id/title/date/url 齐全，中文无乱码
```

## 一、先决定用哪种抓法

| 页面特征 | 用 | 理由 |
|---|---|---|
| HTML 里就有数据（`view-source` 能看到） | **requests/httpx + bs4** | 最快，1 秒级 |
| 数据靠 JS 渲染 / 需要点击等待 | Playwright（本机未装浏览器，见 §七） | 要真实 DOM |
| 有 XHR/JSON 接口 | **直接抓接口** | 比解析 HTML 稳十倍 |

判定动作：`view-source` 搜关键词 → 没有就开 F12 → Network 找 XHR。

## 二、编码：中文乱码的唯一正解

```python
r = S.get(url, timeout=8)
r.raise_for_status()
if "charset" not in r.headers.get("content-type", "").lower():
    r.encoding = r.apparent_encoding or "utf-8"   # ← 关键一行
html = r.text
```

**现场验证中**：不加这一行，抓回来是 `1氓聫路忙聳聡...`；加上后是 `1号文章 - 第1条`。
原因：服务端没在响应头写 `charset` 时，`requests` 默认按 ISO-8859-1 解码。

> 注意：文件本身是 UTF-8，PowerShell 用 `Get-Content` 默认按 ANSI 读也会显示乱码——那是显示问题，不是数据问题，加 `-Encoding UTF8` 再看。

## 三、限速 / 重试 / 会话（骨架）

```python
S = requests.Session()
S.headers.update({
    "User-Agent": "your-crawler/1.0 (+contact)",   # 别伪装成主流浏览器，也别空着
    "Accept-Language": "zh-CN,zh;q=0.9",
})
# 需要登录时：S.cookies.update({...}) 或 requests.cookies.RequestsCookieJar()

def fetch(url, retries=2, delay=0.3):
    for n in range(retries + 1):
        try:
            time.sleep(delay)                 # 限速，最便宜的礼貌
            r = S.get(url, timeout=8)
            if r.status_code in (429, 503):
                time.sleep(5 * (n + 1))       # 退避
                continue
            r.raise_for_status()
            if "charset" not in r.headers.get("content-type", "").lower():
                r.encoding = r.apparent_encoding or "utf-8"
            return r.text
        except Exception:
            if n == retries:
                raise
```

## 四、去重与增量（断点续抓）

```python
SEEN = set()
if os.path.exists(JSONL):
    for line in open(JSONL, encoding="utf-8"):
        SEEN.add(json.loads(line)["id"])      # 用业务主键，不用 URL
...
if item_id in SEEN:
    dup += 1
    continue
with open(JSONL, "a", encoding="utf-8") as f:
    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
```

现场验证中：首次 `new=15 dup=0`；再跑一次 `new=0 dup=15`，文件仍是 15 行。

## 五、分页与接口发现

```python
soup = BeautifulSoup(html, "lxml")
for li in soup.select("li.item"):
    a = li.select_one("a"); date = li.select_one(".date")
    ...
nxt = soup.select_one("a.next")
url = urllib.parse.urljoin(url, nxt["href"]) if nxt else None
```

- 选择器优先用**语义 class**（`.item`），不要用 `div:nth-child(3)`；
- 页码型分页：先探 `?page=1` 与 `?page=999`，确认是「到底返回空」还是「一直返回最后一页」（后者要自己数总数）；
- 接口优先：`F12 → Network → XHR`，找到 `page&size` 参数直接翻，通常比 HTML 快 3-5 倍。

## 六、反爬应对（按代价从小到大）

```
1. 降速（delay 0.3 → 1~3s）+ 单线程
2. UA / Accept-Language / Referer 与实际链路一致
3. 复用会话 Cookie（登录一次，别每次重登）
4. 代理池（换 IP）：见技能 cn-proxy-pool
5. 指纹层（TLS/JA3、无头特征）：需要 curl_cffi 或真实浏览器
6. 验证码：见技能 captcha-ocr
```

被挡的判定：`403 / 429 / 返回验证码页 / 返回空壳页`。**先确认是哪一种**，别盲目换代理。

## 七、浏览器渲染（现场：用本机 Edge，不必下载 Chromium）

**现场验证中环境**：Playwright 1.64.1（装在独立 venv）+ 本机 Edge 156.0.4314.58
**现场验证中结果**：JS 动态生成的 3 行数据全部抓到、截图 8 KB 正常

```python
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    # 关键：channel="msedge" 直接用系统 Edge；不要去 playwright install（下载源多半被墙）
    browser = p.chromium.launch(channel="msedge", headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.goto("file:///C:/tmp/js-page.html")
    page.wait_for_selector("p.row", timeout=5000)      # 等 JS 渲染出目标节点
    rows = page.eval_on_selector_all("p.row", "els => els.map(e => e.textContent)")
    page.screenshot(path="page.png")                    # 留证
    html = page.content()                               # 交给 bs4 继续解析
    browser.close()
```

要点：

- **不要跑 `playwright install`**：`cdn.playwright.dev` / `*.azureedge.net` 在本机现场验证中不可达；`channel="msedge"`（或 `"chrome"`）走系统浏览器，零下载；
- 等待用 `wait_for_selector`，不要 `sleep`；
- 无头浏览器有指纹特征，反爬严格时先降速、再考虑 stealth/真实用户目录（`user_data_dir`）。

## 八、环境隔离（现场）

抓取/识别依赖容易互相踩：`ddddocr` 会把 `protobuf` 升到 7.x，与 `paddlepaddle`（要求 ≤3.20）冲突。
本机现场验证中方案：独立 venv 里装 Playwright + ddddocr，主环境不动。

```powershell
python -m venv C:\re\venv-crawler
C:\re\venv-crawler\Scripts\python.exe -m pip install playwright ddddocr -i https://pypi.tuna.tsinghua.edu.cn/simple
```

现场验证中：venv 内 `ddddocr 1.6.1 / playwright 1.64.1 / protobuf 7.36.2` 与主环境互不影响。

## 八、产物与自检

| 项 | 口径 |
|---|---|
| 落盘 | 一行一条 JSONL（`ensure_ascii=False`，UTF-8） |
| 必填字段 | 业务主键、标题、时间、来源 URL |
| 自检① | 行数 == 预期条数（或与页面总数一致） |
| 自检② | 主键重复数 == 0 |
| 自检③ | 关键字段空值率 < 5% |
| 自检④ | 抽样 3 条回抓详情页，标题对得上 |

## 九、合规边界

- 只抓**获得授权**的目标；公开站点也遵守 `robots.txt` 与站点条款；
- 不绕过登录墙/付费墙去取非授权内容；
- 遇到个人信息字段（手机号/身份证/住址）**不落盘**；
- 限速不要影响对方服务可用性（默认 ≤1 req/s）。

## 十、常见坑（都踩过）

| 现象 | 原因 | 处理 |
|---|---|---|
| 中文乱码 | 响应头无 charset | `r.encoding = apparent_encoding` |
| 抓到空壳页 | JS 渲染 | 改 Playwright 或抓 XHR |
| 越翻越重复 | 站点对超范围页码返回最后一页 | 自己数总数 / 判「本页与上页相同」即停 |
| 429 | 限速过猛 | 退避 + 降并发 |
| 详情页 404 | 相对链接未拼接 | `urllib.parse.urljoin(base, href)` |
| 写盘中断后重跑全量 | 没做增量 | 启动时读已有 JSONL 建 SEEN 集合 |
