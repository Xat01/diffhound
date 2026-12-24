import { formatAnnotatedDiff, type DiffFile } from '../diff/parser.js';
import type { FetchFn } from '../github/api.js';
import type { LinkedIssueContext } from '../github/issues.js';
import { DEFAULT_MAX_OUTPUT_TOKENS, type ReviewOutput } from './gemini.js';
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
} from './schema.js';

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENAI_MODEL = 'gpt-4.1-mini';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const REASONING_MODEL_RE = /^(?:o[134]|gpt-5)/i;
const JSON_FENCE_RE = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i;

export interface OpenAIReviewOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  maxOutputTokens?: number;
  minConfidence?: number;
  maxFindings?: number;
  annotatedDiff?: string;
  linkedIssues?: LinkedIssueContext[];
  timeoutMs?: number;
  fetchFn?: FetchFn;
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(JSON_FENCE_RE);
  return match?.[1] !== undefined ? match[1].trim() : trimmed;
}

function extractMessageContent(data: unknown): string {
  const choices = (data as { choices?: unknown })?.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return '';
  }
  const message = (choices[0] as { message?: unknown })?.message;
  const content = (message as { content?: unknown })?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (
        typeof part === 'object' &&
        part !== null &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string'
      ) {
        parts.push((part as { text: string }).text);
      }
    }
    return parts.join('');
  }
  return '';
}

function buildChatBody(
  model: string,
  systemInstruction: string,
  userPrompt: string,
  maxOutputTokens: number,
  useJsonObjectFallback: boolean,
  hasLinkedIssues: boolean,
): Record<string, unknown> {
  const isReasoning = REASONING_MODEL_RE.test(model);
  const schema = hasLinkedIssues ? REVIEW_WITH_ISSUES_JSON_SCHEMA : REVIEW_JSON_SCHEMA;
  const fallbackReminder = hasLinkedIssues
    ? 'Return strictly valid JSON matching {"findings":[...],"issueChecks":[...]}.'
    : 'Return strictly valid JSON matching {"findings":[...]}.';
  const body: Record<string, unknown> = {
    model,
    messages: [
      {
        role: 'system',
        content: useJsonObjectFallback
          ? `${systemInstruction}\n${fallbackReminder}`
          : systemInstruction,
      },
      {
        role: 'user',
        content: userPrompt,
      },
    ],
    response_format: useJsonObjectFallback
      ? { type: 'json_object' }
      : {
          type: 'json_schema',
          json_schema: {
            name: 'diffhound_review',
            strict: true,
            schema,
          },
        },
  };

  if (isReasoning) {
    body.max_completion_tokens = maxOutputTokens;
  } else {
    body.max_tokens = maxOutputTokens;
    body.temperature = 0;
  }

  return body;
}

export async function reviewDiffWithOpenAI(
  files: DiffFile[],
  options?: OpenAIReviewOptions,
): Promise<ReviewOutput> {
  const model = options?.model ?? process.env.DIFFHOUND_MODEL ?? DEFAULT_OPENAI_MODEL;
  const baseUrl = (
    options?.baseUrl ??
    process.env.DIFFHOUND_BASE_URL ??
    process.env.OPENAI_BASE_URL ??
    DEFAULT_OPENAI_BASE_URL
  )
    .trim()
    .replace(/\/+$/, '');
  const maxOutputTokens = options?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const minConfidence = options?.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const maxFindings = options?.maxFindings ?? DEFAULT_MAX_FINDINGS;

  if (files.length === 0) {
    return { provider: 'openai', model, findings: [], rawFindingCount: 0 };
  }

  const apiKey = (options?.apiKey ?? process.env.OPENAI_API_KEY ?? '').trim();
  if (apiKey.length === 0 && !isLoopbackBaseUrl(baseUrl)) {
    throw new Error('Missing OpenAI API key. Set OPENAI_API_KEY before running review.');
  }

  const fetchFn: FetchFn = options?.fetchFn ?? ((url, init) => fetch(url, init));
  const endpoint = `${baseUrl}/chat/completions`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey.length > 0) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const linkedIssues = options?.linkedIssues ?? [];
  const hasLinkedIssues = linkedIssues.length > 0;
  const systemInstruction = hasLinkedIssues
    ? REVIEW_WITH_ISSUES_SYSTEM_INSTRUCTION
    : REVIEW_SYSTEM_INSTRUCTION;
  const annotatedDiff = options?.annotatedDiff ?? formatAnnotatedDiff(files);
  const userPrompt = buildReviewPrompt(annotatedDiff, linkedIssues);

  const sendRequest = async (useJsonObjectFallback: boolean): Promise<Response> => {
    const body = buildChatBody(
      model,
      systemInstruction,
      userPrompt,
      maxOutputTokens,
      useJsonObjectFallback,
      hasLinkedIssues,
    );
    const signal =
      options?.timeoutMs !== undefined && options.timeoutMs > 0
        ? AbortSignal.timeout(options.timeoutMs)
        : undefined;

    try {
      return await fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === 'TimeoutError' || err.name === 'AbortError')
      ) {
        throw new Error(`OpenAI-compatible request timed out after ${options?.timeoutMs}ms.`);
      }
      throw err;
    }
  };

  let res = await sendRequest(false);
  if (!res.ok) {
    const errDetail = (await res.text().catch(() => '')).trim();
    if (
      res.status === 400 &&
      /response_format|json_schema/i.test(errDetail)
    ) {
      res = await sendRequest(true);
      if (!res.ok) {
        const retryDetail = (await res.text().catch(() => '')).trim().slice(0, 500);
        const suffix = retryDetail.length > 0 ? `: ${retryDetail}` : '';
        throw new Error(
          `OpenAI-compatible API failed (${res.status} ${res.statusText})${suffix}`,
        );
      }
    } else {
      const snippet = errDetail.slice(0, 500);
      const suffix = snippet.length > 0 ? `: ${snippet}` : '';
      throw new Error(
        `OpenAI-compatible API failed (${res.status} ${res.statusText})${suffix}`,
      );
    }
  }

  let responseData: unknown;
  try {
    responseData = await res.json();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`OpenAI-compatible API returned invalid JSON envelope: ${message}`);
  }

  const rawText = extractMessageContent(responseData);
  if (rawText.trim().length === 0) {
    throw new Error('OpenAI-compatible API returned an empty response.');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stripJsonFence(rawText));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`OpenAI-compatible API returned invalid JSON: ${message}`);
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
    provider: 'openai',
    model,
    findings,
    rawFindingCount: parsed.findings.length,
    ...(issueChecks ? { issueChecks } : {}),
  };
}
