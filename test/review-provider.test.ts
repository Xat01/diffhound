import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseUnifiedDiff } from '../src/diff/parser.js';
import { DEFAULT_MAX_OUTPUT_TOKENS, DEFAULT_MODEL, normalizeThinkingLevel } from '../src/review/gemini.js';
import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  isLoopbackBaseUrl,
  reviewDiffWithOpenAI,
} from '../src/review/openai.js';
import { normalizeProviderName, resolveProviderConfig, reviewDiff } from '../src/review/provider.js';

const SAMPLE_DIFF = [
  'diff --git a/src/auth.ts b/src/auth.ts',
  '--- a/src/auth.ts',
  '+++ b/src/auth.ts',
  '@@ -1,3 +1,3 @@',
  ' export function checkToken(a: string, b: string) {',
  '-  return a === b;',
  '+  return a.includes(b);',
  ' }',
].join('\n');

describe('isLoopbackBaseUrl', () => {
  it('recognizes localhost, 127.0.0.1, and ::1 loopback URLs', () => {
    assert.equal(isLoopbackBaseUrl('http://localhost:11434/v1'), true);
    assert.equal(isLoopbackBaseUrl('http://127.0.0.1:8080/v1'), true);
    assert.equal(isLoopbackBaseUrl('http://[::1]:11434/v1'), true);
    assert.equal(isLoopbackBaseUrl('https://api.openai.com/v1'), false);
    assert.equal(isLoopbackBaseUrl('not-a-url'), false);
  });
});

describe('reviewDiffWithOpenAI', () => {
  it('sends json_schema strict request and filters findings', async () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody: Record<string, unknown> | null = null;

    const output = await reviewDiffWithOpenAI(files, {
      apiKey: 'sk-test-123',
      model: 'gpt-4.1-mini',
      baseUrl: 'https://api.example.test/v1/',
      fetchFn: async (url, init) => {
        capturedUrl = url;
        capturedAuth = (init?.headers as Record<string, string>).Authorization ?? '';
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    findings: [
                      {
                        file: 'src/auth.ts',
                        startLine: 2,
                        endLine: 2,
                        severity: 'critical',
                        confidence: 0.96,
                        comment: 'Substring match allows bypass.',
                        suggestion: '  return a === b;',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    assert.equal(capturedUrl, 'https://api.example.test/v1/chat/completions');
    assert.equal(capturedAuth, 'Bearer sk-test-123');
    assert.ok(capturedBody);
    const body = capturedBody as Record<string, unknown>;
    assert.equal(body.model, 'gpt-4.1-mini');
    assert.equal(body.temperature, 0);
    assert.equal(body.max_tokens, DEFAULT_MAX_OUTPUT_TOKENS);
    assert.equal((body.response_format as { type: string }).type, 'json_schema');
    assert.equal(
      (body.response_format as { json_schema: { strict: boolean } }).json_schema.strict,
      true,
    );
    assert.equal(output.provider, 'openai');
    assert.equal(output.model, 'gpt-4.1-mini');
    assert.equal(output.findings.length, 1);
  });

  it('falls back to json_object on HTTP 400 rejecting json_schema and strips markdown fences', async () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    const formats: string[] = [];

    const output = await reviewDiffWithOpenAI(files, {
      apiKey: 'sk-test-123',
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { response_format: { type: string } };
        formats.push(body.response_format.type);
        if (formats.length === 1) {
          return new Response('Unsupported response_format json_schema', { status: 400 });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '```json\n{"findings":[]}\n```',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    assert.deepEqual(formats, ['json_schema', 'json_object']);
    assert.equal(output.findings.length, 0);
  });

  it('uses max_completion_tokens and omits temperature for reasoning models', async () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    let capturedBody: Record<string, unknown> | null = null;

    await reviewDiffWithOpenAI(files, {
      apiKey: 'sk-test-123',
      model: 'o4-mini',
      fetchFn: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"findings":[]}' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    assert.ok(capturedBody);
    const body = capturedBody as Record<string, unknown>;
    assert.equal(body.max_completion_tokens, DEFAULT_MAX_OUTPUT_TOKENS);
    assert.equal('max_tokens' in body, false);
    assert.equal('temperature' in body, false);
  });

  it('allows loopback base URL without API key and throws for remote base URL without key', async () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    const prevKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      let seenHeaders: Record<string, string> = {};
      await reviewDiffWithOpenAI(files, {
        baseUrl: 'http://localhost:11434/v1',
        model: 'qwen2.5-coder',
        fetchFn: async (_url, init) => {
          seenHeaders = (init?.headers as Record<string, string>) ?? {};
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"findings":[]}' } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      });
      assert.equal('Authorization' in seenHeaders, false);

      await assert.rejects(
        () =>
          reviewDiffWithOpenAI(files, {
            baseUrl: 'https://api.openai.com/v1',
            apiKey: '',
          }),
        /Missing OpenAI API key/,
      );
    } finally {
      if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
    }
  });
});

describe('resolveProviderConfig and reviewDiff', () => {
  it('resolves explicit, baseUrl, key-only, and default providers accurately', () => {
    assert.equal(normalizeProviderName('openai-compatible'), 'openai');
    assert.equal(normalizeProviderName('GEMINI'), 'gemini');
    assert.throws(() => normalizeProviderName('unknown-llm'), /Unknown provider/);

    const def = resolveProviderConfig({ env: {} });
    assert.equal(def.provider, 'gemini');
    assert.equal(def.model, DEFAULT_MODEL);

    const byKey = resolveProviderConfig({ env: { OPENAI_API_KEY: 'sk-only' } });
    assert.equal(byKey.provider, 'openai');
    assert.equal(byKey.model, DEFAULT_OPENAI_MODEL);
    assert.equal(byKey.baseUrl, DEFAULT_OPENAI_BASE_URL);

    const byBaseUrl = resolveProviderConfig({
      env: { DIFFHOUND_BASE_URL: 'http://localhost:11434/v1/' },
    });
    assert.equal(byBaseUrl.provider, 'openai');
    assert.equal(byBaseUrl.baseUrl, 'http://localhost:11434/v1');

    const explicitGemini = resolveProviderConfig({
      provider: 'gemini',
      env: { OPENAI_API_KEY: 'sk-1', GEMINI_API_KEY: 'gm-1' },
      defaultGeminiModel: 'gemini-4-hydrogen',
      defaultGeminiThinkingLevel: 'low',
    });
    assert.equal(explicitGemini.provider, 'gemini');
    assert.equal(explicitGemini.model, 'gemini-4-hydrogen');
    assert.equal(explicitGemini.thinkingLevel, 'low');
    assert.equal(explicitGemini.apiKey, 'gm-1');

    assert.equal(normalizeThinkingLevel('LOW'), 'low');
    assert.equal(normalizeThinkingLevel(undefined), undefined);
    assert.throws(() => normalizeThinkingLevel('turbo'), /Unknown thinking level/);
  });

  it('dispatches reviewDiff to the selected provider', async () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    const geminiOut = await reviewDiff(files, {
      provider: 'gemini',
      createInteraction: async () => ({ output_text: '{"findings":[]}' }),
    });
    assert.equal(geminiOut.provider, 'gemini');

    const openaiOut = await reviewDiff(files, {
      provider: 'openai',
      baseUrl: 'http://localhost:11434/v1',
      fetchFn: async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: '{"findings":[]}' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    assert.equal(openaiOut.provider, 'openai');
  });

  it('sends linked issues schema and parses issueChecks on OpenAI-compatible provider', async () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    let capturedBody: Record<string, unknown> | null = null;
    const output = await reviewDiffWithOpenAI(files, {
      apiKey: 'sk-test-123',
      linkedIssues: [
        { number: 7, state: 'open', title: 'Exact match', body: 'Reject substrings.' },
      ],
      fetchFn: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    findings: [],
                    issueChecks: [
                      {
                        issueNumber: 7,
                        status: 'missing',
                        summary: 'Substring check remains.',
                        missingRequirements: ['Reject partial token matches'],
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    assert.ok(capturedBody);
    const rf = (capturedBody as { response_format: { json_schema: { schema: { required: string[] } } } })
      .response_format;
    assert.deepEqual(rf.json_schema.schema.required, ['findings', 'issueChecks']);
    assert.equal(output.issueChecks?.length, 1);
    assert.equal(output.issueChecks![0]!.status, 'missing');
  });
});
