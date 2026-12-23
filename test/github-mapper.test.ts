import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { filterAndBudgetDiff } from '../src/diff/filter.js';
import { parseUnifiedDiff } from '../src/diff/parser.js';
import {
  formatInlineCommentBody,
  isContiguousInSingleHunk,
  mapFindingsToGitHubReview,
  validateSuggestionForRange,
} from '../src/github/mapper.js';
import {
  SUMMARY_MARKER,
  extractLastReviewedSha,
  findSummaryComment,
  renderSummaryComment,
} from '../src/github/summary.js';
import type { Finding } from '../src/review/schema.js';

const MULTI_HUNK_DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@',
  ' export function a() {',
  '-  return 1;',
  '+  const x = 1;',
  '+  return x;',
  ' }',
  '@@ -20,2 +21,2 @@',
  ' export function b() {',
  '-  return 2;',
  '+  return 3;',
  'diff --git a/src/removed.ts b/src/removed.ts',
  'deleted file mode 100644',
  '--- a/src/removed.ts',
  '+++ /dev/null',
  '@@ -1,1 +0,0 @@',
  '-export const gone = true;',
].join('\n');

describe('isContiguousInSingleHunk', () => {
  it('accepts contiguous lines inside the same hunk and rejects cross-hunk spans', () => {
    const [appFile] = parseUnifiedDiff(MULTI_HUNK_DIFF);
    assert.ok(appFile);
    assert.equal(isContiguousInSingleHunk(appFile, 2, 3), true);
    assert.equal(isContiguousInSingleHunk(appFile, 21, 22), true);
    assert.equal(isContiguousInSingleHunk(appFile, 3, 21), false);
    assert.equal(isContiguousInSingleHunk(appFile, 10, 10), false);
  });
});

describe('formatInlineCommentBody', () => {
  it('renders suggestion block when safe and omits when blank or containing triple backticks', () => {
    const withSuggestion = formatInlineCommentBody({
      file: 'src/app.ts',
      startLine: 2,
      endLine: 2,
      severity: 'high',
      confidence: 0.9,
      comment: 'Bug found.',
      suggestion: '  const x = 2;',
    });
    assert.match(withSuggestion, /\*\*\[HIGH\]\*\* \(confidence: 0\.90\)/);
    assert.match(withSuggestion, /```suggestion\n {2}const x = 2;\n```/);

    const blankSuggestion = formatInlineCommentBody({
      file: 'src/app.ts',
      startLine: 2,
      endLine: 2,
      severity: 'medium',
      confidence: 0.8,
      comment: 'Check edge case.',
      suggestion: '   ',
    });
    assert.equal(blankSuggestion.includes('```suggestion'), false);

    const fenceSuggestion = formatInlineCommentBody({
      file: 'src/app.ts',
      startLine: 2,
      endLine: 2,
      severity: 'low',
      confidence: 0.75,
      comment: 'Unsafe fence.',
      suggestion: '```js\nconsole.log(1)\n```',
    });
    assert.equal(fenceSuggestion.includes('```'), false);
  });
});

describe('mapFindingsToGitHubReview', () => {
  it('maps single-line, multi-line same-hunk, cross-hunk, out-of-hunk, and deleted findings safely', () => {
    const files = parseUnifiedDiff(MULTI_HUNK_DIFF);
    const findings: Finding[] = [
      {
        file: 'src/app.ts',
        startLine: 2,
        endLine: 2,
        severity: 'high',
        confidence: 0.95,
        comment: 'Single line inline',
        suggestion: '  const x = 0;',
      },
      {
        file: 'src/app.ts',
        startLine: 2,
        endLine: 3,
        severity: 'medium',
        confidence: 0.88,
        comment: 'Multi-line same hunk',
      },
      {
        file: 'src/app.ts',
        startLine: 3,
        endLine: 21,
        severity: 'high',
        confidence: 0.9,
        comment: 'Spans gap between hunks',
      },
      {
        file: 'src/app.ts',
        startLine: 100,
        endLine: 100,
        severity: 'low',
        confidence: 0.8,
        comment: 'Outside hunk',
      },
      {
        file: 'src/removed.ts',
        startLine: 1,
        endLine: 1,
        severity: 'critical',
        confidence: 0.99,
        comment: 'Deleted file finding',
      },
    ];

    const mapped = mapFindingsToGitHubReview(findings, files);
    assert.equal(mapped.inlineComments.length, 2);
    assert.equal(mapped.fallbackFindings.length, 3);

    const single = mapped.inlineComments[0]!;
    assert.equal(single.path, 'src/app.ts');
    assert.equal(single.line, 2);
    assert.equal(single.side, 'RIGHT');
    assert.equal('start_line' in single, false);
    assert.equal('start_side' in single, false);

    const multi = mapped.inlineComments[1]!;
    assert.equal(multi.start_line, 2);
    assert.equal(multi.start_side, 'RIGHT');
    assert.equal(multi.line, 3);
    assert.equal(multi.side, 'RIGHT');

    assert.deepEqual(
      mapped.fallbackFindings.map((f) => f.comment),
      ['Spans gap between hunks', 'Outside hunk', 'Deleted file finding'],
    );
  });
});

describe('validateSuggestionForRange', () => {
  const FN_DIFF = [
    'diff --git a/src/auth.py b/src/auth.py',
    '--- a/src/auth.py',
    '+++ b/src/auth.py',
    '@@ -1,4 +1,4 @@',
    ' def verify_token(provided, expected):',
    '     if not provided:',
    '-        return False',
    '+        return provided == expected',
    '     return False',
  ].join('\n');

  it('validates clean replacements, downgrades scoped leaks to manual, and omits unsafe/no-op suggestions', () => {
    const [file] = parseUnifiedDiff(FN_DIFF);
    assert.ok(file);

    // Clean single-line replacement
    const clean = validateSuggestionForRange(
      '        return hmac.compare_digest(provided, expected)\n',
      file,
      3,
      3,
    );
    assert.deepEqual(clean, {
      status: 'valid',
      normalized: '        return hmac.compare_digest(provided, expected)',
    });

    // Enclosing declaration leak (full function body emitted for line 3)
    const enclosing = validateSuggestionForRange(
      'def verify_token(provided, expected):\n    return hmac.compare_digest(provided, expected)',
      file,
      3,
      3,
    );
    assert.equal(enclosing.status, 'manual');
    assert.equal(enclosing.reason, 'enclosing-decl');

    const manualBody = formatInlineCommentBody(
      {
        file: 'src/auth.py',
        startLine: 3,
        endLine: 3,
        severity: 'high',
        confidence: 0.9,
        comment: 'Use constant-time compare.',
        suggestion:
          'def verify_token(provided, expected):\n    return hmac.compare_digest(provided, expected)',
      },
      file,
    );
    assert.equal(manualBody.includes('```suggestion'), false);
    assert.match(manualBody, /Suggested fix \(manual/);

    // Boundary overlap (repeats prevLine '    if not provided:')
    const overlap = validateSuggestionForRange(
      '    if not provided:\n        return hmac.compare_digest(provided, expected)',
      file,
      3,
      3,
    );
    assert.equal(overlap.status, 'manual');
    assert.equal(overlap.reason, 'boundary-overlap');

    // Runaway line bloat
    const bloatedLines = Array.from({ length: 16 }, (_, i) => `        x${i} = ${i}`).join('\n');
    const bloated = validateSuggestionForRange(bloatedLines, file, 3, 3);
    assert.equal(bloated.status, 'manual');
    assert.equal(bloated.reason, 'line-bloat');

    // No-op identical replacement
    const noop = validateSuggestionForRange('        return provided == expected', file, 3, 3);
    assert.deepEqual(noop, { status: 'omit', reason: 'no-op' });

    // Diff marker leak
    const marker = validateSuggestionForRange('[L3] return False', file, 3, 3);
    assert.deepEqual(marker, { status: 'omit', reason: 'diff-marker' });
  });
});

describe('summary helpers', () => {
  it('renders deterministic summary with markers, stats, fallback findings, and no mermaid', () => {
    const files = parseUnifiedDiff(MULTI_HUNK_DIFF);
    const budgeted = filterAndBudgetDiff(files);
    const sha = '0123456789abcdef0123456789abcdef01234567';
    const fallback: Finding[] = [
      {
        file: 'src/app.ts',
        startLine: 100,
        endLine: 100,
        severity: 'high',
        confidence: 0.85,
        comment: 'Fallback note.',
        suggestion: 'return 0;',
      },
    ];

    const body = renderSummaryComment({
      headSha: sha,
      model: 'gemini-4-hydrogen',
      budgeted,
      findings: fallback,
      inlineCount: 0,
      fallbackFindings: fallback,
    });

    assert.equal(body.includes(SUMMARY_MARKER), true);
    assert.equal(extractLastReviewedSha(body), sha);
    assert.equal(/mermaid/i.test(body), false);
    assert.match(body, /Commit \| `0123456`/);
    assert.match(body, /Findings Not Mapped Inline/);
    assert.match(body, /`src\/app\.ts:100` \[HIGH\]/);

    const found = findSummaryComment([
      { id: 1, body: 'regular comment' },
      { id: 42, body },
    ]);
    assert.equal(found?.id, 42);
  });
});
