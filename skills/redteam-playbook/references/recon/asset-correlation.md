---
name: asset-correlation
description: 把域名、IP、C 段、证书、服务之间的归属关系整理成图谱边
whenToUse: 信息收集收口阶段，需要看到资产之间的关系视图
role: recon
enabled: true
---

# 资产关联与图谱落边

<!-- forge:card -->
> **需要什么**：已有资产清单（IP / 域名 / 证书 / 页面标题）
> **主要动作**：按 IP、证书序列号、标题做聚合，写入关系边
> **怎么算成**：合并结果正确，人工抽 5 条核对无误
> **合错了怎么办**：退回按 C 段或证书重新核对，原始来源字段保留不丢
> **平台**：Windows 原生

## 四类关系怎么落边

| 关系 | 边名 | 方向 |
| --- | --- | --- |
| 域名解析到资产 | `resolves` | domain → asset |
| C 段包含资产 | `contains` | segment → asset |
| 资产开放端口 | `exposes` | asset → port |
| 多资产共用证书（SAN 交集） | `shares_cert` | asset ↔ asset |

## 写库口径

统一走 `forge_target_link` 写进 edge 表。同一条关系重复写入是幂等的，不会产生重复边。
