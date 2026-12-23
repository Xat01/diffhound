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
      reason: 'line-bloat' | 'enclosing-decl' | 'boundary-overlap' | 'dropped-binding';
    };

const DIFF_MARKER_RE = /^\s*\[(?:L\d+|DEL:\d+)\]/;
const ENCLOSING_DECL_RE =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+|def\s+|class\s+|func\s+|(?:pub\s+)?(?:async\s+)?fn\s+)/;
const BINDING_ASSIGN_RE =
  /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?!=)/;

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

function getHunkContext(
  file: DiffFile,
  startLine: number,
  endLine: number,
): {
  rangeLines: string[];
  prevLine: string | null;
  nextLine: string | null;
  outsideLines: Set<string>;
} | null {
  for (const hunk of file.hunks) {
    if (hunk.newCount === 0 || startLine < hunk.newStart) {
      continue;
    }

    const rangeLines: string[] = [];
    const outsideCandidates: string[] = [];
    let prevLine: string | null = null;
    let nextLine: string | null = null;
    let expected = startLine;

    for (const line of hunk.lines) {
      if (line.newLine === null) {
        continue;
      }
      if (line.newLine >= startLine - 12 && line.newLine < startLine) {
        const trimmed = line.content.trim();
        if (trimmed.length >= 12) {
          outsideCandidates.push(trimmed);
        }
        if (line.newLine === startLine - 1) {
          prevLine = line.content;
        }
      } else if (line.newLine === expected && expected <= endLine) {
        rangeLines.push(line.content);
        expected += 1;
      } else if (line.newLine > endLine && line.newLine <= endLine + 12) {
        const trimmed = line.content.trim();
        if (trimmed.length >= 12) {
          outsideCandidates.push(trimmed);
        }
        if (line.newLine === endLine + 1) {
          nextLine = line.content;
        }
      } else if (line.newLine > endLine + 12) {
        break;
      }
    }

    if (expected > endLine) {
      const rangeTrimmedSet = new Set(rangeLines.map((l) => l.trim()));
      const outsideLines = new Set<string>();
      for (const candidate of outsideCandidates) {
        if (!rangeTrimmedSet.has(candidate)) {
          outsideLines.add(candidate);
        }
      }
      return { rangeLines, prevLine, nextLine, outsideLines };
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

  const ctx = getHunkContext(file, startLine, endLine);
  if (!ctx) {
    return { status: 'valid', normalized };
  }

  if (normalized === ctx.rangeLines.join('\n')) {
    return { status: 'omit', reason: 'no-op' };
  }

  const firstSugg = suggLines[0] ?? '';
  const firstOrig = ctx.rangeLines[0] ?? '';
  if (
    suggLines.length > 1 &&
    ENCLOSING_DECL_RE.test(firstSugg) &&
    !ENCLOSING_DECL_RE.test(firstOrig)
  ) {
    return { status: 'manual', normalized, reason: 'enclosing-decl' };
  }

  const spanLen = endLine - startLine + 1;
  if (suggLines.length > Math.max(spanLen * 2 + 2, spanLen + 4)) {
    return { status: 'manual', normalized, reason: 'line-bloat' };
  }

  if (suggLines.length > 1) {
    const lastSugg = suggLines[suggLines.length - 1] ?? '';
    const overlapsPrev =
      ctx.prevLine !== null &&
      ctx.prevLine.trim().length >= 6 &&
      firstSugg === ctx.prevLine;
    const overlapsNext =
      ctx.nextLine !== null &&
      ctx.nextLine.trim().length >= 6 &&
      lastSugg === ctx.nextLine;
    if (overlapsPrev || overlapsNext) {
      return { status: 'manual', normalized, reason: 'boundary-overlap' };
    }
  }

  for (const sLine of suggLines) {
    const trimmed = sLine.trim();
    if (trimmed.length >= 12 && ctx.outsideLines.has(trimmed)) {
      return { status: 'manual', normalized, reason: 'boundary-overlap' };
    }
  }

  if (spanLen > 1 && suggLines.length < spanLen) {
    const suggTrimmedSet = new Set(suggLines.map((l) => l.trim()));
    for (const origLine of ctx.rangeLines) {
      if (suggTrimmedSet.has(origLine.trim())) {
        continue;
      }
      const match = origLine.match(BINDING_ASSIGN_RE);
      const id = match?.[1];
      if (!id || id.length < 2) {
        continue;
      }
      const refRe = new RegExp(`\\b${id}\\b`);
      const assignRe = new RegExp(
        `(?:^|\\n)\\s*(?:(?:const|let|var)\\s+)?${id}\\s*(?::[^=]+)?=\\s*(?!=)`,
      );
      if (refRe.test(normalized) && !assignRe.test(normalized)) {
        return { status: 'manual', normalized, reason: 'dropped-binding' };
      }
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
