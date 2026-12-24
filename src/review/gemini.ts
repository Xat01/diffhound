import { GoogleGenAI } from '@google/genai';
import { formatAnnotatedDiff, type DiffFile } from '../diff/parser.js';
import type { LinkedIssueContext } from '../github/issues.js';
import {
  buildReviewPrompt,
  REVIEW_SYSTEM_INSTRUCTION,
  REVIEW_WITH_ISSUES_SYSTEM_INSTRUCTION,
} from './prompt.js';
import {
  DEFAULT_MAX_FINDINGS,
  DEFAULT_MIN_CONFIDENCE,
  REVIEW_JSON_SCHEMA,
  REVIEW_WITH_ISSUES_JSON_SCHEMA,
  ReviewResponseSchema,
  filterValidFindings,
  filterValidIssueChecks,
  type Finding,
  type IssueRequirementCheck,
} from './schema.js';

export const DEFAULT_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

const ALLOWED_THINKING_LEVELS = new Set<ThinkingLevel>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
]);

export function normalizeThinkingLevel(raw: string | undefined): ThinkingLevel | undefined {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  if (trimmed.length === 0) {
    return undefined;
  }
  if (ALLOWED_THINKING_LEVELS.has(trimmed as ThinkingLevel)) {
    return trimmed as ThinkingLevel;
  }
  throw new Error(
    `Unknown thinking level "${raw}". Expected one of: minimal, low, medium, high, xhigh.`,
  );
}

const MAX_CLIENT_CACHE_ENTRIES = 4;
const clientCache = new Map<string, GoogleGenAI>();

function getOrCreateGeminiClient(apiKey: string): GoogleGenAI {
  const key = apiKey.trim();
  const cached = clientCache.get(key);
  if (cached) {
    return cached;
  }
  const client = new GoogleGenAI({ apiKey: key });
  if (clientCache.size >= MAX_CLIENT_CACHE_ENTRIES) {
    const oldestKey = clientCache.keys().next().value;
    if (oldestKey !== undefined) {
      clientCache.delete(oldestKey);
    }
  }
  clientCache.set(key, client);
  return client;
}

export type ProviderName = 'gemini' | 'openai';

export interface InteractionRequest {
  model: string;
  system_instruction: string;
  input: string;
  store: boolean;
  generation_config: {
    max_output_tokens: number;
    thinking_level?: ThinkingLevel;
  };
  response_format: {
    type: 'text';
    mime_type: 'application/json';
    schema: Record<string, unknown>;
  };
}

export interface InteractionResult {
  output_text?: string | null;
}

export type CreateInteractionFn = (req: InteractionRequest) => Promise<InteractionResult>;

export interface GeminiReviewOptions {
  apiKey?: string;
  model?: string;
  maxOutputTokens?: number;
  thinkingLevel?: ThinkingLevel;
  minConfidence?: number;
  maxFindings?: number;
  annotatedDiff?: string;
  linkedIssues?: LinkedIssueContext[];
  timeoutMs?: number;
  createInteraction?: CreateInteractionFn;
}

export interface ReviewOutput {
  provider: ProviderName;
  model: string;
  findings: Finding[];
  rawFindingCount: number;
  issueChecks?: IssueRequirementCheck[];
}

export async function reviewDiffWithGemini(
  files: DiffFile[],
  options?: GeminiReviewOptions,
): Promise<ReviewOutput> {
  const model = options?.model ?? process.env.DIFFHOUND_MODEL ?? DEFAULT_MODEL;
  const maxOutputTokens = options?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const thinkingLevel =
    options?.thinkingLevel ?? normalizeThinkingLevel(process.env.DIFFHOUND_THINKING_LEVEL);
  const minConfidence = options?.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const maxFindings = options?.maxFindings ?? DEFAULT_MAX_FINDINGS;

  if (files.length === 0) {
    return { provider: 'gemini', model, findings: [], rawFindingCount: 0 };
  }

  let createInteraction = options?.createInteraction;
  if (!createInteraction) {
    const apiKey = options?.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
    if (!apiKey || apiKey.trim().length === 0) {
      throw new Error(
        'Missing Gemini API key. Set GEMINI_API_KEY (or GOOGLE_API_KEY) before running review.',
      );
    }
    const client = getOrCreateGeminiClient(apiKey);
    const timeoutMs = options?.timeoutMs;
    createInteraction = async (req: InteractionRequest) => {
      if (timeoutMs !== undefined && timeoutMs > 0) {
        return await client.interactions.create(req, { timeout_ms: timeoutMs });
      }
      return await client.interactions.create(req);
    };
  }

  const linkedIssues = options?.linkedIssues ?? [];
  const hasLinkedIssues = linkedIssues.length > 0;
  const annotatedDiff = options?.annotatedDiff ?? formatAnnotatedDiff(files);
  const request: InteractionRequest = {
    model,
    system_instruction: hasLinkedIssues
      ? REVIEW_WITH_ISSUES_SYSTEM_INSTRUCTION
      : REVIEW_SYSTEM_INSTRUCTION,
    input: buildReviewPrompt(annotatedDiff, linkedIssues),
    store: false,
    generation_config: {
      max_output_tokens: maxOutputTokens,
      ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
    },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: (hasLinkedIssues
        ? REVIEW_WITH_ISSUES_JSON_SCHEMA
        : REVIEW_JSON_SCHEMA) as unknown as Record<string, unknown>,
    },
  };

  const result = await createInteraction(request);
  const rawText = result.output_text;
  if (!rawText || rawText.trim().length === 0) {
    throw new Error('Gemini returned an empty response.');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Gemini returned invalid JSON: ${message}`);
  }

  const parsed = ReviewResponseSchema.parse(parsedJson);
  const findings = filterValidFindings(parsed.findings, files, {
    minConfidence,
    maxFindings,
  });
  const issueChecks = hasLinkedIssues
    ? filterValidIssueChecks(parsed.issueChecks, linkedIssues)
    : undefined;

  return {
    provider: 'gemini',
    model,
    findings,
    rawFindingCount: parsed.findings.length,
    ...(issueChecks ? { issueChecks } : {}),
  };
}
