---
name: mail-exchange
description: 邮箱与 Exchange：OWA/ECP 暴露面、Autodiscover、用户枚举、ProxyShell/ProxyLogon 类检测与邮件网关
whenToUse: 目标有自建邮件系统（Exchange/Zimbra/腾讯企业邮自建），或需要社工入口前确认邮箱是否可枚举
role: recon
enabled: true
---

# mail-exchange

<!-- forge:card -->
> **输入**：邮件域名（MX 记录）+ 目标 URL
> **命令**：dig MX、curl OWA/Autodiscover、SMTP RCPT 枚举
> **证据判据**：确认邮件系统版本/暴露面，或枚举出有效邮箱账号
> **失败回退**：OWA 需 MFA 就先做版本与补丁判定；SMTP 拒枚举改从领英/官网收集邮箱再验证
> **平台**：Windows 原生

## 一、定位邮件系统
- `dig +short MX <domain>`；`dig +short TXT <domain>`（SPF 会暴露发信 IP/厂商）
- OWA 特征：`/owa/`、`/ecp/`、`/autodiscover/autodiscover.xml`；响应头 `Microsoft-IIS` + `X-OWA-Version`

## 二、版本与补丁判定
- `/ecp/auth/errorFE.aspx`、`/owa/auth/logon.aspx` 页面里的版本号
- 记录 Build 号，对照 ProxyLogon/ProxyShell 影响范围（只做判定，不打利用链）

## 三、账号枚举（低噪声）
- SMTP：`RCPT TO:<user@domain>` 看 250/550 差异（先 EHLO，逐个慢速）
- OWA 登录页错误信息差异、Autodiscover 响应差异

## 四、落库
- 邮件系统地址与版本 → `forge_target_add`
- 枚举出的有效账号 → `forge_secret_add`（secret 留空，note 写“仅确认存在”）

## 依赖与配置（可用性检查会读这里）
- 发信/枚举脚本：`$DSH_HOME/redteam/toolkit/mail/`（`swaks` / `smtp-enum.py`）
- 环境变量：`process.env.REDTEAM_MAIL_DOMAIN`（目标邮件域，用于 MX/SPF 与账号枚举）
