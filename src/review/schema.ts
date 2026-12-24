import { z } from 'zod';
import type { DiffFile } from '../diff/parser.js';
import type { LinkedIssueContext } from '../github/issues.js';

export const SeveritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export type Severity = z.infer<typeof SeveritySchema>;

export const FindingSchema = z.object({
  file: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  severity: SeveritySchema,
  confidence: z.number().min(0).max(1),
  comment: z.string().min(1),
  suggestion: z.string().nullable().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const IssueCheckStatusSchema = z.enum(['satisfied', 'partial', 'missing']);
export type IssueCheckStatus = z.infer<typeof IssueCheckStatusSchema>;

export const IssueRequirementCheckSchema = z.object({
  issueNumber: z.number().int().positive(),
  status: IssueCheckStatusSchema,
  summary: z.string().min(1),
  missingRequirements: z.array(z.string()),
});
export type IssueRequirementCheck = z.infer<typeof IssueRequirementCheckSchema>;

export const ReviewResponseSchema = z.object({
  findings: z.array(FindingSchema),
  issueChecks: z.array(IssueRequirementCheckSchema).optional(),
});
export type ReviewResponse = z.infer<typeof ReviewResponseSchema>;

export const DEFAULT_MIN_CONFIDENCE = 0.7;
export const DEFAULT_MAX_FINDINGS = 10;

export const REVIEW_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'file',
          'startLine',
          'endLine',
          'severity',
          'confidence',
          'comment',
          'suggestion',
        ],
        properties: {
          file: { type: 'string', description: 'Exact file path from the diff header.' },
          startLine: {
            type: 'integer',
            minimum: 1,
            description: 'Exact 1-based start line of the minimal contiguous range to replace.',
          },
          endLine: {
            type: 'integer',
            minimum: 1,
            description: 'Exact 1-based end line of the minimal contiguous range to replace.',
          },
          severity: {
            type: 'string',
            enum: ['critical', 'high', 'medium', 'low'],
          },
          confidence: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description: 'Confidence score from 0.0 to 1.0 that this is a real defect.',
          },
          comment: {
            type: 'string',
            description: 'Concise explanation of the concrete bug, logic error, or security risk.',
          },
          suggestion: {
            type: ['string', 'null'],
            description:
              'Drop-in replacement code ONLY for lines startLine..endLine inclusive (preserving indentation, no surrounding context or code fences), or null if the fix spans multiple locations or needs imports elsewhere.',
          },
        },
      },
    },
  },
} as const;

export const REVIEW_WITH_ISSUES_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['findings', 'issueChecks'],
  properties: {
    findings: REVIEW_JSON_SCHEMA.properties.findings,
    issueChecks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['issueNumber', 'status', 'summary', 'missingRequirements'],
        properties: {
          issueNumber: {
            type: 'integer',
            minimum: 1,
            description: 'Issue number from the <untrusted_linked_issue> number attribute.',
          },
          status: {
            type: 'string',
            enum: ['satisfied', 'partial', 'missing'],
            description: 'Whether the diff satisfies the linked issue requirements.',
          },
          summary: {
            type: 'string',
            description: 'Concise 1-sentence assessment of diff coverage for this issue.',
          },
          missingRequirements: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Concrete unmet requirements from the issue (empty array when status is satisfied).',
          },
        },
      },
    },
  },
} as const;

const MAX_MISSING_REQUIREMENTS_PER_ISSUE = 5;

export function filterValidIssueChecks(
  checks: IssueRequirementCheck[] | undefined,
  linkedIssues: LinkedIssueContext[],
): IssueRequirementCheck[] {
  if (!checks || checks.length === 0 || linkedIssues.length === 0) {
    return [];
  }

  const byIssue = new Map<number, IssueRequirementCheck>();
  const allowed = new Set(linkedIssues.map((issue) => issue.number));

  for (const check of checks) {
    if (!allowed.has(check.issueNumber) || byIssue.has(check.issueNumber)) {
      continue;
    }
    const missingRequirements =
      check.status === 'satisfied'
        ? []
        : check.missingRequirements
            .map((item) => item.trim())
            .filter((item) => item.length > 0)
            .slice(0, MAX_MISSING_REQUIREMENTS_PER_ISSUE);
    byIssue.set(check.issueNumber, {
      issueNumber: check.issueNumber,
      status: check.status,
      summary: check.summary.trim(),
      missingRequirements,
    });
  }

  const ordered: IssueRequirementCheck[] = [];
  for (const issue of linkedIssues) {
    const entry = byIssue.get(issue.number);
    if (entry) {
      ordered.push(entry);
    }
  }
  return ordered;
}

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

const ISSUE_STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'when', 'into', 'using', 'uses',
  'will', 'cause', 'causes', 'should', 'instead', 'check', 'checks', 'value', 'line',
  'lines', 'code', 'file', 'function', 'method', 'variable', 'returns', 'return',
  'error', 'issue', 'risk', 'without', 'during', 'before', 'after', 'also', 'only',
  'which', 'where', 'their', 'they', 'them', 'then', 'than', 'been', 'being', 'have',
  'has', 'does', 'not', 'are', 'was', 'were', 'can', 'may', 'must', 'could', 'would',
]);

function extractIssueTokens(comment: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of comment.toLowerCase().split(/[^a-z0-9_]+/)) {
    const token =
      raw.length >= 4 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw;
    if (token.length >= 3 && !ISSUE_STOP_WORDS.has(token)) {
      tokens.add(token);
    }
  }
  return tokens;
}

function isDuplicateFinding(candidate: Finding, kept: Finding): boolean {
  if (candidate.file !== kept.file) {
    return false;
  }
  if (candidate.startLine <= kept.endLine && candidate.endLine >= kept.startLine) {
    return true;
  }
  const candTokens = extractIssueTokens(candidate.comment);
  const keptTokens = extractIssueTokens(kept.comment);
  let intersection = 0;
  for (const token of candTokens) {
    if (keptTokens.has(token)) {
      intersection += 1;
    }
  }
  if (intersection < 3) {
    return false;
  }
  const union = candTokens.size + keptTokens.size - intersection;
  const minSize = Math.min(candTokens.size, keptTokens.size);
  return intersection / union >= 0.4 || intersection / minSize >= 0.6;
}

export interface FilterFindingsOptions {
  minConfidence?: number;
  maxFindings?: number;
}

export function filterValidFindings(
  findings: Finding[],
  files: DiffFile[],
  options?: FilterFindingsOptions,
): Finding[] {
  const minConfidence = options?.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const maxFindings = options?.maxFindings ?? DEFAULT_MAX_FINDINGS;

  const allowedPaths = new Set<string>();
  for (const file of files) {
    allowedPaths.add(file.status === 'deleted' ? file.oldPath : file.newPath);
  }

  const valid: Finding[] = [];
  for (const finding of findings) {
    if (!allowedPaths.has(finding.file)) {
      continue;
    }
    if (finding.confidence < minConfidence) {
      continue;
    }
    const startLine = Math.min(finding.startLine, finding.endLine);
    const endLine = Math.max(finding.startLine, finding.endLine);
    valid.push({
      ...finding,
      startLine,
      endLine,
    });
  }

  valid.sort((a, b) => {
    const severityDelta = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (severityDelta !== 0) return severityDelta;
    return b.confidence - a.confidence;
  });

  const deduplicated: Finding[] = [];
  for (const candidate of valid) {
    if (deduplicated.some((kept) => isDuplicateFinding(candidate, kept))) {
      continue;
    }
    deduplicated.push(candidate);
  }

  return deduplicated.slice(0, maxFindings);
}
