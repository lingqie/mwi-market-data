#!/usr/bin/env node
/**
 * collect.mjs — MWI 市場數據采集器 v2（含強化等級 + GMV + 價格走勢）
 *
 * 功能：
 *   1. 抓取官方 marketplace.json
 *   2. ETag 去重：內容未變且 stats 已是 v2 時跳過（--force 強制重算並寫檔）
 *   3. 小時桶去重：同一小時只保留最新版本
 *   4. 保留 10 天快照（market.json 供重建/審計，v2 支援 +0~+20 全強化等級）
 *   5. 計算 1d/3d/5d/7d 銷量與 GMV（稀疏採樣按小時均值校正）+ 7 天價格趨勢 + 最新買賣價
 *
 * 用法：
 *   node scripts/collect.mjs [--force] [--input <本地 marketplace.json 路徑>]
 */

import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractAllLevels,
  computeStats,
  normalizeItems,
} from './stats-core.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const API_URL = 'https://www.milkywayidle.com/game_data/marketplace.json';
const MARKET_FILE = join(ROOT, 'market.json');
const STATS_FILE = join(ROOT, 'stats.json');
const STATE_FILE = join(ROOT, 'state.json');

const KEEP_DAYS = 10;
const STATS_VERSION = 2;

function readJSON(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function hourDedupAndTrim(snapshots, dataTs) {
  const byHour = new Map();
  for (const s of snapshots) {
    const items = normalizeItems(s.items);
    const norm = { ts: s.ts, etag: s.etag ?? null, items };
    const hour = Math.floor(s.ts / 3600);
    const cur = byHour.get(hour);
    if (!cur || norm.ts > cur.ts) byHour.set(hour, norm);
  }
  const deduped = [...byHour.values()].sort((a, b) => a.ts - b.ts);
  const cutoff = dataTs - KEEP_DAYS * 86400;
  return deduped.filter((s) => s.ts >= cutoff);
}

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const inputIdx = args.indexOf('--input');
  const inputFile = inputIdx !== -1 ? args[inputIdx + 1] : null;

  const state = readJSON(STATE_FILE, { lastEtag: null, lastSeenAt: null });

  let etag = null;
  let lastModified = null;
  let text;
  if (inputFile) {
    text = readFileSync(inputFile, 'utf8');
    console.log(`[collect] 使用本地輸入檔：${inputFile}`);
  } else {
    const res = await fetch(API_URL, {
      headers: { 'User-Agent': 'mwi-market-collector/2.0' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    etag = res.headers.get('etag') || null;
    lastModified = res.headers.get('last-modified');
    text = await res.text();
  }

  const raw = JSON.parse(text);
  const dataTs =
    typeof raw.timestamp === 'number'
      ? raw.timestamp
      : lastModified
        ? Math.floor(new Date(lastModified).getTime() / 1000)
        : Math.floor(Date.now() / 1000);
  const fetchedAt = Math.floor(Date.now() / 1000);

  const prevStats = readJSON(STATS_FILE, null);
  if (!force && etag && state.lastEtag === etag && prevStats?.version === STATS_VERSION) {
    console.log(`[collect] ETag 未變化（${etag}）且已是最新版統計，跳過`);
    return;
  }

  // 優先用官方 JSON 內的 timestamp（比 Last-Modified 更精確，且支援 --input 回放）
  const snapshot = { ts: dataTs, etag, items: extractAllLevels(raw?.marketData) };
  const history = readJSON(MARKET_FILE, { updatedAt: null, snapshots: [] });
  const kept = hourDedupAndTrim(
    [...(history.snapshots || []), snapshot],
    dataTs,
  );

  const { stats, coverage, dataStartAt } = computeStats(kept, dataTs);

  writeFileSync(
    MARKET_FILE,
    JSON.stringify({ version: STATS_VERSION, updatedAt: fetchedAt, snapshots: kept }),
  );
  writeFileSync(
    STATS_FILE,
    JSON.stringify({
      version: STATS_VERSION,
      updatedAt: fetchedAt,
      dataTs,
      dataStartAt,
      coverage,
      stats,
    }),
  );
  writeFileSync(
    STATE_FILE,
    JSON.stringify({ lastEtag: etag, lastSeenAt: fetchedAt }, null, 2),
  );

  let itemCount = 0;
  let pairCount = 0;
  for (const byLv of Object.values(stats)) {
    itemCount += 1;
    pairCount += Object.keys(byLv).length;
  }
  const mb = (n) => (n / 1024 / 1024).toFixed(2) + 'MB';
  console.log(
    `[collect] 新版本入庫 etag=${etag} 數據時間=${new Date(dataTs * 1000).toISOString()} ` +
      `快照數=${kept.length} 物品數=${itemCount} 物品×等級組合=${pairCount}`,
  );
  console.log(
    `[collect] 各窗口採樣小時數=${JSON.stringify(Object.fromEntries(Object.entries(coverage).map(([k, v]) => [k, `${v.hours}/${v.windowHours}`])))}`,
  );
  console.log(
    `[collect] stats.json=${mb(statSync(STATS_FILE).size)} market.json=${mb(statSync(MARKET_FILE).size)}`,
  );
}

main().catch((err) => {
  console.error('[collect] 失敗：', err);
  process.exit(1);
});
