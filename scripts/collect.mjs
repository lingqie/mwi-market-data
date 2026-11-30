#!/usr/bin/env node
/**
 * collect.mjs — MWI 市场数据采集器
 *
 * 功能：
 *   1. 抓取官方 marketplace.json（每 20 分钟由 GitHub Actions 触发）
 *   2. ETag 去重：内容未变化时直接退出，不重复入库
 *   3. 按「小时桶」去重：同一小时只保留最新版本，避免同小时多版本重复计数
 *   4. 10 天保留：超过 10 天的快照滚动丢弃
 *   5. 计算 1d / 3d / 5d / 7d 销量 + 最近 7 天价格趋势
 *
 * 关键假设（已实测印证）：
 *   marketplace.json 中每物品 level0 的 `v` = 该小时的成交量（滚动小时窗口）。
 *   因此日销量 = 一天内所有小时桶的 v 之和；`p` = 该小时均价。
 *
 * 数据时间戳：优先用响应头 Last-Modified（数据真实生成时间），
 *            缺失时才回退到本机时间，保证 Actions 延迟不影响窗口计算。
 */

import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const API_URL = 'https://www.milkywayidle.com/game_data/marketplace.json';
const DATA_DIR = join(ROOT, 'data');
const MARKET_FILE = join(DATA_DIR, 'market.json'); // 10 天快照原始（重建用）
const STATS_FILE = join(DATA_DIR, 'stats.json'); // 聚合统计（前端读，轻量）
const STATE_FILE = join(DATA_DIR, 'state.json');

const KEEP_DAYS = 10; // 快照保留 10 天
const TREND_DAYS = 7; // 价格趋势只输出最近 7 天

function readJSON(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 求某物品在 [cutoffSec, now] 时间窗内的 v 之和 */
function sumVol(snapshots, hrid, cutoffSec) {
  let sum = 0;
  for (const snap of snapshots) {
    if (snap.ts < cutoffSec) continue;
    const it = snap.items?.[hrid];
    if (it && typeof it.v === 'number') sum += it.v;
  }
  return sum;
}

async function main() {
  mkdirSync(DATA_DIR, { recursive: true });

  const state = readJSON(STATE_FILE, { lastEtag: null, lastSeenAt: null });

  // 1. 抓取
  const res = await fetch(API_URL, {
    headers: { 'User-Agent': 'mwi-market-collector/1.0' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);

  const etag = res.headers.get('etag') || null;
  const lastModified = res.headers.get('last-modified');
  const text = await res.text();

  // 2. ETag 去重：内容未变则退出（不写文件、不提交）
  if (etag && state.lastEtag === etag) {
    console.log(`[collect] ETag 未变化（${etag}），跳过`);
    return;
  }

  // 数据真实时间戳（优先 Last-Modified）
  const dataTs = lastModified
    ? Math.floor(new Date(lastModified).getTime() / 1000)
    : Math.floor(Date.now() / 1000);
  const fetchedAt = Math.floor(Date.now() / 1000);

  const raw = JSON.parse(text);

  // 3. 提取 level 0（a/b/p/v）
  const snapshot = { ts: dataTs, etag, items: {} };
  const md = raw?.marketData || {};
  for (const [hrid, levels] of Object.entries(md)) {
    const l0 = levels?.['0'];
    if (!l0) continue;
    const a = typeof l0.a === 'number' ? l0.a : -1;
    const b = typeof l0.b === 'number' ? l0.b : -1;
    const p = typeof l0.p === 'number' ? l0.p : null;
    const v = typeof l0.v === 'number' ? l0.v : 0;
    if (a === -1 && b === -1 && p === null && v === 0) continue;
    snapshot.items[hrid] = { a, b, p, v };
  }

  // 4. 追加 + 小时桶去重 + 10 天保留
  const history = readJSON(MARKET_FILE, { updatedAt: null, snapshots: [] });
  const snapshots = history.snapshots || [];
  snapshots.push(snapshot);

  const byHour = new Map();
  for (const s of snapshots) {
    const hour = Math.floor(s.ts / 3600);
    const cur = byHour.get(hour);
    if (!cur || s.ts > cur.ts) byHour.set(hour, s);
  }
  const deduped = [...byHour.values()].sort((a, b) => a.ts - b.ts);

  const cutoff = dataTs - KEEP_DAYS * 86400;
  const kept = deduped.filter((s) => s.ts >= cutoff);

  // 5. 统计：1d/3d/5d/7d 销量 + 7 天价格趋势
  const hrids = new Set();
  for (const s of kept) for (const h in s.items) hrids.add(h);

  const cut = {
    '1d': dataTs - 86400,
    '3d': dataTs - 3 * 86400,
    '5d': dataTs - 5 * 86400,
    '7d': dataTs - 7 * 86400,
  };
  const trendCut = dataTs - TREND_DAYS * 86400;

  const stats = {};
  for (const hrid of hrids) {
    stats[hrid] = {
      vol1d: sumVol(kept, hrid, cut['1d']),
      vol3d: sumVol(kept, hrid, cut['3d']),
      vol5d: sumVol(kept, hrid, cut['5d']),
      vol7d: sumVol(kept, hrid, cut['7d']),
      price: [],
    };
    for (const s of kept) {
      if (s.ts < trendCut) continue;
      const it = s.items[hrid];
      if (it && typeof it.p === 'number') stats[hrid].price.push([s.ts, it.p]);
    }
  }

  // 6. 写回：快照原始与聚合统计分开，前端只读轻量的 stats.json
  writeFileSync(MARKET_FILE, JSON.stringify({ updatedAt: fetchedAt, snapshots: kept }));
  writeFileSync(STATS_FILE, JSON.stringify({ updatedAt: fetchedAt, stats }));
  writeFileSync(
    STATE_FILE,
    JSON.stringify({ lastEtag: etag, lastSeenAt: fetchedAt }, null, 2),
  );

  console.log(
    `[collect] 新版本入库 etag=${etag} 数据时间=${new Date(dataTs * 1000).toISOString()} ` +
      `快照数=${kept.length} 物品数=${hrids.size}`,
  );
  const mb = (n) => (n / 1024 / 1024).toFixed(2) + 'MB';
  console.log(
    `[collect] stats.json=${mb(statSync(STATS_FILE).size)} market.json=${mb(statSync(MARKET_FILE).size)}`,
  );
}

main().catch((err) => {
  console.error('[collect] 失败：', err);
  process.exit(1);
});
