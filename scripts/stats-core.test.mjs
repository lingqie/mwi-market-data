import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeItems,
  extractAllLevels,
  priceRefOf,
  computeStats,
} from './stats-core.mjs';

test('extractAllLevels 保留所有強化等級並過濾全空條目', () => {
  const items = extractAllLevels({
    '/items/bow': {
      '0': { a: 100, b: 90, p: 95, v: 10 },
      '7': { a: -1, b: 1300, p: null, v: 2 },
      '8': { a: -1, b: -1, p: null, v: 0 },
    },
  });
  assert.deepEqual(Object.keys(items['/items/bow']).sort(), ['0', '7']);
  assert.deepEqual(items['/items/bow']['7'], [-1, 1300, null, 2]);
});

test('normalizeItems 相容舊版只有 level 0 的物件格式與新版緊湊陣列', () => {
  const oldFmt = normalizeItems({ '/items/log': { a: 20, b: 18, p: 19, v: 50 } });
  assert.deepEqual(oldFmt['/items/log'], { '0': [20, 18, 19, 50] });

  const newFmt = normalizeItems({ '/items/bow': { '7': [1000, 900, null, 5] } });
  assert.deepEqual(newFmt['/items/bow'], { '7': [1000, 900, null, 5] });
});

test('priceRefOf：優先 p，其次買賣中間價，再來單邊', () => {
  assert.equal(priceRefOf({ a: 120, b: 100, p: 110, v: 1 }), 110);
  assert.equal(priceRefOf({ a: 120, b: 100, p: null, v: 1 }), 110);
  assert.equal(priceRefOf({ a: -1, b: 80, p: null, v: 1 }), 80);
  assert.equal(priceRefOf({ a: -1, b: -1, p: null, v: 0 }), 0);
});

test('稀疏採樣下按小時均值校正：5 個小時桶不再被低估成 5 小時量', () => {
  const dayAgo = 1_000_000;
  const dataTs = dayAgo + 24 * 3600;
  // 24 小時內只抓到 5 個小時快照（模擬 GitHub Actions 跳過排程）
  const hours = [2, 7, 11, 17, 22];
  const snapshots = hours.map((h) => ({
    ts: dayAgo + h * 3600,
    items: { '/items/log': { '0': [20, 19, 20, 100] } }, // 每小時 100 件
  }));
  // 補更早的快照，證明「窗口開始前已存在」才外推到 24h
  snapshots.unshift({ ts: dayAgo - 3600, items: { '/items/log': { '0': [20, 19, 20, 100] } } });

  const { stats, coverage } = computeStats(snapshots, dataTs);
  assert.equal(coverage['1d'].hours, 5);
  assert.equal(stats['/items/log']['0'].vol1d, 2400); // 100/h × 24h
  assert.equal(stats['/items/log']['0'].gmv1d, 48000); // 2400 × 20
  assert.equal(stats['/items/log']['0'].a, 20);
  assert.equal(stats['/items/log']['0'].b, 19);
});

test('新出現的強化等級不會拿剛出現 2 小時的資料外推成 7 天量', () => {
  const dataTs = 2_000_000;
  const snapshots = [];
  // 前 5 天只有 level 0
  for (let d = 5; d >= 1; d--) {
    snapshots.push({
      ts: dataTs - d * 86400,
      items: { '/items/bow': { '0': [100, 90, 95, 100] } },
    });
  }
  // 最近 3 小時才開始有 +7，每小時 4 件（平均價 1000）
  for (const h of [3, 2, 1]) {
    snapshots.push({
      ts: dataTs - h * 3600,
      items: { '/items/bow': { '7': [1000, 990, 1000, 4] } },
    });
  }

  const { stats } = computeStats(snapshots, dataTs);
  // +7 只在最近 3 小時存在，3d / 7d 應接近「3 小時 × 4 件/小時 = 12」，絕不能乘 72/168
  assert.ok(stats['/items/bow']['7'].vol7d <= 16, `vol7d=${stats['/items/bow']['7'].vol7d}`);
  assert.ok(stats['/items/bow']['7'].vol7d >= 8, `vol7d=${stats['/items/bow']['7'].vol7d}`);
  assert.equal(stats['/items/bow']['7'].gmv7d, stats['/items/bow']['7'].vol7d * 1000);
  // level 0 不受影響
  assert.ok(stats['/items/bow']['0'].vol7d > 0);
});

test('等級缺失的快照計入分母（避免某等級只有幾筆成交卻被放大）', () => {
  const dataTs = 3_000_000;
  const snapshots = [
    { ts: dataTs - 5 * 3600, items: { '/items/x': { '0': [10, 9, 10, 50] } } },
    { ts: dataTs - 4 * 3600, items: { '/items/x': { '0': [10, 9, 10, 50] } } },
    { ts: dataTs - 3 * 3600, items: {} }, // +7 這小時沒成交
    { ts: dataTs - 2 * 3600, items: { '/items/x': { '7': [100, 90, 95, 20] } } },
    { ts: dataTs - 1 * 3600, items: { '/items/x': { '7': [100, 90, 95, 20] } } },
  ];
  // 讓 +7 在窗口開始前已出現，測 Neff 分母是否含缺失小時
  snapshots.unshift({ ts: dataTs - 30 * 3600, items: { '/items/x': { '7': [100, 90, 95, 0] } } });
  const { stats } = computeStats(snapshots, dataTs);
  // 窗口內共 5 個小時桶（5,4,3,2,1h 前），+7 在 2h、1h 各 20 件 → 均值 (40)/5 = 8/h → vol1d = 8*24 = 192
  assert.equal(stats['/items/x']['7'].vol1d, 192);
});
