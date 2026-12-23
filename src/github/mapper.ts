import type { DiffFile } from '../diff/parser.js';
import type { Finding } from '../review/schema.js';
import type { InlineReviewComment } from './api.js';

export interface MappedReview {
  inlineComments: InlineReviewComment[];
  fallbackFindings: Finding[];
}

export type SuggestionValidationResult =
  | { status: 'valid'; normalized: string }
  | { status: 'omit'; reason: 'empty' | 'fence' | 'diff-marker' | 'no-op' }
  | {
      status: 'manual';
      normalized: string;
      reason: 'line-bloat' | 'enclosing-decl' | 'boundary-overlap';
    };

const DIFF_MARKER_RE = /^\s*\[(?:L\d+|DEL:\d+)\]/;
const ENCLOSING_DECL_RE =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+|def\s+|class\s+|func\s+|(?:pub\s+)?(?:async\s+)?fn\s+)/;

function normalizeSuggestion(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/\r\n/g, '\n').replace(/\n$/, '');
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
    if (hunk.newCount === 0 || startLine < hunk.newStart) {
      continue;
    }

    let expected = startLine;
    for (const line of hunk.lines) {
      if (line.newLine === expected) {
        expected += 1;
        if (expected > endLine) {
          return true;
        }
      }
    }
  }

  return false;
}

function getHunkLineMap(
  file: DiffFile,
  startLine: number,
  endLine: number,
): { rangeLines: string[]; prevLine: string | null; nextLine: string | null } | null {
  for (const hunk of file.hunks) {
    if (hunk.newCount === 0 || startLine < hunk.newStart) {
      continue;
    }

    const rangeLines: string[] = [];
    let prevLine: string | null = null;
    let nextLine: string | null = null;
    let expected = startLine;

    for (const line of hunk.lines) {
      if (line.newLine === null) {
        continue;
      }
      if (line.newLine === startLine - 1) {
        prevLine = line.content;
      } else if (line.newLine === expected && expected <= endLine) {
        rangeLines.push(line.content);
        expected += 1;
      } else if (line.newLine === endLine + 1) {
        nextLine = line.content;
        break;
      }
    }

    if (expected > endLine) {
      return { rangeLines, prevLine, nextLine };
    }
  }

  return null;
}

export function validateSuggestionForRange(
  suggestion: string | null | undefined,
  file: DiffFile,
  startLine: number,
  endLine: number,
): SuggestionValidationResult {
  const normalized = normalizeSuggestion(suggestion);
  if (normalized.trim().length === 0) {
    return { status: 'omit', reason: 'empty' };
  }
  if (normalized.includes('```')) {
    return { status: 'omit', reason: 'fence' };
  }

  const suggLines = normalized.split('\n');
  if (suggLines.some((line) => DIFF_MARKER_RE.test(line))) {
    return { status: 'omit', reason: 'diff-marker' };
  }

  const lineMap = getHunkLineMap(file, startLine, endLine);
  if (!lineMap) {
    return { status: 'valid', normalized };
  }

  if (normalized === lineMap.rangeLines.join('\n')) {
    return { status: 'omit', reason: 'no-op' };
  }

  const firstSugg = suggLines[0] ?? '';
  const firstOrig = lineMap.rangeLines[0] ?? '';
  if (
    suggLines.length > 1 &&
    ENCLOSING_DECL_RE.test(firstSugg) &&
    !ENCLOSING_DECL_RE.test(firstOrig)
  ) {
    return { status: 'manual', normalized, reason: 'enclosing-decl' };
  }

  const spanLen = endLine - startLine + 1;
  if (suggLines.length > Math.max(spanLen * 3 + 4, spanLen + 10)) {
    return { status: 'manual', normalized, reason: 'line-bloat' };
  }

  if (suggLines.length > 1) {
    const lastSugg = suggLines[suggLines.length - 1] ?? '';
    const overlapsPrev =
      lineMap.prevLine !== null &&
      lineMap.prevLine.trim().length >= 6 &&
      firstSugg === lineMap.prevLine;
    const overlapsNext =
      lineMap.nextLine !== null &&
      lineMap.nextLine.trim().length >= 6 &&
      lastSugg === lineMap.nextLine;
    if (overlapsPrev || overlapsNext) {
      return { status: 'manual', normalized, reason: 'boundary-overlap' };
    }
  }

  return { status: 'valid', normalized };
}

export function formatInlineCommentBody(finding: Finding, file?: DiffFile): string {
  const header = `**[${finding.severity.toUpperCase()}]** (confidence: ${finding.confidence.toFixed(2)})`;
  const parts: string[] = [header, '', finding.comment];

  if (file) {
    const startLine = Math.min(finding.startLine, finding.endLine);
    const endLine = Math.max(finding.startLine, finding.endLine);
    const validation = validateSuggestionForRange(finding.suggestion, file, startLine, endLine);
    if (validation.status === 'valid') {
      parts.push('', '```suggestion', validation.normalized, '```');
    } else if (validation.status === 'manual') {
      parts.push(
        '',
        '**Suggested fix (manual — spans beyond selected lines):**',
        '```',
        validation.normalized,
        '```',
      );
    }
  } else {
    const suggestion = normalizeSuggestion(finding.suggestion);
    if (suggestion.trim().length > 0 && !suggestion.includes('```')) {
      parts.push('', '```suggestion', suggestion, '```');
    }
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
      body: formatInlineCommentBody({ ...finding, startLine, endLine }, file),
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
