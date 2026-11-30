# mwi-market-data

定时采集并统计 MilkyWayIdle 官方市场数据（`marketplace.json`），免费、无服务器、公开只读。

## 数据地址

```
https://raw.githubusercontent.com/<owner>/mwi-market-data/data/market.json
```

前端可直接 fetch（raw 已带 `Access-Control-Allow-Origin: *`，CDN 缓存约 5 分钟）。

## 机制

- GitHub Actions 每 20 分钟触发（分钟位 7/27/47，避开整点高峰）
- 采集脚本 `scripts/collect.mjs`：
  - **ETag 去重**：官方 CDN 缓存约 1 小时，内容未变时不重复入库
  - **小时桶去重**：同一小时只保留最新版本，避免重复计数
  - **10 天保留**：超过 10 天的快照滚动丢弃
  - 计算每物品 `1d / 3d / 5d / 7d` 销量 + 最近 7 天价格趋势
- 数据以「单 commit + force push」方式存到 `data` 分支，避免历史膨胀

## 数据结构

```jsonc
{
  "updatedAt": 1733000000,          // 采集时间（Unix 秒）
  "snapshots": [                    // 最近 10 天，小时级
    {
      "ts": 1733000000,             // 数据真实时间（来自 Last-Modified）
      "etag": "\"ecf...\"",
      "items": {                    // 每个物品的 level 0
        "/items/abyssal_essence": { "a": 178, "b": 177, "p": 177, "v": 321427 }
      }
    }
  ],
  "stats": {                        // 聚合结果，前端直接读
    "/items/abyssal_essence": {
      "vol1d": 123456,
      "vol3d": 456789,
      "vol5d": 789012,
      "vol7d": 987654,
      "price": [[1733000000, 177], [1733003600, 178]]
    }
  }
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

```bash
node scripts/collect.mjs
```
