#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DEFAULT_BUDGET } from '../diff/filter.js';
import type { CreateInteractionFn } from '../review/gemini.js';
import { isLoopbackBaseUrl } from '../review/openai.js';
import { resolveProviderConfig } from '../review/provider.js';
import { DEFAULT_MIN_CONFIDENCE } from '../review/schema.js';
import { createGitHubClient, type FetchFn, type GitHubClient } from './api.js';
import { reviewPullRequest } from './runner.js';

export interface PullRequestEventContext {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  isFork: boolean;
  prBody?: string;
}

interface RawGitHubEvent {
  repository?: {
    full_name?: string;
  };
  pull_request?: {
    number?: number;
    body?: string | null;
    head?: {
      sha?: string;
      repo?: {
        fork?: boolean;
        full_name?: string;
      } | null;
    };
  };
}

export interface ActionIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface ActionDeps {
  env?: NodeJS.ProcessEnv;
  readEventFile?: (eventPath: string) => string;
  createClient?: (opts: { token: string; owner: string; repo: string }) => GitHubClient;
  fetchFn?: FetchFn;
  createInteraction?: CreateInteractionFn;
  io?: ActionIo;
}

function parseOptionalPositiveInt(raw: string | undefined, fallback: number, name: string): number {
  const trimmed = raw?.trim() ?? '';
  if (trimmed.length === 0) return fallback;
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(num) || num <= 0 || String(num) !== trimmed) {
    throw new Error(`Invalid ${name}: "${raw}". Must be a positive integer.`);
  }
  return num;
}

function parseOptionalConfidence(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim() ?? '';
  if (trimmed.length === 0) return fallback;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    throw new Error(`Invalid INPUT_MIN_CONFIDENCE: "${raw}". Must be between 0 and 1.`);
  }
  return num;
}

export function parsePullRequestEvent(rawJson: string): PullRequestEventContext {
  const event = JSON.parse(rawJson) as RawGitHubEvent;
  const fullName = event.repository?.full_name?.trim() ?? '';
  const [owner, repo] = fullName.split('/');
  const pullNumber = event.pull_request?.number;
  // Always use pull_request.head.sha — never GITHUB_SHA (synthetic merge commit).
  const headSha = event.pull_request?.head?.sha?.trim() ?? '';

  if (!owner || !repo) {
    throw new Error('Missing repository.full_name in GITHUB_EVENT_PATH payload.');
  }
  if (typeof pullNumber !== 'number' || !Number.isInteger(pullNumber) || pullNumber <= 0) {
    throw new Error('Missing pull_request.number in GITHUB_EVENT_PATH payload.');
  }
  if (headSha.length === 0) {
    throw new Error('Missing pull_request.head.sha in GITHUB_EVENT_PATH payload.');
  }

  const headRepo = event.pull_request?.head?.repo;
  const isFork =
    headRepo === null ||
    headRepo?.fork === true ||
    (typeof headRepo?.full_name === 'string' && headRepo.full_name !== fullName);

  const prBody = typeof event.pull_request?.body === 'string' ? event.pull_request.body : undefined;
  return { owner, repo, pullNumber, headSha, isFork, ...(prBody !== undefined ? { prBody } : {}) };
}

export async function runGitHubAction(deps?: ActionDeps): Promise<number> {
  const env = deps?.env ?? process.env;
  const readEvent = deps?.readEventFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const io: ActionIo = deps?.io ?? {
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
  };

  try {
    const eventPath = env.GITHUB_EVENT_PATH?.trim() ?? '';
    if (eventPath.length === 0) {
      throw new Error('Missing GITHUB_EVENT_PATH environment variable.');
    }

    const ctx = parsePullRequestEvent(readEvent(eventPath));

    const providerConfig = resolveProviderConfig({
      provider: env.INPUT_PROVIDER || env.DIFFHOUND_PROVIDER,
      baseUrl: env.INPUT_BASE_URL || env.DIFFHOUND_BASE_URL || env.OPENAI_BASE_URL,
      model: env.INPUT_MODEL || env.DIFFHOUND_MODEL,
      thinkingLevel: env.INPUT_THINKING_LEVEL || env.DIFFHOUND_THINKING_LEVEL,
      env: {
        ...env,
        GEMINI_API_KEY:
          env.GEMINI_API_KEY?.trim() ||
          env.GOOGLE_API_KEY?.trim() ||
          env.INPUT_GEMINI_API_KEY?.trim() ||
          '',
        OPENAI_API_KEY:
          env.OPENAI_API_KEY?.trim() || env.INPUT_OPENAI_API_KEY?.trim() || '',
      },
    });

    const needsApiKey = !(
      providerConfig.provider === 'openai' &&
      providerConfig.baseUrl !== undefined &&
      isLoopbackBaseUrl(providerConfig.baseUrl)
    );

    if (needsApiKey && providerConfig.apiKey.length === 0) {
      const keyLabel = providerConfig.provider === 'openai' ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY';
      if (ctx.isFork) {
        io.stdout(`Skipping review on fork PR: ${keyLabel} not available.`);
        return 0;
      }
      throw new Error(
        providerConfig.provider === 'openai'
          ? 'Missing OPENAI_API_KEY (or INPUT_OPENAI_API_KEY).'
          : 'Missing GEMINI_API_KEY (or GOOGLE_API_KEY / INPUT_GEMINI_API_KEY).',
      );
    }

    const token = env.GITHUB_TOKEN?.trim() || env.INPUT_GITHUB_TOKEN?.trim() || '';
    if (token.length === 0) {
      throw new Error('Missing GITHUB_TOKEN (or INPUT_GITHUB_TOKEN).');
    }

    const maxFiles = parseOptionalPositiveInt(
      env.INPUT_MAX_FILES,
      DEFAULT_BUDGET.maxFiles,
      'INPUT_MAX_FILES',
    );
    const maxChangedLines = parseOptionalPositiveInt(
      env.INPUT_MAX_LINES,
      DEFAULT_BUDGET.maxChangedLines,
      'INPUT_MAX_LINES',
    );
    const maxInputTokens = parseOptionalPositiveInt(
      env.INPUT_MAX_TOKENS,
      DEFAULT_BUDGET.maxInputTokens,
      'INPUT_MAX_TOKENS',
    );
    const minConfidence = parseOptionalConfidence(
      env.INPUT_MIN_CONFIDENCE,
      DEFAULT_MIN_CONFIDENCE,
    );

    const client = deps?.createClient
      ? deps.createClient({ token, owner: ctx.owner, repo: ctx.repo })
      : createGitHubClient({
          token,
          owner: ctx.owner,
          repo: ctx.repo,
          apiBaseUrl: env.GITHUB_API_URL?.trim() || undefined,
          fetchFn: deps?.fetchFn,
        });

    const result = await reviewPullRequest({
      client,
      pullNumber: ctx.pullNumber,
      headSha: ctx.headSha,
      prBody: ctx.prBody,
      provider: providerConfig.provider,
      apiKey: providerConfig.apiKey,
      model: providerConfig.model,
      baseUrl: providerConfig.baseUrl,
      thinkingLevel: providerConfig.thinkingLevel,
      maxFiles,
      maxChangedLines,
      maxInputTokens,
      minConfidence,
      createInteraction: deps?.createInteraction,
      fetchFn: deps?.fetchFn,
    });

    if (result.skipped) {
      io.stdout(`Already reviewed commit ${ctx.headSha}; skipping.`);
      return 0;
    }

    const verb = result.commentAction === 'updated' ? 'Updated' : 'Created';
    io.stdout(
      `${verb} summary comment #${result.commentId} for PR #${ctx.pullNumber} (${result.inlineCount} inline, ${result.fallbackCount} summary).`,
    );

    return 0;
  } catch (err) {
    io.stderr(`DiffHound action failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  runGitHubAction().then((code) => {
    process.exitCode = code;
  });
}
