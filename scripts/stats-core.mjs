/**
 * stats-core.mjs — 市場統計純函數核心（與網路/檔案 IO 解耦，供 node --test 測試）
 *
 * 資料格式：
 * - 記憶體正規化 entry：{ a, b, p, v }
 * - 快照內部精簡格式：snapshot.items[hrid] = { [level]: [a, b, p, v] }
 * - 相容舊版 market.json（2026-11 版）：snapshot.items[hrid] = { a, b, p, v }（只有 level 0）
 *   以及物件形式 { [level]: { a, b, p, v } }，讀入時統一正規化。
 */

export const WINDOWS = [
  { key: '1d', days: 1 },
  { key: '3d', days: 3 },
  { key: '5d', days: 5 },
  { key: '7d', days: 7 },
];

/** 把單一等級的原始資料正規化為 { a, b, p, v }；無法辨識回傳 null */
export function normalizeEntry(raw) {
  if (Array.isArray(raw)) {
    const [a, b, p, v] = raw;
    return {
      a: typeof a === 'number' ? a : -1,
      b: typeof b === 'number' ? b : -1,
      p: typeof p === 'number' ? p : null,
      v: typeof v === 'number' ? v : 0,
    };
  }
  if (raw && typeof raw === 'object' && ('a' in raw || 'b' in raw || 'v' in raw)) {
    return {
      a: typeof raw.a === 'number' ? raw.a : -1,
      b: typeof raw.b === 'number' ? raw.b : -1,
      p: typeof raw.p === 'number' ? raw.p : null,
      v: typeof raw.v === 'number' ? raw.v : 0,
    };
  }
  return null;
}

/** 快照 items 正規化為 { [hrid]: { [level]: [a, b, p, v] } } */
export function normalizeItems(items) {
  const out = {};
  for (const [hrid, val] of Object.entries(items || {})) {
    if (!val || typeof val !== 'object') continue;
    // 舊格式：val 直接是 { a, b, p, v } → 歸到 level '0'
    const single = normalizeEntry(val);
    if (single && !Array.isArray(val)) {
      out[hrid] = { '0': [single.a, single.b, single.p, single.v] };
      continue;
    }
    const byLv = {};
    for (const [lv, lvRaw] of Object.entries(val)) {
      const e = normalizeEntry(lvRaw);
      if (e) byLv[String(lv)] = [e.a, e.b, e.p, e.v];
    }
    if (Object.keys(byLv).length > 0) out[hrid] = byLv;
  }
  return out;
}

/** 從官方 marketplace.json 的 marketData 抽取所有強化等級（不含全空條目） */
export function extractAllLevels(md) {
  const items = {};
  for (const [hrid, levels] of Object.entries(md || {})) {
    if (!levels || typeof levels !== 'object') continue;
    const byLv = {};
    for (const [lv, lq] of Object.entries(levels)) {
      if (!lq || typeof lq !== 'object') continue;
      const a = typeof lq.a === 'number' ? lq.a : -1;
      const b = typeof lq.b === 'number' ? lq.b : -1;
      const p = typeof lq.p === 'number' ? lq.p : null;
      const v = typeof lq.v === 'number' ? lq.v : 0;
      if (a === -1 && b === -1 && p === null && v === 0) continue;
      byLv[String(lv)] = [a, b, p, v];
    }
    if (Object.keys(byLv).length > 0) items[hrid] = byLv;
  }
  return items;
}

/** GMV 價格參考：優先當小時均價 p；p 缺失時用買賣中間價，再不行用單邊掛單價 */
export function priceRefOf(e) {
  if (typeof e.p === 'number' && e.p > 0) return e.p;
  const a = typeof e.a === 'number' && e.a > 0 ? e.a : 0;
  const b = typeof e.b === 'number' && e.b > 0 ? e.b : 0;
  if (a > 0 && b > 0) return (a + b) / 2;
  return a || b || 0;
}

/**
 * 計算多視窗統計（稀疏採樣校正）
 *
 * 背景：GitHub Actions 排程常被跳過，一天可能只採到 4~5 個小時桶。
 * 若直接把抓到的 v 相加會把「日銷量」低估成只有幾小時的量。
 *
 * 算法（對每個物品×等級）：
 * - 窗口內該等級「已存在」的採樣小時桶數 = Neff（若等級在窗口開始前已存在，Neff = N）
 * - 小時均量 = 這些採樣桶的 v 總和 / Neff（某快照缺該等級視為 v=0，避免高估）
 * - 有效小時數 effHours：等級在窗口開始前已存在 → windowHours（外推到完整窗口）；
 *   等級是窗口內才首次出現（如剛上線的 +7）→ min(windowHours, 自首次出現至現在的小時數)，
 *   不拿剛出現 3 小時的資料外推成 7 天量。
 * - volXd = round(avgHourlyV * effHours)，gmvXd = round(avgHourlyGmv * effHours)
 */
export function computeStats(snapshots, dataTs) {
  const sorted = [...(snapshots || [])].sort((x, y) => x.ts - y.ts);
  const dataStartAt = sorted.length ? sorted[0].ts : dataTs;

  // 預先正規化每個快照的 items（避免重複轉換）
  const normSnaps = sorted.map((s) => ({ ts: s.ts, items: normalizeItems(s.items) }));

  // 每個物品×等級第一次出現的時間（跨全部保留快照）
  const firstSeen = new Map(); // key = `${hrid}\0${lv}`
  const latestQuote = new Map(); // key → { a, b }
  for (const s of normSnaps) {
    for (const [hrid, byLv] of Object.entries(s.items)) {
      for (const [lv, arr] of Object.entries(byLv)) {
        const key = `${hrid}\0${lv}`;
        if (!firstSeen.has(key)) firstSeen.set(key, s.ts);
        latestQuote.set(key, { hrid, lv, a: arr[0], b: arr[1] });
      }
    }
  }

  const stats = {};
  const ensureEntry = (hrid, lv) => {
    if (!stats[hrid]) stats[hrid] = {};
    if (!stats[hrid][lv]) {
      const key = `${hrid}\0${lv}`;
      const q = latestQuote.get(key) || { a: -1, b: -1 };
      stats[hrid][lv] = {
        a: q.a,
        b: q.b,
        vol1d: 0, vol3d: 0, vol5d: 0, vol7d: 0,
        gmv1d: 0, gmv3d: 0, gmv5d: 0, gmv7d: 0,
        firstSeenAt: firstSeen.get(key) ?? dataTs,
        price: [],
      };
    }
    return stats[hrid][lv];
  };

  const coverage = {};
  for (const w of WINDOWS) {
    const windowHours = w.days * 24;
    const windowSec = windowHours * 3600;
    const startTs = dataTs - windowSec;
    const inWindow = normSnaps.filter((s) => s.ts >= startTs && s.ts <= dataTs + 300);
    const N = inWindow.length; // 已按小時桶去重
    coverage[w.key] = { hours: N, windowHours };

    // 蒐集窗口內出現過的所有 key
    const keysInWindow = new Map(); // key → { hrid, lv }
    for (const s of inWindow) {
      for (const [hrid, byLv] of Object.entries(s.items)) {
        for (const lv of Object.keys(byLv)) {
          const key = `${hrid}\0${lv}`;
          if (!keysInWindow.has(key)) keysInWindow.set(key, { hrid, lv });
        }
      }
    }

    for (const [key, { hrid, lv }] of keysInWindow) {
      const fs = firstSeen.get(key) ?? startTs;
      const existedAtStart = fs <= startTs;
      let sumV = 0;
      let sumGmv = 0;
      let neff = 0;
      for (const s of inWindow) {
        if (!existedAtStart && s.ts < fs) continue; // 該等級尚未出現的小時不計入分母
        neff += 1;
        const arr = s.items[hrid]?.[lv];
        if (!arr) continue; // 有採樣但無此物品/等級 → 當小時成交 0
        const e = normalizeEntry(arr);
        sumV += e.v;
        sumGmv += e.v * priceRefOf(e);
      }
      const avgV = neff > 0 ? sumV / neff : 0;
      const avgGmv = neff > 0 ? sumGmv / neff : 0;
      const effHours = existedAtStart
        ? windowHours
        : Math.max(1, Math.min(windowHours, (dataTs - fs) / 3600));
      const entry = ensureEntry(hrid, lv);
      entry[`vol${w.key}`] = Math.round(avgV * effHours);
      entry[`gmv${w.key}`] = Math.round(avgGmv * effHours);
    }
  }

  // 價格趨勢：近 7 天，每 3 小時一桶取均價（最多 56 點），控制 stats.json 體積
  const trendCut = dataTs - 7 * 86400;
  const bucketMs = 3 * 3600;
  const trendBuckets = new Map(); // key → Map(bucketTs → { sum, n })
  for (const s of normSnaps) {
    if (s.ts < trendCut) continue;
    const bTs = Math.floor(s.ts / bucketMs) * bucketMs;
    for (const [hrid, byLv] of Object.entries(s.items)) {
      for (const [lv, arr] of Object.entries(byLv)) {
        const p = arr[2];
        const ref = typeof p === 'number' && p > 0 ? p : priceRefOf(normalizeEntry(arr));
        if (!(ref > 0)) continue;
        const key = `${hrid}\0${lv}`;
        if (!trendBuckets.has(key)) trendBuckets.set(key, new Map());
        const bm = trendBuckets.get(key);
        const cur = bm.get(bTs) || { sum: 0, n: 0 };
        cur.sum += ref;
        cur.n += 1;
        bm.set(bTs, cur);
      }
    }
  }
  for (const [key, bm] of trendBuckets) {
    const sep = key.indexOf('\0');
    const hrid = key.slice(0, sep);
    const lv = key.slice(sep + 1);
    const pts = [...bm.entries()]
      .sort((a, b) => a[0] - b[0])
      .slice(-56)
      .map(([t, { sum, n }]) => [t, Math.round((sum / n) * 100) / 100]);
    ensureEntry(hrid, lv).price = pts;
  }

  return { stats, coverage, dataStartAt };
}
