import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_ISSUE_BODY_CHARS,
  MAX_LINKED_ISSUES,
  extractLinkedIssueNumbers,
  formatLinkedIssuesBlock,
  truncateIssueBody,
} from '../src/github/issues.js';

describe('extractLinkedIssueNumbers', () => {
  it('extracts deduplicated same-repo closing issue references and respects cap', () => {
    const body = [
      'Closes #12, fixes: #34 and resolves #12.',
      'Close #56',
      'Fixed #78',
    ].join('\n');

    assert.equal(MAX_LINKED_ISSUES, 3);
    assert.deepEqual(extractLinkedIssueNumbers(body), [12, 34, 56]);
    assert.deepEqual(extractLinkedIssueNumbers(body, 5), [12, 34, 56, 78]);
  });

  it('ignores cross-repo references, bare issue mentions, and empty input', () => {
    assert.deepEqual(extractLinkedIssueNumbers('Closes other-org/other-repo#99'), []);
    assert.deepEqual(extractLinkedIssueNumbers('Related to #42 and see #17'), []);
    assert.deepEqual(extractLinkedIssueNumbers(null), []);
    assert.deepEqual(extractLinkedIssueNumbers('   '), []);
    assert.deepEqual(extractLinkedIssueNumbers('Fixes #0'), []);
  });
});

describe('truncateIssueBody and formatLinkedIssuesBlock', () => {
  it('normalizes line endings and truncates long issue bodies', () => {
    assert.equal(MAX_ISSUE_BODY_CHARS, 2_000);
    assert.equal(truncateIssueBody('  line 1\r\nline 2  '), 'line 1\nline 2');

    const long = 'a'.repeat(50);
    assert.equal(truncateIssueBody(long, 10), `${'a'.repeat(10)}\n... [truncated]`);
  });

  it('wraps linked issues inside untrusted_linked_issues tags', () => {
    assert.equal(formatLinkedIssuesBlock([]), '');
    const formatted = formatLinkedIssuesBlock([
      {
        number: 12,
        state: 'open',
        title: 'Add rate limit',
        body: 'Reject requests above 100/min.',
      },
    ]);
    assert.match(formatted, /^<untrusted_linked_issues>\n/);
    assert.match(formatted, /<untrusted_linked_issue number="12" state="open">/);
    assert.match(formatted, /Title: Add rate limit/);
    assert.match(formatted, /Reject requests above 100\/min\./);
    assert.match(formatted, /<\/untrusted_linked_issues>$/);
  });
});
