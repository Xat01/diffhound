import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  DEFAULT_WORKER_GEMINI_MODEL,
  handleWorkerRequest,
  type WorkerEnv,
  type WorkerExecutionContext,
} from '../src/worker/index.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const WEBHOOK_SECRET = 'whsec_test_secret';
const HEAD_SHA = 'cccccccccccccccccccccccccccccccccccccccc';

const TEST_ENV: WorkerEnv = {
  GITHUB_APP_ID: '98765',
  GITHUB_APP_PRIVATE_KEY: TEST_PEM,
  GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
  GEMINI_API_KEY: 'gm_test_key',
};

const SAMPLE_PR_DIFF = [
  'diff --git a/src/login.ts b/src/login.ts',
  '--- a/src/login.ts',
  '+++ b/src/login.ts',
  '@@ -1,3 +1,3 @@',
  ' export function check(a: string, b: string) {',
  '-  return a === b;',
  '+  return a.startsWith(b);',
  ' }',
].join('\n');

function makeWebhookRequest(
  eventName: string,
  payload: Record<string, unknown>,
  overrideSig?: string,
): Request {
  const body = JSON.stringify(payload);
  const sig =
    overrideSig ??
    `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`;
  return new Request('https://diffhound.example.workers.dev/webhooks/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GitHub-Event': eventName,
      'X-Hub-Signature-256': sig,
    },
    body,
  });
}

function makeCtx(): { ctx: WorkerExecutionContext; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  const ctx: WorkerExecutionContext = {
    waitUntil(promise: Promise<unknown>) {
      promises.push(promise);
    },
  };
  return { ctx, promises };
}

describe('handleWorkerRequest', () => {
  it('returns 200 OK on GET /health', async () => {
    const { ctx } = makeCtx();
    const res = await handleWorkerRequest(
      new Request('https://diffhound.example.workers.dev/health'),
      TEST_ENV,
      ctx,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, service: 'diffhound' });
  });

  it('rejects invalid HMAC signatures with 401 and schedules no work', async () => {
    const { ctx, promises } = makeCtx();
    const req = makeWebhookRequest(
      'pull_request',
      { action: 'opened' },
      'sha256=' + '0'.repeat(64),
    );
    const res = await handleWorkerRequest(req, TEST_ENV, ctx);
    assert.equal(res.status, 401);
    assert.equal(promises.length, 0);
  });

  it('ignores non-pull_request events and unsupported actions with 200', async () => {
    const { ctx, promises } = makeCtx();

    const pushRes = await handleWorkerRequest(
      makeWebhookRequest('push', { ref: 'refs/heads/main' }),
      TEST_ENV,
      ctx,
    );
    assert.equal(pushRes.status, 200);
    assert.deepEqual(await pushRes.json(), { ignored: true, reason: 'event' });

    const closedRes = await handleWorkerRequest(
      makeWebhookRequest('pull_request', { action: 'closed' }),
      TEST_ENV,
      ctx,
    );
    assert.equal(closedRes.status, 200);
    assert.deepEqual(await closedRes.json(), { ignored: true, reason: 'action' });
    assert.equal(promises.length, 0);
  });

  it('returns 413 and cancels stream on oversized chunked webhook body', async () => {
    let cancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(600 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request('https://diffhound.example.workers.dev/webhooks/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'pull_request',
        'X-Hub-Signature-256': 'sha256=' + 'a'.repeat(64),
      },
      body: hugeStream,
      duplex: 'half',
    } as RequestInit);

    const { ctx, promises } = makeCtx();
    const res = await handleWorkerRequest(req, TEST_ENV, ctx);
    assert.equal(res.status, 413);
    assert.equal(cancelled, true);
    assert.equal(promises.length, 0);
  });

  it('returns 202 Accepted immediately and completes review inside ctx.waitUntil', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const logs: Record<string, unknown>[] = [];
    const errors: Record<string, unknown>[] = [];

    const req = makeWebhookRequest('pull_request', {
      action: 'opened',
      installation: { id: 42 },
      repository: { full_name: 'octo-org/demo-repo' },
      pull_request: {
        number: 12,
        head: { sha: HEAD_SHA },
      },
    });

    const { ctx, promises } = makeCtx();
    const res = await handleWorkerRequest(req, TEST_ENV, ctx, {
      fetchFn: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (method === 'POST' && url.includes('/app/installations/42/access_tokens')) {
          return new Response(JSON.stringify({ token: 'ghs_worker_tok' }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'GET' && url.includes('/issues/12/comments')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'GET' && url.includes('/pulls/12')) {
          return new Response(SAMPLE_PR_DIFF, { status: 200 });
        }
        if (method === 'POST' && url.includes('/pulls/12/reviews')) {
          return new Response(JSON.stringify({ id: 700 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'POST' && url.includes('/issues/12/comments')) {
          return new Response(
            JSON.stringify({ id: 88, body: (body as { body: string }).body }),
            {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      },
      createInteraction: async () => ({
        output_text: JSON.stringify({
          findings: [
            {
              file: 'src/login.ts',
              startLine: 2,
              endLine: 2,
              severity: 'critical',
              confidence: 0.94,
              comment: 'Prefix check allows auth bypass.',
              suggestion: '  return a === b;',
            },
          ],
        }),
      }),
      log: (entry) => logs.push(entry),
      logError: (entry) => errors.push(entry),
    });

    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), {
      accepted: true,
      pullNumber: 12,
      headSha: HEAD_SHA,
    });
    assert.equal(promises.length, 1);

    await Promise.all(promises);

    assert.equal(errors.length, 0);
    const completeLog = logs.find((entry) => entry.event === 'diffhound.review_complete');
    assert.ok(completeLog);
    assert.equal(completeLog.inlineCount, 1);
    assert.equal(
      calls.some((c) => c.method === 'POST' && c.url.includes('/access_tokens')),
      true,
    );
    assert.equal(
      calls.some((c) => c.method === 'POST' && c.url.includes('/pulls/12/reviews')),
      true,
    );
    assert.equal(
      calls.some((c) => c.method === 'POST' && c.url.includes('/issues/12/comments')),
      true,
    );
    assert.equal(completeLog.provider, 'gemini');
    assert.equal(completeLog.model, DEFAULT_WORKER_GEMINI_MODEL);
    assert.equal(completeLog.model, 'gemini-3.5-flash-lite');
    assert.equal(completeLog.thinkingLevel, undefined);
    assert.ok(completeLog.timingsMs);
  });

  it('supports OpenAI-compatible Worker configuration without GEMINI_API_KEY', async () => {
    const logs: Record<string, unknown>[] = [];
    const errors: Record<string, unknown>[] = [];
    let openaiCalls = 0;

    const openaiEnv: WorkerEnv = {
      GITHUB_APP_ID: '98765',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      DIFFHOUND_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk_worker_test',
    };

    const req = makeWebhookRequest('pull_request', {
      action: 'opened',
      installation: { id: 42 },
      repository: { full_name: 'octo-org/demo-repo' },
      pull_request: {
        number: 19,
        head: { sha: HEAD_SHA },
      },
    });

    const { ctx, promises } = makeCtx();
    const res = await handleWorkerRequest(req, openaiEnv, ctx, {
      fetchFn: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        if (url.includes('/chat/completions')) {
          openaiCalls += 1;
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"findings":[]}' } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (method === 'POST' && url.includes('/app/installations/42/access_tokens')) {
          return new Response(JSON.stringify({ token: 'ghs_worker_tok' }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'GET' && url.includes('/issues/19/comments')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'GET' && url.includes('/pulls/19')) {
          return new Response(SAMPLE_PR_DIFF, { status: 200 });
        }
        if (method === 'POST' && url.includes('/issues/19/comments')) {
          return new Response(
            JSON.stringify({ id: 90, body: (body as { body: string }).body }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      },
      log: (entry) => logs.push(entry),
      logError: (entry) => errors.push(entry),
    });

    assert.equal(res.status, 202);
    await Promise.all(promises);

    assert.equal(errors.length, 0);
    assert.equal(openaiCalls, 1);
    const completeLog = logs.find((entry) => entry.event === 'diffhound.review_complete');
    assert.ok(completeLog);
    assert.equal(completeLog.provider, 'openai');
    assert.ok(completeLog.timingsMs);
  });

  it('passes PR body linked issues through Worker review and logs counts', async () => {
    const logs: Record<string, unknown>[] = [];
    const errors: Record<string, unknown>[] = [];
    let postedSummary = '';

    const req = makeWebhookRequest('pull_request', {
      action: 'opened',
      installation: { id: 42 },
      repository: { full_name: 'octo-org/demo-repo' },
      pull_request: {
        number: 25,
        body: 'Fixes #55',
        head: { sha: HEAD_SHA },
      },
    });

    const { ctx, promises } = makeCtx();
    const res = await handleWorkerRequest(req, TEST_ENV, ctx, {
      fetchFn: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        if (method === 'POST' && url.includes('/app/installations/42/access_tokens')) {
          return new Response(JSON.stringify({ token: 'ghs_worker_tok' }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'GET' && url.includes('/issues/25/comments')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'GET' && url.includes('/pulls/25')) {
          return new Response(SAMPLE_PR_DIFF, { status: 200 });
        }
        if (method === 'GET' && url.endsWith('/issues/55')) {
          return new Response(
            JSON.stringify({
              number: 55,
              title: 'Require exact token match',
              body: 'Do not accept prefix matches.',
              state: 'open',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (method === 'POST' && url.includes('/issues/25/comments')) {
          postedSummary = (body as { body: string }).body;
          return new Response(JSON.stringify({ id: 91, body: postedSummary }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      },
      createInteraction: async () => ({
        output_text: JSON.stringify({
          findings: [],
          issueChecks: [
            {
              issueNumber: 55,
              status: 'missing',
              summary: 'Uses startsWith() instead of exact match.',
              missingRequirements: ['Reject prefix matches'],
            },
          ],
        }),
      }),
      log: (entry) => logs.push(entry),
      logError: (entry) => errors.push(entry),
    });

    assert.equal(res.status, 202);
    await Promise.all(promises);

    assert.equal(errors.length, 0);
    assert.match(postedSummary, /### Linked Issue Checks/);
    assert.match(postedSummary, /#55 — MISSING/);
    const completeLog = logs.find((entry) => entry.event === 'diffhound.review_complete');
    assert.ok(completeLog);
    assert.equal(completeLog.linkedIssues, 1);
    assert.equal(completeLog.issueChecks, 1);
  });
});
