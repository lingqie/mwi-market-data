/**
 * Cloudflare Worker — 每小時觸發 GitHub Actions workflow_dispatch
 *
 * 原因：GitHub 原生 schedule 在公共倉庫大量跳班（實測每天僅 4~6 次），
 *      而 workflow_dispatch 走 API 排隊，不會被 schedule 機制跳過。
 *
 * 必要 Secret：GH_TOKEN（Fine-grained PAT，僅授權目標 repo 的 Actions: Read and write）
 * 非必要 Secret：TRIGGER_KEY（設定後才開放帶 Bearer 驗證的手動 HTTP 觸發，方便測試）
 */

export async function dispatchWorkflow(
  { token, repo, workflowFile, ref },
  fetchFn = fetch,
) {
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`;
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'mwi-market-cron-trigger/1.0',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref }),
  });
  const ok = res.status === 204;
  const bodyText = ok ? '' : await res.text();
  return { ok, status: res.status, body: bodyText };
}

export default {
  async scheduled(controller, env, ctx) {
    const run = dispatchWorkflow({
      token: env.GH_TOKEN,
      repo: env.GITHUB_REPO || 'lingqie/mwi-market-data',
      workflowFile: env.WORKFLOW_FILE || 'collect.yml',
      ref: env.WORKFLOW_REF || 'main',
    });
    ctx.waitUntil(run);
    const out = await run;
    if (!out.ok) {
      throw new Error(
        `workflow_dispatch 失敗 status=${out.status} body=${out.body}`,
      );
    }
    console.log(
      `dispatched ${env.GITHUB_REPO} ${env.WORKFLOW_FILE} @${env.WORKFLOW_REF} cron=${controller.cron}`,
    );
  },

  async fetch(request, env) {
    if (!env.TRIGGER_KEY) {
      return new Response('Manual HTTP trigger disabled', { status: 405 });
    }
    if (request.headers.get('Authorization') !== `Bearer ${env.TRIGGER_KEY}`) {
      return new Response('Unauthorized', { status: 401 });
    }
    const out = await dispatchWorkflow({
      token: env.GH_TOKEN,
      repo: env.GITHUB_REPO || 'lingqie/mwi-market-data',
      workflowFile: env.WORKFLOW_FILE || 'collect.yml',
      ref: env.WORKFLOW_REF || 'main',
    });
    return Response.json(out, { status: out.ok ? 200 : 502 });
  },
};
