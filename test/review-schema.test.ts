import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseUnifiedDiff } from '../src/diff/parser.js';
import {
  DEFAULT_MODEL,
  reviewDiffWithGemini,
  type InteractionRequest,
} from '../src/review/gemini.js';
import {
  REVIEW_WITH_ISSUES_JSON_SCHEMA,
  ReviewResponseSchema,
  filterValidFindings,
  filterValidIssueChecks,
  type Finding,
} from '../src/review/schema.js';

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

describe('ReviewResponseSchema', () => {
  it('accepts valid findings payload', () => {
    const parsed = ReviewResponseSchema.parse({
      findings: [
        {
          file: 'src/auth.ts',
          startLine: 2,
          endLine: 2,
          severity: 'critical',
          confidence: 0.95,
          comment: 'Substring check allows authentication bypass.',
          suggestion: '  return a === b;',
        },
      ],
    });
    assert.equal(parsed.findings.length, 1);
  });

  it('rejects invalid severity, confidence out of bounds, and non-positive lines', () => {
    assert.throws(() =>
      ReviewResponseSchema.parse({
        findings: [
          {
            file: 'src/auth.ts',
            startLine: 1,
            endLine: 1,
            severity: 'blocker',
            confidence: 0.8,
            comment: 'bad severity',
          },
        ],
      }),
    );

    assert.throws(() =>
      ReviewResponseSchema.parse({
        findings: [
          {
            file: 'src/auth.ts',
            startLine: 1,
            endLine: 1,
            severity: 'high',
            confidence: 1.5,
            comment: 'bad confidence',
          },
        ],
      }),
    );

    assert.throws(() =>
      ReviewResponseSchema.parse({
        findings: [
          {
            file: 'src/auth.ts',
            startLine: 0,
            endLine: 1,
            severity: 'low',
            confidence: 0.9,
            comment: 'bad line',
          },
        ],
      }),
    );
  });
});

describe('filterValidFindings', () => {
  it('drops unknown files, filters confidence, normalizes reversed ranges, sorts, and caps', () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    const findings: Finding[] = [
      {
        file: 'src/unknown.ts',
        startLine: 1,
        endLine: 1,
        severity: 'critical',
        confidence: 1,
        comment: 'Unknown file should be dropped',
      },
      {
        file: 'src/auth.ts',
        startLine: 2,
        endLine: 2,
        severity: 'high',
        confidence: 0.5,
        comment: 'Too low confidence',
      },
      {
        file: 'src/auth.ts',
        startLine: 12,
        endLine: 10,
        severity: 'medium',
        confidence: 0.8,
        comment: 'Swapped line range',
      },
      {
        file: 'src/auth.ts',
        startLine: 2,
        endLine: 2,
        severity: 'critical',
        confidence: 0.9,
        comment: 'Top issue',
      },
      {
        file: 'src/auth.ts',
        startLine: 6,
        endLine: 6,
        severity: 'high',
        confidence: 0.85,
        comment: 'Second issue',
      },
    ];

    const filtered = filterValidFindings(findings, files, {
      minConfidence: 0.7,
      maxFindings: 2,
    });

    assert.equal(filtered.length, 2);
    assert.equal(filtered[0]!.comment, 'Top issue');
    assert.equal(filtered[1]!.comment, 'Second issue');

    const withAll = filterValidFindings(findings, files, {
      minConfidence: 0.7,
      maxFindings: 10,
    });
    assert.equal(withAll.length, 3);
    assert.equal(withAll[2]!.startLine, 10);
    assert.equal(withAll[2]!.endLine, 12);
  });

  it('deduplicates overlapping and conflicting same-bug findings while preserving distinct bugs', () => {
    const cacheDiff = [
      'diff --git a/memora/retrieval/query_cache.py b/memora/retrieval/query_cache.py',
      '--- /dev/null',
      '+++ b/memora/retrieval/query_cache.py',
      '@@ -0,0 +1,5 @@',
      '+if time.time() > entry.expires_at:',
      '+    pass',
      '+expires_at = time.monotonic() + ttl',
      '+with self._lock:',
      '+    self.get(key)',
    ].join('\n');
    const files = parseUnifiedDiff(cacheDiff);
    const findings: Finding[] = [
      {
        file: 'memora/retrieval/query_cache.py',
        startLine: 1,
        endLine: 1,
        severity: 'high',
        confidence: 1.0,
        comment:
          'Mixing time.time() for expiration checks with time.monotonic() in put() causes incorrect TTL comparisons.',
        suggestion: 'if time.monotonic() > entry.expires_at:',
      },
      {
        file: 'memora/retrieval/query_cache.py',
        startLine: 3,
        endLine: 3,
        severity: 'high',
        confidence: 1.0,
        comment:
          'Expiration check uses time.time(), but expires_at is calculated using time.monotonic(). Causes incorrect TTLs.',
        suggestion: 'expires_at = time.time() + ttl',
      },
      {
        file: 'memora/retrieval/query_cache.py',
        startLine: 4,
        endLine: 5,
        severity: 'critical',
        confidence: 1.0,
        comment:
          'Deadlock risk: get_or_compute acquires self._lock and then calls self.get(key) which re-acquires self._lock.',
        suggestion: null,
      },
    ];

    const filtered = filterValidFindings(findings, files);
    assert.equal(filtered.length, 2);
    assert.match(filtered[0]!.comment, /Deadlock risk/);
    assert.match(filtered[1]!.comment, /time\.monotonic/);
  });
});

describe('reviewDiffWithGemini', () => {
  it('sends single-pass stateless interactions.create request with untrusted_diff framing', async () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    let captured: InteractionRequest | null = null;

    const output = await reviewDiffWithGemini(files, {
      createInteraction: async (req) => {
        captured = req;
        return {
          output_text: JSON.stringify({
            findings: [
              {
                file: 'src/auth.ts',
                startLine: 2,
                endLine: 2,
                severity: 'critical',
                confidence: 0.92,
                comment: 'Token prefix/substring bypass risk.',
                suggestion: '  return a === b;',
              },
            ],
          }),
        };
      },
    });

    assert.ok(captured);
    const req = captured as InteractionRequest;
    assert.equal(req.model, DEFAULT_MODEL);
    assert.equal(req.store, false);
    assert.equal(req.response_format.mime_type, 'application/json');
    assert.match(req.input, /<untrusted_diff>[\s\S]*src\/auth\.ts[\s\S]*<\/untrusted_diff>/);
    assert.equal(output.findings.length, 1);
    assert.equal(output.rawFindingCount, 1);
  });

  it('forwards thinkingLevel in generation_config when specified', async () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    let captured: InteractionRequest | null = null;

    await reviewDiffWithGemini(files, {
      thinkingLevel: 'low',
      createInteraction: async (req) => {
        captured = req;
        return { output_text: '{"findings":[]}' };
      },
    });

    assert.ok(captured);
    const req = captured as InteractionRequest;
    assert.equal(req.generation_config.thinking_level, 'low');
  });

  it('filters issue checks and sends linked issue schema/framing via Gemini', async () => {
    const linkedIssues = [
      { number: 42, state: 'open', title: 'Exact token match', body: 'Use exact match.' },
      { number: 12, state: 'open', title: 'Return boolean', body: 'Return true or false.' },
    ];

    const filteredChecks = filterValidIssueChecks(
      [
        { issueNumber: 999, status: 'missing', summary: 'Unknown', missingRequirements: ['x'] },
        {
          issueNumber: 12,
          status: 'satisfied',
          summary: ' Returns boolean cleanly. ',
          missingRequirements: ['should be cleared'],
        },
        {
          issueNumber: 42,
          status: 'partial',
          summary: 'Uses includes instead of exact equality.',
          missingRequirements: ['  Exact match check  ', '', 'Add unit test'],
        },
        { issueNumber: 42, status: 'missing', summary: 'Duplicate dropped', missingRequirements: [] },
      ],
      linkedIssues,
    );
    assert.deepEqual(filteredChecks, [
      {
        issueNumber: 42,
        status: 'partial',
        summary: 'Uses includes instead of exact equality.',
        missingRequirements: ['Exact match check', 'Add unit test'],
      },
      {
        issueNumber: 12,
        status: 'satisfied',
        summary: 'Returns boolean cleanly.',
        missingRequirements: [],
      },
    ]);

    const files = parseUnifiedDiff(SAMPLE_DIFF);
    let captured: InteractionRequest | null = null;
    const output = await reviewDiffWithGemini(files, {
      linkedIssues,
      createInteraction: async (req) => {
        captured = req;
        return {
          output_text: JSON.stringify({
            findings: [],
            issueChecks: [
              {
                issueNumber: 42,
                status: 'missing',
                summary: 'Still uses substring check.',
                missingRequirements: ['Use constant-time equality'],
              },
            ],
          }),
        };
      },
    });

    assert.ok(captured);
    const req = captured as InteractionRequest;
    assert.equal(req.response_format.schema, REVIEW_WITH_ISSUES_JSON_SCHEMA as unknown as Record<string, unknown>);
    assert.match(req.system_instruction, /<untrusted_linked_issues>/);
    assert.match(req.input, /<untrusted_linked_issue number="42" state="open">/);
    assert.equal(output.issueChecks?.length, 1);
    assert.equal(output.issueChecks![0]!.issueNumber, 42);
  });

  it('throws clear error when no Gemini API key is configured', async () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGoogle = process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;

    try {
      await assert.rejects(
        () => reviewDiffWithGemini(files, { apiKey: '' }),
        /Missing Gemini API key/,
      );
    } finally {
      if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
      if (prevGoogle !== undefined) process.env.GOOGLE_API_KEY = prevGoogle;
    }
  });
});
