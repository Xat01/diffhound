import { GoogleGenAI } from '@google/genai';
import { formatAnnotatedDiff, type DiffFile } from '../diff/parser.js';
import { buildReviewPrompt, REVIEW_SYSTEM_INSTRUCTION } from './prompt.js';
import {
  DEFAULT_MAX_FINDINGS,
  DEFAULT_MIN_CONFIDENCE,
  REVIEW_JSON_SCHEMA,
  ReviewResponseSchema,
  filterValidFindings,
  type Finding,
} from './schema.js';

export const DEFAULT_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_MAX_OUTPUT_TOKENS = 2048;

export interface InteractionRequest {
  model: string;
  system_instruction: string;
  input: string;
  store: boolean;
  generation_config: {
    max_output_tokens: number;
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
  minConfidence?: number;
  maxFindings?: number;
  createInteraction?: CreateInteractionFn;
}

export interface ReviewOutput {
  model: string;
  findings: Finding[];
  rawFindingCount: number;
}

export async function reviewDiffWithGemini(
  files: DiffFile[],
  options?: GeminiReviewOptions,
): Promise<ReviewOutput> {
  const model = options?.model ?? process.env.DIFFHOUND_MODEL ?? DEFAULT_MODEL;
  const maxOutputTokens = options?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const minConfidence = options?.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const maxFindings = options?.maxFindings ?? DEFAULT_MAX_FINDINGS;

  if (files.length === 0) {
    return { model, findings: [], rawFindingCount: 0 };
  }

  let createInteraction = options?.createInteraction;
  if (!createInteraction) {
    const apiKey = options?.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
    if (!apiKey || apiKey.trim().length === 0) {
      throw new Error(
        'Missing Gemini API key. Set GEMINI_API_KEY (or GOOGLE_API_KEY) before running review.',
      );
    }
    const client = new GoogleGenAI({ apiKey });
    createInteraction = async (req: InteractionRequest) => {
      return await client.interactions.create(req);
    };
  }

  const annotatedDiff = formatAnnotatedDiff(files);
  const request: InteractionRequest = {
    model,
    system_instruction: REVIEW_SYSTEM_INSTRUCTION,
    input: buildReviewPrompt(annotatedDiff),
    store: false,
    generation_config: {
      max_output_tokens: maxOutputTokens,
    },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: REVIEW_JSON_SCHEMA as unknown as Record<string, unknown>,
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

  return {
    model,
    findings,
    rawFindingCount: parsed.findings.length,
  };
}
