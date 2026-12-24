import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runGitHubAction } from '../src/github/action.js';
import {
  MAX_DIFF_BYTES,
  createGitHubClient,
  readStreamWithByteLimit,
} from '../src/github/api.js';
import { SUMMARY_MARKER } from '../src/github/summary.js';

const HEAD_SHA_1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_SHA_2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const SAMPLE_PR_DIFF = [
  'diff --git a/src/auth.ts b/src/auth.ts',
  '--- a/src/auth.ts',
  '+++ b/src/auth.ts',
  '@@ -1,3 +1,3 @@',
  ' export function verify(a: string, b: string) {',
  '-  return a === b;',
  '+  return a.includes(b);',
  ' }',
].join('\n');

function makeEventJson(options: {
  headSha: string;
  isFork?: boolean;
  pullNumber?: number;
  body?: string;
}): string {
  return JSON.stringify({
    repository: { full_name: 'octo-org/demo-repo' },
    pull_request: {
      number: options.pullNumber ?? 7,
      body: options.body,
      head: {
        sha: options.headSha,
        repo: {
          fork: options.isFork ?? false,
          full_name: options.isFork ? 'contributor/demo-repo' : 'octo-org/demo-repo',
        },
      },
    },
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(body: string, status = 200, headers?: Record<string, string>): Response {
  return new Response(body, { status, headers });
}

describe('createGitHubClient', () => {
  it('paginates issue comments with per_page=100 and locates summary marker on page 2', async () => {
    const requestedUrls: string[] = [];
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `comment ${i}` }));
    const page2 = [{ id: 101, body: `${SUMMARY_MARKER}\n<!-- diffhound:sha:${HEAD_SHA_1} -->` }];

    const client = createGitHubClient({
      token: 'ghp_test',
      owner: 'octo-org',
      repo: 'demo-repo',
      fetchFn: async (url) => {
        requestedUrls.push(url);
        if (url.endsWith('&page=1')) return jsonResponse(page1);
        if (url.endsWith('&page=2')) return jsonResponse(page2);
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const comments = await client.listIssueComments(7);
    assert.equal(comments.length, 101);
    assert.equal(requestedUrls.length, 2);
    assert.match(requestedUrls[0]!, /per_page=100&page=1$/);
    assert.match(requestedUrls[1]!, /per_page=100&page=2$/);
  });

  it('rejects oversized PR diffs exceeding MAX_DIFF_BYTES', async () => {
    const client = createGitHubClient({
      token: 'ghp_test',
      owner: 'octo-org',
      repo: 'demo-repo',
      maxDiffBytes: 16,
      fetchFn: async () =>
        textResponse('01234567890123456789', 200, {
          'content-length': '20',
        }),
    });

    await assert.rejects(() => client.getPullRequestDiff(7), /exceeds max allowed size/);
    assert.equal(MAX_DIFF_BYTES, 10 * 1024 * 1024);
  });

  it('stream-bounds chunked PR diffs without content-length and handles null body', async () => {
    let cancelled = false;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(12));
      },
      cancel() {
        cancelled = true;
      },
    });

    const client = createGitHubClient({
      token: 'ghp_test',
      owner: 'octo-org',
      repo: 'demo-repo',
      maxDiffBytes: 20,
      fetchFn: async () => new Response(chunkedStream, { status: 200 }),
    });

    await assert.rejects(() => client.getPullRequestDiff(7), /exceeds max allowed size/);
    assert.equal(cancelled, true);

    const empty = await readStreamWithByteLimit(null, 20, 'null stream');
    assert.equal(empty.byteLength, 0);
  });
});

describe('runGitHubAction', () => {
  it('posts PR review with pull_request.head.sha and creates summary comment on first run', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const out: string[] = [];
    const err: string[] = [];

    const code = await runGitHubAction({
      env: {
        GITHUB_EVENT_PATH: '/fake/event.json',
        GITHUB_TOKEN: 'ghp_test',
        GEMINI_API_KEY: 'gm_test',
        GITHUB_SHA: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      },
      readEventFile: () => makeEventJson({ headSha: HEAD_SHA_1 }),
      fetchFn: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (method === 'GET' && url.includes('/issues/7/comments')) {
          return jsonResponse([]);
        }
        if (method === 'GET' && url.includes('/pulls/7')) {
          return textResponse(SAMPLE_PR_DIFF);
        }
        if (method === 'POST' && url.includes('/pulls/7/reviews')) {
          return jsonResponse({ id: 500 });
        }
        if (method === 'POST' && url.includes('/issues/7/comments')) {
          return jsonResponse({ id: 99, body: (body as { body: string }).body });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      },
      createInteraction: async () => ({
        output_text: JSON.stringify({
          findings: [
            {
              file: 'src/auth.ts',
              startLine: 2,
              endLine: 2,
              severity: 'critical',
              confidence: 0.96,
              comment: 'Substring match bypasses exact token comparison.',
              suggestion: '  return a === b;',
            },
          ],
        }),
      }),
      io: {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
      },
    });

    assert.equal(code, 0);
    assert.equal(err.length, 0);

    const reviewCall = calls.find((c) => c.method === 'POST' && c.url.includes('/reviews'));
    assert.ok(reviewCall);
    const reviewBody = reviewCall.body as {
      commit_id: string;
      event: string;
      comments: Array<{ path: string; line: number; side: string; body: string }>;
    };
    assert.equal(reviewBody.commit_id, HEAD_SHA_1);
    assert.equal(reviewBody.event, 'COMMENT');
    assert.equal(reviewBody.comments.length, 1);
    assert.equal(reviewBody.comments[0]!.side, 'RIGHT');
    assert.match(reviewBody.comments[0]!.body, /```suggestion/);

    const commentCall = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/issues/7/comments'),
    );
    assert.ok(commentCall);
    assert.match(
      (commentCall.body as { body: string }).body,
      new RegExp(`<!-- diffhound:sha:${HEAD_SHA_1} -->`),
    );
  });

  it('skips diff fetch and LLM call when last reviewed SHA matches head SHA', async () => {
    const calls: string[] = [];
    let llmCalls = 0;
    const out: string[] = [];

    const code = await runGitHubAction({
      env: {
        GITHUB_EVENT_PATH: '/fake/event.json',
        GITHUB_TOKEN: 'ghp_test',
        GEMINI_API_KEY: 'gm_test',
      },
      readEventFile: () => makeEventJson({ headSha: HEAD_SHA_1 }),
      fetchFn: async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/issues/7/comments')) {
          return jsonResponse([
            {
              id: 99,
              body: `${SUMMARY_MARKER}\n<!-- diffhound:sha:${HEAD_SHA_1} -->\nexisting`,
            },
          ]);
        }
        throw new Error(`Unexpected call: ${url}`);
      },
      createInteraction: async () => {
        llmCalls += 1;
        return { output_text: '{"findings":[]}' };
      },
      io: {
        stdout: (t) => out.push(t),
        stderr: () => {},
      },
    });

    assert.equal(code, 0);
    assert.equal(llmCalls, 0);
    assert.equal(calls.length, 1);
    assert.match(out.join('\n'), /Already reviewed commit/);
  });

  it('updates existing summary comment in place on a new head SHA', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    const code = await runGitHubAction({
      env: {
        GITHUB_EVENT_PATH: '/fake/event.json',
        GITHUB_TOKEN: 'ghp_test',
        GEMINI_API_KEY: 'gm_test',
      },
      readEventFile: () => makeEventJson({ headSha: HEAD_SHA_2 }),
      fetchFn: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (method === 'GET' && url.includes('/issues/7/comments')) {
          return jsonResponse([
            {
              id: 99,
              body: `${SUMMARY_MARKER}\n<!-- diffhound:sha:${HEAD_SHA_1} -->\nold summary`,
            },
          ]);
        }
        if (method === 'GET' && url.includes('/pulls/7')) {
          return textResponse(SAMPLE_PR_DIFF);
        }
        if (method === 'PATCH' && url.includes('/issues/comments/99')) {
          return jsonResponse({ id: 99, body: (body as { body: string }).body });
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      },
      createInteraction: async () => ({ output_text: '{"findings":[]}' }),
      io: {
        stdout: () => {},
        stderr: () => {},
      },
    });

    assert.equal(code, 0);
    const patchCall = calls.find(
      (c) => c.method === 'PATCH' && c.url.includes('/issues/comments/99'),
    );
    assert.ok(patchCall);
    assert.match(
      (patchCall.body as { body: string }).body,
      new RegExp(`<!-- diffhound:sha:${HEAD_SHA_2} -->`),
    );
    assert.equal(
      calls.some((c) => c.method === 'POST' && c.url.includes('/issues/7/comments')),
      false,
    );
  });

  it('skips cleanly on fork PRs without GEMINI_API_KEY and fails loudly on non-fork PRs', async () => {
    let fetchCalls = 0;
    const forkOut: string[] = [];
    const forkCode = await runGitHubAction({
      env: {
        GITHUB_EVENT_PATH: '/fake/event.json',
        GITHUB_TOKEN: 'ghp_test',
      },
      readEventFile: () => makeEventJson({ headSha: HEAD_SHA_1, isFork: true }),
      fetchFn: async () => {
        fetchCalls += 1;
        throw new Error('Should not fetch on skipped fork PR');
      },
      io: {
        stdout: (t) => forkOut.push(t),
        stderr: () => {},
      },
    });
    assert.equal(forkCode, 0);
    assert.equal(fetchCalls, 0);
    assert.match(forkOut.join('\n'), /Skipping review on fork PR/);

    const err: string[] = [];
    const nonForkCode = await runGitHubAction({
      env: {
        GITHUB_EVENT_PATH: '/fake/event.json',
        GITHUB_TOKEN: 'ghp_test',
      },
      readEventFile: () => makeEventJson({ headSha: HEAD_SHA_1, isFork: false }),
      io: {
        stdout: () => {},
        stderr: (t) => err.push(t),
      },
    });
    assert.equal(nonForkCode, 1);
    assert.match(err.join('\n'), /Missing GEMINI_API_KEY/);
  });

  it('supports OpenAI-compatible provider in GitHub Action and skips cleanly on forks without key', async () => {
    let openaiCalls = 0;
    const forkOut: string[] = [];

    const forkCode = await runGitHubAction({
      env: {
        GITHUB_EVENT_PATH: '/fake/event.json',
        GITHUB_TOKEN: 'ghp_test',
        INPUT_PROVIDER: 'openai',
      },
      readEventFile: () => makeEventJson({ headSha: HEAD_SHA_1, isFork: true }),
      io: {
        stdout: (t) => forkOut.push(t),
        stderr: () => {},
      },
    });
    assert.equal(forkCode, 0);
    assert.match(forkOut.join('\n'), /OPENAI_API_KEY not available/);

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const okCode = await runGitHubAction({
      env: {
        GITHUB_EVENT_PATH: '/fake/event.json',
        GITHUB_TOKEN: 'ghp_test',
        INPUT_PROVIDER: 'openai',
        OPENAI_API_KEY: 'sk-action-test',
        INPUT_MODEL: 'gpt-4.1-mini',
      },
      readEventFile: () => makeEventJson({ headSha: HEAD_SHA_1 }),
      fetchFn: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.includes('/chat/completions')) {
          openaiCalls += 1;
          return jsonResponse({
            choices: [
              {
                message: {
                  content: JSON.stringify({ findings: [] }),
                },
              },
            ],
          });
        }
        if (method === 'GET' && url.includes('/issues/7/comments')) {
          return jsonResponse([]);
        }
        if (method === 'GET' && url.includes('/pulls/7')) {
          return textResponse(SAMPLE_PR_DIFF);
        }
        if (method === 'POST' && url.includes('/issues/7/comments')) {
          return jsonResponse({ id: 101, body: (body as { body: string }).body });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      },
      io: {
        stdout: () => {},
        stderr: () => {},
      },
    });

    assert.equal(okCode, 0);
    assert.equal(openaiCalls, 1);
    const commentCall = calls.find((c) => c.method === 'POST' && c.url.includes('/issues/7/comments'));
    assert.ok(commentCall);
    assert.match((commentCall.body as { body: string }).body, /Provider \| `openai`/);
  });

  it('fetches linked issues referenced in PR body, skips 404/PR refs, and renders Linked Issue Checks', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let capturedInput = '';

    const code = await runGitHubAction({
      env: {
        GITHUB_EVENT_PATH: '/fake/event.json',
        GITHUB_TOKEN: 'ghp_test',
        GEMINI_API_KEY: 'gm_test',
      },
      readEventFile: () =>
        makeEventJson({
          headSha: HEAD_SHA_1,
          body: 'Closes #42\nFixes #404\nResolves #99',
        }),
      fetchFn: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (method === 'GET' && url.includes('/issues/7/comments')) {
          return jsonResponse([]);
        }
        if (method === 'GET' && url.includes('/pulls/7')) {
          return textResponse(SAMPLE_PR_DIFF);
        }
        if (method === 'GET' && url.endsWith('/issues/42')) {
          return jsonResponse({
            number: 42,
            title: 'Prevent substring token bypass',
            body: 'Verify full token equality.',
            state: 'open',
          });
        }
        if (method === 'GET' && url.endsWith('/issues/404')) {
          return new Response('Not Found', { status: 404 });
        }
        if (method === 'GET' && url.endsWith('/issues/99')) {
          return jsonResponse({
            number: 99,
            title: 'Some other PR',
            body: 'Ignore me',
            state: 'open',
            pull_request: { url: 'https://api.github.com/repos/octo-org/demo-repo/pulls/99' },
          });
        }
        if (method === 'POST' && url.includes('/issues/7/comments')) {
          return jsonResponse({ id: 202, body: (body as { body: string }).body });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      },
      createInteraction: async (req) => {
        capturedInput = req.input;
        return {
          output_text: JSON.stringify({
            findings: [],
            issueChecks: [
              {
                issueNumber: 42,
                status: 'missing',
                summary: 'Still uses includes() instead of exact match.',
                missingRequirements: ['Verify exact equality'],
              },
            ],
          }),
        };
      },
      io: {
        stdout: () => {},
        stderr: () => {},
      },
    });

    assert.equal(code, 0);
    assert.match(capturedInput, /Prevent substring token bypass/);
    assert.equal(capturedInput.includes('Some other PR'), false);
    const commentCall = calls.find((c) => c.method === 'POST' && c.url.includes('/issues/7/comments'));
    assert.ok(commentCall);
    assert.match((commentCall.body as { body: string }).body, /### Linked Issue Checks/);
    assert.match((commentCall.body as { body: string }).body, /#42 — MISSING/);
  });
});
