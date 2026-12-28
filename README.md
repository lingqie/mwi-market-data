# mwi-market-data

定时采集并统计 MilkyWayIdle 官方市场数据（`marketplace.json`），免费、无服务器、公开只读。**v2 起包含强化等级（+0～+20）**。

## 数据地址

```
# 聚合统计 v2（前端直接读）
# jsDelivr CDN（推荐，国内访问稳定；缓存约 12 小时，可加 ?t=<时间戳> 绕过）
https://cdn.jsdelivr.net/gh/lingqie/mwi-market-data@data/stats.json

# GitHub raw（海外环境可用；URL 中 data 是「分支名」）
https://raw.githubusercontent.com/lingqie/mwi-market-data/data/stats.json

# 10 天原始快照（含所有强化等级，重建/审计用）
https://raw.githubusercontent.com/lingqie/mwi-market-data/data/market.json
```

## 机制

- GitHub Actions 目标为 **每小时 :12** 触发（官方 `marketplace.json` 约每小时 :06 更新）
- **外部定时触发（Cloudflare Workers Cron）**：GitHub 公共仓库原生 `schedule` 实测大量跳班（改成每小时后仍只能 3～9 小时跑一次），因此在 `scheduler/` 部署了一个极小的 Cloudflare Worker，以 Cloudflare Cron（`12 * * * *`）准时调用 GitHub `workflow_dispatch` API（API 触发不受 `schedule` 跳班机制影响）。Secret `GH_TOKEN` 仅授予目标仓库 Actions 权限，仅存于 Cloudflare Secret，不写入仓库。
- `scripts/collect.mjs`：
  - **ETag 去重**：内容未变且已是 v2 格式时不重复入库（本地可 `--force` 强制重算）
  - **小时桶去重**：同一小时只保留最新版本
  - **10 天保留**：超过 10 天的快照滚动丢弃
  - **全强化等级**：保留 `marketData[hrid]` 下所有 level（0～20）的 `a/b/p/v`
- 每次运行前自动执行 `node --test scripts/stats-core.test.mjs` 单元测试

## `stats.json` v2 数据结构

```jsonc
{
  "version": 2,
  "updatedAt": 1798362742,          // 采集写入时间（Unix 秒）
  "dataTs": 1798362361,             // 最新官方数据时间（秒）
  "dataStartAt": 1733000000,        // 当前保留快照的最早时间（新等级历史由此逐渐累积）
  "coverage": {                     // 各窗口实际采到的小时桶数 / 窗口小时数
    "1d": { "hours": 5, "windowHours": 24 },
    "3d": { "hours": 15, "windowHours": 72 },
    "5d": { "hours": 25, "windowHours": 120 },
    "7d": { "hours": 35, "windowHours": 168 }
  },
  "stats": {
    "/items/vampiric_bow": {
      "7": {                        // 强化等级键（字符串，"0" = 白板）
        "a": -1,                    // 最新卖一价（无卖盘 -1）
        "b": 13000000,              // 最新买一价（无买盘 -1）
        "vol1d": 123, "vol3d": 456, "vol5d": 789, "vol7d": 1234,
        "gmv1d": 1230000,           // 成交额估算（币）= Σ(v × 价格参考) 同口径折算
        "gmv3d": 4560000, "gmv5d": 7890000, "gmv7d": 12340000,
        "firstSeenAt": 1798362361,  // 该物品×等级在快照中首次出现的时间（秒）
        "price": [[1798362361, 13100000]]  // 近 7 天价格趋势（约每 3 小时一点，最多 56 点）
      }
    }
  }
}
```

## 字段与口径语义

| 字段 | 含义 |
|---|---|
| `a` / `b` | 最新卖一 / 买一价 |
| `p` | 官方该小时均价（可能为 `null`） |
| `v` | 官方该小时成交量（滚动小时窗口） |

### 稀疏采样校正公式

GitHub 排程若跳过了某小时，直接相加抓到的 `v` 会把日销量低估成几小时的量。因此：

1. 对窗口 `[now - W天, now]` 内的所有已采样小时桶（共 `Neff` 个，对该物品×等级已存在者计），
   计算平均每小时成交量 `avgV = Σv / Neff` 与平均每小时成交额 `avgGmv = Σ(v×priceRef) / Neff`。
   - 某快照里没有该物品/等级视为该小时成交 `0`，仍计入分母 `Neff`。
   - `priceRef` 优先取 `p`，`p` 缺失时取买卖中間价 `(a+b)/2`，再退化取单边挂单价。
2. 窗口长度折算：
   - 该物品×等级在窗口开始前就存在 → 乘完整窗口小时数（如 `24h`）。
   - 该物品×等级是窗口内才首次出现（例如刚上线采集的 `+7`）→ 只乘「首次出现至今的实际小时数」，**不拿刚出现几小时的量外推成 7 天**。

因此新增强化等级的 3d/5d/7d 数据会从采集起点逐步累积，前端可通过 `firstSeenAt` 与 `coverage` 提示用户。
