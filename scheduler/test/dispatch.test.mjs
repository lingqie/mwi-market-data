import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { dispatchWorkflow } from '../src/index.js';

const cfg = {
  token: 'ghp_test_secret',
  repo: 'lingqie/mwi-market-data',
  workflowFile: 'collect.yml',
  ref: 'main',
};

test('dispatchWorkflow：正確呼叫 dispatches API，204 視為成功', async () => {
  let capturedUrl = null;
  let capturedOpts = null;
  const fakeFetch = async (url, opts) => {
    capturedUrl = url;
    capturedOpts = opts;
    return { status: 204, text: async () => '' };
  };
  const res = await dispatchWorkflow(cfg, fakeFetch);
  assert.equal(res.ok, true);
  assert.equal(
    capturedUrl,
    'https://api.github.com/repos/lingqie/mwi-market-data/actions/workflows/collect.yml/dispatches',
  );
  assert.equal(capturedOpts.method, 'POST');
  assert.equal(capturedOpts.headers.Authorization, 'Bearer ghp_test_secret');
  assert.deepEqual(JSON.parse(capturedOpts.body), { ref: 'main' });
});

test('dispatchWorkflow：非 204 回傳錯誤狀態與訊息', async () => {
  const fakeFetch = async () => ({
    status: 404,
    text: async () => '{"message":"Not Found"}',
  });
  const res = await dispatchWorkflow(cfg, fakeFetch);
  assert.equal(res.ok, false);
  assert.equal(res.status, 404);
  assert.match(res.body, /Not Found/);
});

test('scheduled：dispatch 失敗時拋錯讓 Cloudflare 記為失敗', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 401, text: async () => 'Bad credentials' });
  try {
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    await assert.rejects(
      worker.scheduled({ cron: '12 * * * *' }, { GH_TOKEN: 'bad' }, ctx),
      /401/,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('fetch：未設 TRIGGER_KEY 時拒絕手動 HTTP 觸發；設了則需 Bearer 驗證', async () => {
  const noKey = await worker.fetch(new Request('https://example.com'), {
    GH_TOKEN: 'x',
  });
  assert.equal(noKey.status, 405);

  const wrongAuth = await worker.fetch(
    new Request('https://example.com', { headers: { Authorization: 'Bearer wrong' } }),
    { GH_TOKEN: 'x', TRIGGER_KEY: 'right' },
  );
  assert.equal(wrongAuth.status, 401);
});
