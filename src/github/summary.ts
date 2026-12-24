import type { BudgetedDiff } from '../diff/filter.js';
import type { ProviderName } from '../review/gemini.js';
import type { Finding, IssueRequirementCheck, Severity } from '../review/schema.js';
import type { IssueComment } from './api.js';

export const SUMMARY_MARKER = '<!-- diffhound:summary -->';
const SHA_MARKER_RE = /<!-- diffhound:sha:([0-9a-f]{7,64}) -->/i;

export function extractLastReviewedSha(body: string): string | null {
  const match = body.match(SHA_MARKER_RE);
  return match?.[1] ?? null;
}

export function findSummaryComment(comments: IssueComment[]): IssueComment | undefined {
  return comments.find((comment) => comment.body.includes(SUMMARY_MARKER));
}

export interface SummaryInput {
  headSha: string;
  provider?: ProviderName;
  model: string;
  budgeted: BudgetedDiff;
  findings: Finding[];
  inlineCount: number;
  fallbackFindings: Finding[];
  issueChecks?: IssueRequirementCheck[];
}

function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const finding of findings) {
    counts[finding.severity] += 1;
  }
  return counts;
}

export function renderSummaryComment(input: SummaryInput): string {
  const counts = countBySeverity(input.findings);
  const shortSha = input.headSha.slice(0, 7);

  const lines: string[] = [
    SUMMARY_MARKER,
    `<!-- diffhound:sha:${input.headSha} -->`,
    '## DiffHound Review Summary',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Commit | \`${shortSha}\` |`,
    ...(input.provider ? [`| Provider | \`${input.provider}\` |`] : []),
    `| Model | \`${input.model}\` |`,
    `| Files Included / Skipped | ${input.budgeted.included.length} / ${input.budgeted.skipped.length} |`,
    `| Changed Lines | ${input.budgeted.totalChangedLines} |`,
    `| Est. Input Tokens | ~${input.budgeted.estimatedTokens}${input.budgeted.truncated ? ' (truncated)' : ''} |`,
    `| Findings (Inline / Summary) | ${input.findings.length} (${input.inlineCount} / ${input.fallbackFindings.length}) |`,
    `| Severity Breakdown | critical: ${counts.critical}, high: ${counts.high}, medium: ${counts.medium}, low: ${counts.low} |`,
  ];

  if (input.budgeted.skipped.length > 0) {
    lines.push('', '### Skipped Files', '');
    for (const item of input.budgeted.skipped) {
      lines.push(`- \`${item.path}\` (${item.reason})`);
    }
  }

  if (input.fallbackFindings.length > 0) {
    lines.push('', '### Findings Not Mapped Inline', '');
    for (const finding of input.fallbackFindings) {
      const range =
        finding.startLine === finding.endLine
          ? `${finding.startLine}`
          : `${finding.startLine}-${finding.endLine}`;
      lines.push(
        `- **\`${finding.file}:${range}\` [${finding.severity.toUpperCase()}]** (confidence: ${finding.confidence.toFixed(2)}): ${finding.comment}`,
      );
      const suggestion = finding.suggestion?.replace(/\r\n/g, '\n');
      if (suggestion && suggestion.trim().length > 0 && !suggestion.includes('```')) {
        lines.push('  ```');
        for (const sLine of suggestion.split('\n')) {
          lines.push(`  ${sLine}`);
        }
        lines.push('  ```');
      }
    }
  }

  if (input.issueChecks && input.issueChecks.length > 0) {
    lines.push('', '### Linked Issue Checks', '');
    for (const check of input.issueChecks) {
      lines.push(
        `- **#${check.issueNumber} — ${check.status.toUpperCase()}**: ${check.summary}`,
      );
      for (const req of check.missingRequirements) {
        lines.push(`  - Missing: ${req}`);
      }
    }
  }

  if (input.findings.length === 0) {
    lines.push('', 'No concrete defects found in the reviewed files.');
  }

  return lines.join('\n');
}
