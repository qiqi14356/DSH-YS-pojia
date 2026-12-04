---
name: cn-proxy-pool
description: 国内免费出口代理池的取用流程：多源抓取、并发验活、失败轮换；所有代理只在单条命令上临时生效
whenToUse: 目标有 WAF 或封 IP 风险、需要较高请求频次（目录扫描、接口枚举、口令喷洒）时
role: vuln-scan
enabled: true
---

# 免费出口代理池（中国区）

<!-- forge:card -->
> **输入**：候选代理清单（http / socks5）
> **命令**：多源抓取 → 并发验活 → 延迟排序 → 失败即换
> **证据判据**：请求确实经由新出口 IP 成功返回
> **失败回退**：成片失效就换自建出口或采购；按地区分组重试
> **平台**：Windows 原生（命令可直接粘进 PowerShell 或 WSL）

免费代理的价值是**降低被封概率**，不是隐藏来源。对关键目标，优先用自有出口或 suo5 隧道。

## 一、先定死边界：代理只作用于单条命令

代理参数**必须**在每条命令里临时给出；宿主机上的任何代理配置都不改动。下面这些动作视为越界：

| 越界动作 | 具体表现 |
|---|---|
| 打开系统级代理 | Windows `netsh winhttp set proxy`、注册表 Internet Settings、`networksetup -setwebproxy`、GNOME 的 `gsettings set org.gnome.system.proxy` |
| 写会话级全局变量 | 在 `~/.bashrc`、`~/.zshrc`、`/etc/profile.d/*.sh`、`/etc/environment` 里落 `http_proxy` |
| 改工具自己的全局配置 | `~/.curlrc`、`~/.wgetrc`、`~/.npmrc`、`/etc/pip.conf`、`~/.docker/config.json`、`/etc/apt/apt.conf.d/*proxy*` |
| 改 proxychains 主配置 | 系统那份 `proxychains4.conf` 只读；需要时用 `-f` 指向 `runs/` 下的临时文件 |
| 动网络栈 | 路由表、iptables / nftables、`/etc/resolv.conf`、NetworkManager、VPN 或 tun 设备的启停 |
| 让变量留在 shell 里 | 不要 `export http_proxy=…`；要传就内联在本条命令前，进程退出即失效 |

合规写法（一次性、命令级）：

```bash
P=$(shuf -n1 runs/live-proxies.txt)

# 首选：工具自带 proxy 参数
curl -sI --max-time 15 --proxy "http://$P" https://target.example.com/
nuclei -u https://target.example.com/ -proxy "http://$P" -rate-limit 20
ffuf -w words.txt -x "http://$P" -rate 20 -u https://target.example.com/api/FUZZ
sqlmap --proxy="http://$P" --batch --random-agent -u "https://target.example.com/item?id=1"

# 次选：只给本条命令内联环境变量（不 export）
http_proxy="http://$P" https_proxy="http://$P" curl -s --max-time 15 https://target.example.com/

# 只认原始 TCP 的工具：走 suo5 的 SOCKS5（见技能 suo5-tunnel），
# 或给 proxychains 一份临时配置，别去改系统那份
proxychains4 -f runs/proxychains.tmp.conf -q nmap -sT -Pn -p 80,443 10.0.0.5
```

## 二、抓取候选（多源合并）

```bash
mkdir -p runs && cd runs
# 源 A：89ip 的接口式清单
curl -s --max-time 20 "https://www.89ip.cn/tqdl.html?api=1&num=50&port=&address=%E4%B8%AD%E5%9B%BD&isp=" \
  | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{2,5}' >> raw-proxies.txt
# 源 B：ip3366 的表格页（把两列拼成 host:port）
curl -s --max-time 20 "http://www.ip3366.net/free/?stype=1" \
  | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}</td>[[:space:]]*<td>[0-9]{2,5}' \
  | sed -E 's#</td>[[:space:]]*<td>#:#' >> raw-proxies.txt
# 源 C：GitHub 上的每日中国区清单
curl -s --max-time 20 "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/CN/" \
  | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{2,5}' >> raw-proxies.txt
sort -u raw-proxies.txt -o raw-proxies.txt
wc -l raw-proxies.txt
```

## 三、并发验活

```bash
cat > runs/live_check.py <<'PY'
import concurrent.futures, sys, urllib.request
PROBE = "http://www.baidu.com"      # 只测连通性，别带业务数据
def probe(addr):
    try:
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": "http://" + addr, "https": "http://" + addr})
        )
        with opener.open(PROBE, timeout=6) as resp:
            return addr if resp.status == 200 else None
    except Exception:
        return None
with open(sys.argv[1]) as fh:
    pool = [line.strip() for line in fh if line.strip()]
with concurrent.futures.ThreadPoolExecutor(max_workers=50) as pool_ex:
    for hit in pool_ex.map(probe, pool):
        if hit:
            print(hit, flush=True)
PY
python3 runs/live_check.py runs/raw-proxies.txt > runs/live-proxies.txt
wc -l runs/live-proxies.txt
```

## 四、轮换与节流

- 每条请求从 `live-proxies.txt` 随机取一条；该条失败就从清单里划掉再取。
- 代理只换出口 IP，不改目标侧压力：`-rate-limit`、`--delay`、`-t` 仍要压低。
- 按出口记录成功/失败次数；同一目标连续三次被拦，按漏洞检测提示词里的规则**停止对该目标施压**。

## 五、边界与清理

- 免费代理可能被中间人记录，**凭据、Cookie、上传的 shell 一律不走它**。
- 验活只探连通性，不要用真实业务请求当探针。
- 高频动作前先确认目标没有账号锁定策略；接近阈值就主动收手。
- 收尾把 `runs/` 下的临时配置（如 `proxychains.tmp.conf`）删掉，宿主不留代理痕迹。
- 全程仅在授权演练范围内使用。
