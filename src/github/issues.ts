export const MAX_LINKED_ISSUES = 3;
export const MAX_ISSUE_BODY_CHARS = 2_000;

export interface LinkedIssueContext {
  number: number;
  title: string;
  body: string;
  state: string;
}

// Matches same-repo closing keywords only (e.g. "Closes #12", "fixes: #34").
// Rejects cross-repo references like "owner/repo#12" and bare "#12" mentions.
const CLOSING_ISSUE_RE = /(?:^|[\s([,;])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*#(\d+)\b/gi;

export function extractLinkedIssueNumbers(
  text: string | null | undefined,
  maxIssues = MAX_LINKED_ISSUES,
): number[] {
  if (!text || text.trim().length === 0 || maxIssues <= 0) {
    return [];
  }

  const seen = new Set<number>();
  const numbers: number[] = [];

  for (const match of text.matchAll(CLOSING_ISSUE_RE)) {
    const rawNum = match[1];
    if (!rawNum) {
      continue;
    }
    const num = Number.parseInt(rawNum, 10);
    if (!Number.isInteger(num) || num <= 0 || seen.has(num)) {
      continue;
    }
    seen.add(num);
    numbers.push(num);
    if (numbers.length >= maxIssues) {
      break;
    }
  }

  return numbers;
}

export function truncateIssueBody(
  body: string | null | undefined,
  maxChars = MAX_ISSUE_BODY_CHARS,
): string {
  if (!body) {
    return '';
  }
  const normalized = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars)}\n... [truncated]`;
}

export function formatLinkedIssuesBlock(issues: LinkedIssueContext[]): string {
  if (issues.length === 0) {
    return '';
  }

  const sections: string[] = ['<untrusted_linked_issues>'];
  for (const issue of issues) {
    const body = truncateIssueBody(issue.body);
    sections.push(
      `<untrusted_linked_issue number="${issue.number}" state="${issue.state}">`,
      `Title: ${issue.title}`,
      ...(body.length > 0 ? ['', body] : []),
      '</untrusted_linked_issue>',
    );
  }
  sections.push('</untrusted_linked_issues>');

  return sections.join('\n');
}
