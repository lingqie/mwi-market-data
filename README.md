# mwi-market-data

定时采集并统计 MilkyWayIdle 官方市场数据（`marketplace.json`），免费、无服务器、公开只读。

## 数据地址

```
# 聚合统计（前端直接读，轻量，约 2MB）
# jsDelivr CDN（推荐，国内访问稳定；缓存约 12 小时）
https://cdn.jsdelivr.net/gh/<owner>/mwi-market-data@data/stats.json

# GitHub raw（海外环境可用；URL 中 data 是「分支名」）
https://raw.githubusercontent.com/<owner>/mwi-market-data/data/stats.json

# 10 天快照原始（重建/审计用，约 13MB）
https://cdn.jsdelivr.net/gh/<owner>/mwi-market-data@data/market.json
```

两者均带 `Access-Control-Allow-Origin: *`，前端可直接 fetch。
注意：jsDelivr 缓存约 12 小时，追求实时性时可用 `?t=<时间戳>` 绕过缓存。

## 机制

- GitHub Actions 每 20 分钟触发（分钟位 7/27/47，避开整点高峰）
- 采集脚本 `scripts/collect.mjs`：
  - **ETag 去重**：官方 CDN 缓存约 1 小时，内容未变时不重复入库
  - **小时桶去重**：同一小时只保留最新版本，避免重复计数
  - **10 天保留**：超过 10 天的快照滚动丢弃
  - 计算每物品 `1d / 3d / 5d / 7d` 销量 + 最近 7 天价格趋势
- 数据以「单 commit + force push」方式存到 `data` 分支，避免历史膨胀

## 数据结构

`stats.json`（data 分支根目录，前端读）：

```jsonc
{
  "updatedAt": 1733000000,          // 采集时间（Unix 秒）
  "stats": {
    "/items/abyssal_essence": {
      "vol1d": 123456,              // 近 24 小时 v 之和
      "vol3d": 456789,              // 近 72 小时
      "vol5d": 789012,              // 近 120 小时
      "vol7d": 987654,              // 近 168 小时
      "price": [[1733000000, 177], [1733003600, 178]]  // 近 7 天 [ts, p]
    }
  }
}
```

`market.json`（data 分支根目录，10 天快照原始）：

```jsonc
{
  "updatedAt": 1733000000,
  "snapshots": [                    // 最近 10 天，小时级
    {
      "ts": 1733000000,             // 数据真实时间（来自 Last-Modified）
      "etag": "\"ecf...\"",
      "items": {
        "/items/abyssal_essence": { "a": 178, "b": 177, "p": 177, "v": 321427 }
      }
    }
  ]
}
```

## 字段语义

| 字段 | 含义 |
|---|---|
| `a` / `b` | 卖一 / 买一价 |
| `p` | 该小时均价 |
| `v` | 该小时成交量（滚动小时窗口） |

日销量 = 一天内所有小时桶的 `v` 之和。

## 本地运行

需要 Node 18+（内置 `fetch`）。

```bash
node scripts/collect.mjs
```
