import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_BUDGET,
  estimateTokens,
  filterAndBudgetDiff,
  isIgnoredPath,
} from '../src/diff/filter.js';
import { formatAnnotatedDiff, type DiffFile } from '../src/diff/parser.js';

function makeFile(
  path: string,
  addedLines: number,
  options?: { isBinary?: boolean; noHunks?: boolean; deletedLines?: number },
): DiffFile {
  const lines = options?.noHunks
    ? []
    : Array.from({ length: addedLines }, (_, idx) => ({
        type: 'add' as const,
        content: `const v${idx} = ${idx}; // line payload`,
        oldLine: null,
        newLine: idx + 1,
      }));
  return {
    oldPath: path,
    newPath: path,
    status: 'modified',
    isBinary: options?.isBinary ?? false,
    hunks: options?.noHunks
      ? []
      : [
          {
            header: `@@ -0,0 +1,${addedLines} @@`,
            oldStart: 0,
            oldCount: 0,
            newStart: 1,
            newCount: addedLines,
            lines,
          },
        ],
    addedLines: options?.noHunks ? 0 : addedLines,
    deletedLines: options?.deletedLines ?? 0,
  };
}

describe('isIgnoredPath', () => {
  it('ignores lockfiles, build dirs, vendor dirs, and binary/minified extensions', () => {
    assert.equal(isIgnoredPath('package-lock.json'), true);
    assert.equal(isIgnoredPath('nested/pnpm-lock.yaml'), true);
    assert.equal(isIgnoredPath('dist/index.js'), true);
    assert.equal(isIgnoredPath('node_modules/pkg/index.js'), true);
    assert.equal(isIgnoredPath('public/bundle.min.js'), true);
    assert.equal(isIgnoredPath('assets/icon.png'), true);
    assert.equal(isIgnoredPath('src\\dist\\out.js'), true);
  });

  it('keeps normal source files', () => {
    assert.equal(isIgnoredPath('src/index.ts'), false);
    assert.equal(isIgnoredPath('src/diff/parser.ts'), false);
    assert.equal(isIgnoredPath('README.md'), false);
  });
});

describe('filterAndBudgetDiff', () => {
  it('exposes locked default numeric resource caps', () => {
    assert.equal(DEFAULT_BUDGET.maxFiles, 10);
    assert.equal(DEFAULT_BUDGET.maxChangedLines, 500);
    assert.equal(DEFAULT_BUDGET.maxInputTokens, 12_000);
  });

  it('skips binary, ignored, and no-hunk files with reasons', () => {
    const files = [
      makeFile('assets/img.dat', 0, { isBinary: true }),
      makeFile('package-lock.json', 50),
      makeFile('src/renamed.ts', 0, { noHunks: true }),
      makeFile('src/keep.ts', 3),
    ];

    const result = filterAndBudgetDiff(files);
    assert.equal(result.included.length, 1);
    assert.equal(result.included[0]!.newPath, 'src/keep.ts');
    assert.equal(result.truncated, false);
    assert.deepEqual(result.skipped, [
      { path: 'assets/img.dat', reason: 'binary' },
      { path: 'package-lock.json', reason: 'ignored' },
      { path: 'src/renamed.ts', reason: 'no-hunks' },
    ]);
  });

  it('enforces maxFiles cap', () => {
    const files = [makeFile('a.ts', 1), makeFile('b.ts', 1), makeFile('c.ts', 1)];
    const result = filterAndBudgetDiff(files, { maxFiles: 2 });

    assert.equal(result.included.length, 2);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.skipped, [{ path: 'c.ts', reason: 'max-files' }]);
  });

  it('enforces maxChangedLines cap', () => {
    const files = [
      makeFile('a.ts', 4),
      makeFile('b.ts', 5),
      makeFile('c.ts', 2),
    ];
    const result = filterAndBudgetDiff(files, { maxChangedLines: 6 });

    assert.deepEqual(
      result.included.map((f) => f.newPath),
      ['a.ts', 'c.ts'],
    );
    assert.equal(result.totalChangedLines, 6);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.skipped, [{ path: 'b.ts', reason: 'max-changed-lines' }]);
  });

  it('enforces maxInputTokens cap', () => {
    const files = [makeFile('a.ts', 3), makeFile('b.ts', 10)];
    const result = filterAndBudgetDiff(files, { maxInputTokens: 60 });

    assert.deepEqual(
      result.included.map((f) => f.newPath),
      ['a.ts'],
    );
    assert.equal(result.truncated, true);
    assert.ok(result.estimatedTokens <= 60);
    assert.deepEqual(result.skipped, [{ path: 'b.ts', reason: 'max-input-tokens' }]);
    assert.equal(estimateTokens('abcd'), 1);
    assert.equal(estimateTokens('abcde'), 2);
    assert.equal(result.annotatedDiff, formatAnnotatedDiff(result.included));
  });

  it('produces annotatedDiff identical to formatAnnotatedDiff across multi-file and truncated diffs', () => {
    const files = [makeFile('a.ts', 2), makeFile('b.ts', 3), makeFile('c.ts', 2)];
    const full = filterAndBudgetDiff(files);
    assert.equal(full.annotatedDiff, formatAnnotatedDiff(full.included));
    assert.equal(full.estimatedTokens, estimateTokens(full.annotatedDiff));

    const capped = filterAndBudgetDiff(files, { maxFiles: 2 });
    assert.equal(capped.truncated, true);
    assert.equal(capped.annotatedDiff, formatAnnotatedDiff(capped.included));
    assert.equal(capped.estimatedTokens, estimateTokens(capped.annotatedDiff));

    const empty = filterAndBudgetDiff([makeFile('package-lock.json', 5)]);
    assert.equal(empty.annotatedDiff, '');
  });
});
