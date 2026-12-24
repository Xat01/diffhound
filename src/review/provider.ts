import type { DiffFile } from '../diff/parser.js';
import type { FetchFn } from '../github/api.js';
import type { LinkedIssueContext } from '../github/issues.js';
import {
  DEFAULT_MODEL,
  normalizeThinkingLevel,
  reviewDiffWithGemini,
  type CreateInteractionFn,
  type ProviderName,
  type ReviewOutput,
  type ThinkingLevel,
} from './gemini.js';
import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  reviewDiffWithOpenAI,
} from './openai.js';

export type { ProviderName, ThinkingLevel };

export interface ResolvedProviderConfig {
  provider: ProviderName;
  model: string;
  apiKey: string;
  baseUrl?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface ResolveProviderInput {
  provider?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  thinkingLevel?: string;
  env?: Record<string, string | undefined>;
  defaultGeminiModel?: string;
  defaultGeminiThinkingLevel?: ThinkingLevel;
  defaultOpenAIModel?: string;
}

export interface ReviewDiffOptions {
  provider?: ProviderName;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  maxOutputTokens?: number;
  thinkingLevel?: ThinkingLevel;
  minConfidence?: number;
  maxFindings?: number;
  annotatedDiff?: string;
  linkedIssues?: LinkedIssueContext[];
  timeoutMs?: number;
  createInteraction?: CreateInteractionFn;
  fetchFn?: FetchFn;
}

export function normalizeProviderName(raw: string | undefined): ProviderName | undefined {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed === 'gemini') {
    return 'gemini';
  }
  if (
    trimmed === 'openai' ||
    trimmed === 'openai-compatible' ||
    trimmed === 'openai_compatible'
  ) {
    return 'openai';
  }
  throw new Error(
    `Unknown provider "${raw}". Expected "gemini" or "openai" (or "openai-compatible").`,
  );
}

export function resolveProviderConfig(input: ResolveProviderInput = {}): ResolvedProviderConfig {
  const env = input.env ?? process.env;
  const explicitProvider =
    normalizeProviderName(input.provider) ?? normalizeProviderName(env.DIFFHOUND_PROVIDER);
  const rawBaseUrl = (
    input.baseUrl ??
    env.DIFFHOUND_BASE_URL ??
    env.OPENAI_BASE_URL ??
    ''
  ).trim();
  const hasGeminiKey = Boolean(env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim());
  const hasOpenAIKey = Boolean(env.OPENAI_API_KEY?.trim());

  let provider: ProviderName;
  if (explicitProvider) {
    provider = explicitProvider;
  } else if (rawBaseUrl.length > 0) {
    provider = 'openai';
  } else if (hasOpenAIKey && !hasGeminiKey) {
    provider = 'openai';
  } else {
    provider = 'gemini';
  }

  const explicitApiKey = input.apiKey?.trim();
  const apiKey =
    explicitApiKey !== undefined && explicitApiKey.length > 0
      ? explicitApiKey
      : provider === 'openai'
        ? (env.OPENAI_API_KEY?.trim() ?? '')
        : (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || '');

  const model =
    input.model?.trim() ||
    env.DIFFHOUND_MODEL?.trim() ||
    (provider === 'openai'
      ? (input.defaultOpenAIModel ?? DEFAULT_OPENAI_MODEL)
      : (input.defaultGeminiModel ?? DEFAULT_MODEL));

  if (provider === 'openai') {
    return {
      provider,
      model,
      apiKey,
      baseUrl: (rawBaseUrl || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, ''),
    };
  }

  const thinkingLevel =
    provider === 'gemini'
      ? (normalizeThinkingLevel(input.thinkingLevel) ??
        normalizeThinkingLevel(env.DIFFHOUND_THINKING_LEVEL) ??
        input.defaultGeminiThinkingLevel)
      : undefined;

  return {
    provider,
    model,
    apiKey,
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

export async function reviewDiff(
  files: DiffFile[],
  options: ReviewDiffOptions = {},
): Promise<ReviewOutput> {
  const provider = options.provider ?? 'gemini';
  if (provider === 'openai') {
    return reviewDiffWithOpenAI(files, {
      apiKey: options.apiKey,
      model: options.model,
      baseUrl: options.baseUrl,
      maxOutputTokens: options.maxOutputTokens,
      minConfidence: options.minConfidence,
      maxFindings: options.maxFindings,
      annotatedDiff: options.annotatedDiff,
      linkedIssues: options.linkedIssues,
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetchFn,
    });
  }

  return reviewDiffWithGemini(files, {
    apiKey: options.apiKey,
    model: options.model,
    maxOutputTokens: options.maxOutputTokens,
    thinkingLevel: options.thinkingLevel,
    minConfidence: options.minConfidence,
    maxFindings: options.maxFindings,
    annotatedDiff: options.annotatedDiff,
    linkedIssues: options.linkedIssues,
    timeoutMs: options.timeoutMs,
    createInteraction: options.createInteraction,
  });
}
