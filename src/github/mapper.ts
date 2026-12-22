import type { DiffFile } from '../diff/parser.js';
import type { Finding } from '../review/schema.js';
import type { InlineReviewComment } from './api.js';

export interface MappedReview {
  inlineComments: InlineReviewComment[];
  fallbackFindings: Finding[];
}

export function isContiguousInSingleHunk(
  file: DiffFile,
  startLine: number,
  endLine: number,
): boolean {
  if (startLine <= 0 || endLine < startLine) {
    return false;
  }

  for (const hunk of file.hunks) {
    const newLines = new Set<number>();
    for (const line of hunk.lines) {
      if (line.newLine !== null) {
        newLines.add(line.newLine);
      }
    }

    let allPresent = true;
    for (let ln = startLine; ln <= endLine; ln += 1) {
      if (!newLines.has(ln)) {
        allPresent = false;
        break;
      }
    }

    if (allPresent) {
      return true;
    }
  }

  return false;
}

export function formatInlineCommentBody(finding: Finding): string {
  const header = `**[${finding.severity.toUpperCase()}]** (confidence: ${finding.confidence.toFixed(2)})`;
  const parts: string[] = [header, '', finding.comment];

  const suggestion = finding.suggestion?.replace(/\r\n/g, '\n');
  if (suggestion && suggestion.trim().length > 0 && !suggestion.includes('```')) {
    parts.push('', '```suggestion', suggestion, '```');
  }

  return parts.join('\n');
}

export function mapFindingsToGitHubReview(findings: Finding[], files: DiffFile[]): MappedReview {
  const filesByNewPath = new Map<string, DiffFile>();
  for (const file of files) {
    if (file.status !== 'deleted') {
      filesByNewPath.set(file.newPath, file);
    }
  }

  const inlineComments: InlineReviewComment[] = [];
  const fallbackFindings: Finding[] = [];

  for (const finding of findings) {
    const startLine = Math.min(finding.startLine, finding.endLine);
    const endLine = Math.max(finding.startLine, finding.endLine);
    const file = filesByNewPath.get(finding.file);

    if (!file || !isContiguousInSingleHunk(file, startLine, endLine)) {
      fallbackFindings.push({ ...finding, startLine, endLine });
      continue;
    }

    const comment: InlineReviewComment = {
      path: finding.file,
      line: endLine,
      side: 'RIGHT',
      body: formatInlineCommentBody({ ...finding, startLine, endLine }),
    };

    // GitHub rejects reviews with 422 when start_line === line.
    if (startLine < endLine) {
      comment.start_line = startLine;
      comment.start_side = 'RIGHT';
    }

    inlineComments.push(comment);
  }

  return { inlineComments, fallbackFindings };
}
