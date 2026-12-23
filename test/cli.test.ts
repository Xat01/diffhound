import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatReviewPlain, runCli } from '../src/cli.js';

const SAMPLE_DIFF = [
  'diff --git a/src/example.ts b/src/example.ts',
  '--- a/src/example.ts',
  '+++ b/src/example.ts',
  '@@ -1,2 +1,2 @@',
  ' export function greet(name: string) {',
  '-  return "hi " + name;',
  '+  return name.toUpperCase();',
].join('\n');

describe('formatReviewPlain', () => {
  it('formats empty findings list plainly', () => {
    assert.equal(formatReviewPlain([]), 'No findings.');
  });

  it('formats findings with and without suggestions without ANSI codes', () => {
    const text = formatReviewPlain([
      {
        file: 'src/example.ts',
        startLine: 2,
        endLine: 4,
        severity: 'high',
        confidence: 0.875,
        comment: 'Possible null dereference.',
        suggestion: 'if (!name) return "";\nreturn name.toUpperCase();',
      },
      {
        file: 'src/other.ts',
        startLine: 10,
        endLine: 10,
        severity: 'medium',
        confidence: 0.72,
        comment: 'Unchecked index.',
        suggestion: null,
      },
    ]);

    assert.equal(/\x1b\[/.test(text), false);
    assert.match(text, /^src\/example\.ts:2-4 \[high\] \(confidence: 0\.88\)/m);
    assert.match(text, /Suggestion:\n    if \(!name\) return "";/);
    assert.match(text, /^src\/other\.ts:10 \[medium\] \(confidence: 0\.72\)/m);
  });
});

describe('runCli', () => {
  it('prints help text on --help', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['--help'], {
      io: {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
      },
    });

    assert.equal(code, 0);
    assert.equal(err.length, 0);
    assert.match(out.join('\n'), /diffhound review \[options\]/);
  });

  it('supports --dry-run with zero LLM calls and prints budget stats', async () => {
    const out: string[] = [];
    const err: string[] = [];
    let llmCalls = 0;

    const code = await runCli(['review', '--staged', '--dry-run'], {
      getDiff: () => SAMPLE_DIFF,
      createInteraction: async () => {
        llmCalls += 1;
        return { output_text: '{"findings":[]}' };
      },
      io: {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
      },
    });

    assert.equal(code, 0);
    assert.equal(llmCalls, 0);
    assert.equal(err.length, 0);
    assert.match(
      out.join('\n'),
      /DiffHound: 1 file\(s\) included, 0 skipped, 2 changed line\(s\)/,
    );
  });

  it('runs mocked review end-to-end and outputs plain findings', async () => {
    const out: string[] = [];
    const err: string[] = [];

    const code = await runCli(['review', '--base', 'main'], {
      getDiff: (opts) => {
        assert.equal(opts.mode, 'range');
        assert.equal(opts.base, 'main');
        return SAMPLE_DIFF;
      },
      createInteraction: async () => ({
        output_text: JSON.stringify({
          findings: [
            {
              file: 'src/example.ts',
              startLine: 2,
              endLine: 2,
              severity: 'high',
              confidence: 0.91,
              comment: 'Drops greeting prefix unexpectedly.',
              suggestion: '  return "hi " + name.toUpperCase();',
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
    const printed = out.join('\n');
    assert.match(printed, /src\/example\.ts:2 \[high\] \(confidence: 0\.91\)/);
    assert.match(printed, /Drops greeting prefix unexpectedly\./);
  });

  it('supports --provider openai with loopback --base-url and --model', async () => {
    const out: string[] = [];
    const err: string[] = [];
    let seenUrl = '';
    let seenModel = '';

    const code = await runCli(
      ['review', '--staged', '--provider', 'openai', '--base-url', 'http://localhost:11434/v1', '--model', 'qwen2.5-coder'],
      {
        getDiff: () => SAMPLE_DIFF,
        fetchFn: async (url, init) => {
          seenUrl = url;
          seenModel = (JSON.parse(String(init?.body)) as { model: string }).model;
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      findings: [
                        {
                          file: 'src/example.ts',
                          startLine: 2,
                          endLine: 2,
                          severity: 'high',
                          confidence: 0.9,
                          comment: 'Drops greeting prefix.',
                          suggestion: '  return "hi " + name.toUpperCase();',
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
        io: {
          stdout: (t) => out.push(t),
          stderr: (t) => err.push(t),
        },
      },
    );

    assert.equal(code, 0);
    assert.equal(err.length, 0);
    assert.equal(seenUrl, 'http://localhost:11434/v1/chat/completions');
    assert.equal(seenModel, 'qwen2.5-coder');
    const printed = out.join('\n');
    assert.match(printed, /Provider: openai/);
    assert.match(printed, /Model: qwen2\.5-coder/);
    assert.match(printed, /Drops greeting prefix\./);
  });
});
