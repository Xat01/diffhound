import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatAnnotatedDiff,
  getValidNewLineSet,
  parseUnifiedDiff,
} from '../src/diff/parser.js';

describe('parseUnifiedDiff', () => {
  it('returns empty array for empty or whitespace input', () => {
    assert.deepEqual(parseUnifiedDiff(''), []);
    assert.deepEqual(parseUnifiedDiff('   \n\r\n  '), []);
  });

  it('parses modified file with multiple hunks and exact line numbers', () => {
    const raw = [
      'diff --git a/src/math.ts b/src/math.ts',
      'index 1111111..2222222 100644',
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,3 +1,4 @@ export function add',
      ' export function add(a: number, b: number) {',
      '-  return a - b;',
      '+  // fix operator',
      '+  return a + b;',
      ' }',
      '@@ -10,2 +11,2 @@',
      ' export function sub(a: number, b: number) {',
      '-  return a + b;',
      '+  return a - b;',
    ].join('\n');

    const files = parseUnifiedDiff(raw);
    assert.equal(files.length, 1);

    const file = files[0]!;
    assert.equal(file.oldPath, 'src/math.ts');
    assert.equal(file.newPath, 'src/math.ts');
    assert.equal(file.status, 'modified');
    assert.equal(file.isBinary, false);
    assert.equal(file.addedLines, 3);
    assert.equal(file.deletedLines, 2);
    assert.equal(file.hunks.length, 2);

    const firstLines = file.hunks[0]!.lines;
    assert.deepEqual(firstLines[0], {
      type: 'context',
      content: 'export function add(a: number, b: number) {',
      oldLine: 1,
      newLine: 1,
    });
    assert.deepEqual(firstLines[1], {
      type: 'delete',
      content: '  return a - b;',
      oldLine: 2,
      newLine: null,
    });
    assert.deepEqual(firstLines[2], {
      type: 'add',
      content: '  // fix operator',
      oldLine: null,
      newLine: 2,
    });
    assert.deepEqual(firstLines[3], {
      type: 'add',
      content: '  return a + b;',
      oldLine: null,
      newLine: 3,
    });
    assert.deepEqual(firstLines[4], {
      type: 'context',
      content: '}',
      oldLine: 3,
      newLine: 4,
    });

    const validNewLines = getValidNewLineSet(file);
    assert.deepEqual([...validNewLines].sort((a, b) => a - b), [1, 2, 3, 4, 11, 12]);
  });

  it('detects added and deleted files', () => {
    const raw = [
      'diff --git a/src/new.ts b/src/new.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/new.ts',
      '@@ -0,0 +1,2 @@',
      '+export const x = 1;',
      '+export const y = 2;',
      'diff --git a/src/old.ts b/src/old.ts',
      'deleted file mode 100644',
      '--- a/src/old.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-export const a = 1;',
      '-export const b = 2;',
    ].join('\n');

    const files = parseUnifiedDiff(raw);
    assert.equal(files.length, 2);

    assert.equal(files[0]!.status, 'added');
    assert.equal(files[0]!.newPath, 'src/new.ts');
    assert.equal(files[0]!.addedLines, 2);
    assert.equal(files[0]!.deletedLines, 0);

    assert.equal(files[1]!.status, 'deleted');
    assert.equal(files[1]!.oldPath, 'src/old.ts');
    assert.equal(files[1]!.addedLines, 0);
    assert.equal(files[1]!.deletedLines, 2);
  });

  it('handles pure renames and renames with edits', () => {
    const raw = [
      'diff --git a/old-pure.ts b/new-pure.ts',
      'similarity index 100%',
      'rename from old-pure.ts',
      'rename to new-pure.ts',
      'diff --git a/old-edit.ts b/new-edit.ts',
      'similarity index 80%',
      'rename from old-edit.ts',
      'rename to new-edit.ts',
      '--- a/old-edit.ts',
      '+++ b/new-edit.ts',
      '@@ -1 +1 @@',
      '-const oldName = 1;',
      '+const newName = 1;',
    ].join('\n');

    const files = parseUnifiedDiff(raw);
    assert.equal(files.length, 2);

    assert.equal(files[0]!.status, 'renamed');
    assert.equal(files[0]!.oldPath, 'old-pure.ts');
    assert.equal(files[0]!.newPath, 'new-pure.ts');
    assert.equal(files[0]!.hunks.length, 0);

    assert.equal(files[1]!.status, 'renamed');
    assert.equal(files[1]!.oldPath, 'old-edit.ts');
    assert.equal(files[1]!.newPath, 'new-edit.ts');
    assert.equal(files[1]!.hunks.length, 1);
    assert.equal(files[1]!.hunks[0]!.oldCount, 1);
    assert.equal(files[1]!.hunks[0]!.newCount, 1);
  });

  it('normalizes CRLF line endings cleanly', () => {
    const raw = [
      'diff --git a/src/crlf.ts b/src/crlf.ts',
      '--- a/src/crlf.ts',
      '+++ b/src/crlf.ts',
      '@@ -1 +1 @@',
      '-const a = 1;',
      '+const a = 2;',
    ].join('\r\n');

    const files = parseUnifiedDiff(raw);
    assert.equal(files.length, 1);
    assert.equal(files[0]!.hunks[0]!.lines[0]!.content, 'const a = 1;');
    assert.equal(files[0]!.hunks[0]!.lines[1]!.content, 'const a = 2;');
  });

  it('detects binary files', () => {
    const raw = [
      'diff --git a/assets/logo.png b/assets/logo.png',
      'new file mode 100644',
      'Binary files /dev/null and b/assets/logo.png differ',
    ].join('\n');

    const files = parseUnifiedDiff(raw);
    assert.equal(files.length, 1);
    assert.equal(files[0]!.isBinary, true);
    assert.equal(files[0]!.newPath, 'assets/logo.png');
  });

  it('ignores no-newline markers without shifting line numbers', () => {
    const raw = [
      'diff --git a/src/end.ts b/src/end.ts',
      '--- a/src/end.ts',
      '+++ b/src/end.ts',
      '@@ -1,2 +1,2 @@',
      ' line1',
      '-line2',
      '\\ No newline at end of file',
      '+line2-updated',
      '\\ No newline at end of file',
    ].join('\n');

    const files = parseUnifiedDiff(raw);
    const lines = files[0]!.hunks[0]!.lines;
    assert.equal(lines.length, 3);
    assert.equal(lines[1]!.oldLine, 2);
    assert.equal(lines[2]!.newLine, 2);
  });

  it('formats annotated diff with [L<n>] and [DEL:<n>] prefixes', () => {
    const raw = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -5,2 +5,2 @@',
      ' const ok = true;',
      '-return 0;',
      '+return 1;',
    ].join('\n');

    const annotated = formatAnnotatedDiff(parseUnifiedDiff(raw));
    assert.match(annotated, /=== FILE: src\/app\.ts \(modified\) ===/);
    assert.match(annotated, /\[L5\]  const ok = true;/);
    assert.match(annotated, /\[DEL:6\] -return 0;/);
    assert.match(annotated, /\[L6\] \+return 1;/);
  });
});
