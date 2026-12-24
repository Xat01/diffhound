import { DEFAULT_BUDGET } from '../diff/filter.js';
import {
  createGitHubClient,
  readStreamWithByteLimit,
  type FetchFn,
} from '../github/api.js';
import { reviewPullRequest } from '../github/runner.js';
import type { CreateInteractionFn } from '../review/gemini.js';
import { isLoopbackBaseUrl } from '../review/openai.js';
import { resolveProviderConfig, type ResolvedProviderConfig } from '../review/provider.js';
import { DEFAULT_MIN_CONFIDENCE } from '../review/schema.js';
import { createAppJwt, createInstallationToken, verifyWebhookSignature } from './auth.js';

export const MAX_WEBHOOK_BYTES = 1 * 1024 * 1024;
export const DEFAULT_WORKER_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_WORKER_LLM_TIMEOUT_MS = 24_000;
const SUPPORTED_PR_ACTIONS = new Set(['opened', 'synchronize', 'reopened']);

export interface WorkerEnv {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  GEMINI_API_KEY?: string;
  GOOGLE_API_KEY?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  DIFFHOUND_PROVIDER?: string;
  DIFFHOUND_BASE_URL?: string;
  DIFFHOUND_MODEL?: string;
  DIFFHOUND_THINKING_LEVEL?: string;
  DIFFHOUND_TIMEOUT_MS?: string;
  GITHUB_API_URL?: string;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface WorkerDeps {
  fetchFn?: FetchFn;
  createInteraction?: CreateInteractionFn;
  log?: (entry: Record<string, unknown>) => void;
  logError?: (entry: Record<string, unknown>) => void;
}

interface WebhookPullRequestPayload {
  action?: unknown;
  installation?: {
    id?: unknown;
  };
  repository?: {
    full_name?: unknown;
  };
  pull_request?: {
    number?: unknown;
    body?: unknown;
    head?: {
      sha?: unknown;
    };
  };
}

interface ParsedWebhookJob {
  action: string;
  installationId: number;
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  prBody?: string;
}

function defaultLog(entry: Record<string, unknown>): void {
  console.log(JSON.stringify(entry));
}

function defaultLogError(entry: Record<string, unknown>): void {
  console.error(JSON.stringify(entry));
}

function parseWebhookJob(payload: WebhookPullRequestPayload): ParsedWebhookJob | { ignored: true } {
  const action = typeof payload.action === 'string' ? payload.action : '';
  if (!SUPPORTED_PR_ACTIONS.has(action)) {
    return { ignored: true };
  }

  const installationId = payload.installation?.id;
  const fullName = typeof payload.repository?.full_name === 'string' ? payload.repository.full_name.trim() : '';
  const [owner, repo] = fullName.split('/');
  const pullNumber = payload.pull_request?.number;
  const headSha = typeof payload.pull_request?.head?.sha === 'string' ? payload.pull_request.head.sha.trim() : '';

  if (typeof installationId !== 'number' || !Number.isInteger(installationId) || installationId <= 0) {
    throw new Error('Missing installation.id in webhook payload.');
  }
  if (!owner || !repo) {
    throw new Error('Missing repository.full_name in webhook payload.');
  }
  if (typeof pullNumber !== 'number' || !Number.isInteger(pullNumber) || pullNumber <= 0) {
    throw new Error('Missing pull_request.number in webhook payload.');
  }
  if (headSha.length === 0) {
    throw new Error('Missing pull_request.head.sha in webhook payload.');
  }

  const prBody = typeof payload.pull_request?.body === 'string' ? payload.pull_request.body : undefined;
  return {
    action,
    installationId,
    owner,
    repo,
    pullNumber,
    headSha,
    ...(prBody !== undefined ? { prBody } : {}),
  };
}

export async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  ctx: WorkerExecutionContext,
  deps?: WorkerDeps,
): Promise<Response> {
  const log = deps?.log ?? defaultLog;
  const logError = deps?.logError ?? defaultLogError;
  const url = new URL(request.url);

  if (url.pathname === '/health' && request.method === 'GET') {
    return Response.json({ ok: true, service: 'diffhound' }, { status: 200 });
  }

  if (url.pathname !== '/webhooks/github') {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  if (request.method !== 'POST') {
    return Response.json({ error: 'Method not allowed' }, { status: 405 });
  }

  const appId = env.GITHUB_APP_ID?.trim() ?? '';
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim() ?? '';
  const webhookSecret = env.GITHUB_WEBHOOK_SECRET?.trim() ?? '';

  let providerConfig: ResolvedProviderConfig;
  try {
    providerConfig = resolveProviderConfig({
      env: env as Record<string, string | undefined>,
      defaultGeminiModel: DEFAULT_WORKER_GEMINI_MODEL,
    });
  } catch (err) {
    logError({
      event: 'diffhound.config_error',
      message: err instanceof Error ? err.message : String(err),
    });
    return Response.json({ error: 'Server misconfigured' }, { status: 500 });
  }

  const needsApiKey = !(
    providerConfig.provider === 'openai' &&
    providerConfig.baseUrl !== undefined &&
    isLoopbackBaseUrl(providerConfig.baseUrl)
  );

  if (!appId || !privateKey || !webhookSecret || (needsApiKey && !providerConfig.apiKey)) {
    logError({
      event: 'diffhound.config_error',
      message: 'Missing one or more required Worker secrets.',
    });
    return Response.json({ error: 'Server misconfigured' }, { status: 500 });
  }

  let timeoutMs = DEFAULT_WORKER_LLM_TIMEOUT_MS;
  const rawTimeout = env.DIFFHOUND_TIMEOUT_MS?.trim();
  if (rawTimeout) {
    const parsedTimeout = Number.parseInt(rawTimeout, 10);
    if (!Number.isInteger(parsedTimeout) || parsedTimeout <= 0 || String(parsedTimeout) !== rawTimeout) {
      logError({
        event: 'diffhound.config_error',
        message: `Invalid DIFFHOUND_TIMEOUT_MS: "${rawTimeout}".`,
      });
      return Response.json({ error: 'Server misconfigured' }, { status: 500 });
    }
    timeoutMs = parsedTimeout;
  }

  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_WEBHOOK_BYTES) {
      await request.body?.cancel().catch(() => {});
      return Response.json({ error: 'Payload too large' }, { status: 413 });
    }
  }

  let rawBody: Uint8Array<ArrayBuffer>;
  try {
    rawBody = await readStreamWithByteLimit(request.body, MAX_WEBHOOK_BYTES, 'Webhook payload');
  } catch {
    return Response.json({ error: 'Payload too large' }, { status: 413 });
  }

  const signature = request.headers.get('x-hub-signature-256');
  const signatureValid = await verifyWebhookSignature(rawBody, signature, webhookSecret);
  if (!signatureValid) {
    return Response.json({ error: 'Invalid signature' }, { status: 401 });
  }

  const githubEvent = request.headers.get('x-github-event');
  if (githubEvent !== 'pull_request') {
    return Response.json({ ignored: true, reason: 'event' }, { status: 200 });
  }

  let payload: WebhookPullRequestPayload;
  try {
    payload = JSON.parse(new TextDecoder('utf-8').decode(rawBody)) as WebhookPullRequestPayload;
  } catch {
    return Response.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  let job: ParsedWebhookJob | { ignored: true };
  try {
    job = parseWebhookJob(payload);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : 'Invalid webhook payload' },
      { status: 400 },
    );
  }

  if ('ignored' in job) {
    return Response.json({ ignored: true, reason: 'action' }, { status: 200 });
  }

  const apiBaseUrl = env.GITHUB_API_URL?.trim() || undefined;
  const fetchFn = deps?.fetchFn;
  const createInteraction = deps?.createInteraction;

  // Never destructure ctx — preserves runtime receiver binding.
  ctx.waitUntil(
    (async () => {
      const startedAt = Date.now();
      let step = 'jwt';
      try {
        const appJwt = createAppJwt(appId, privateKey);
        step = 'installation_token';
        const installationToken = await createInstallationToken(job.installationId, appJwt, {
          apiBaseUrl,
          fetchFn,
        });
        log({
          event: 'diffhound.step',
          step: 'installation_token_ok',
          elapsedMs: Date.now() - startedAt,
          pullNumber: job.pullNumber,
          provider: providerConfig.provider,
          model: providerConfig.model,
        });
        const client = createGitHubClient({
          token: installationToken,
          owner: job.owner,
          repo: job.repo,
          apiBaseUrl,
          fetchFn,
        });

        step = 'review_pull_request';
        const result = await reviewPullRequest({
          client,
          pullNumber: job.pullNumber,
          headSha: job.headSha,
          prBody: job.prBody,
          provider: providerConfig.provider,
          apiKey: providerConfig.apiKey,
          model: providerConfig.model,
          baseUrl: providerConfig.baseUrl,
          thinkingLevel: providerConfig.thinkingLevel,
          timeoutMs,
          maxFiles: DEFAULT_BUDGET.maxFiles,
          maxChangedLines: DEFAULT_BUDGET.maxChangedLines,
          maxInputTokens: DEFAULT_BUDGET.maxInputTokens,
          minConfidence: DEFAULT_MIN_CONFIDENCE,
          createInteraction,
          fetchFn,
        });

        log({
          event: 'diffhound.review_complete',
          owner: job.owner,
          repo: job.repo,
          pullNumber: job.pullNumber,
          headSha: job.headSha,
          action: job.action,
          provider: result.provider,
          model: providerConfig.model,
          thinkingLevel: providerConfig.thinkingLevel,
          durationMs: Date.now() - startedAt,
          timingsMs: result.timingsMs,
          skipped: result.skipped,
          commentAction: result.commentAction,
          inlineCount: result.inlineCount,
          fallbackCount: result.fallbackCount,
          findingCount: result.findingCount,
          includedFiles: result.includedFiles,
          skippedFiles: result.skippedFiles,
          linkedIssues: result.linkedIssueNumbers.length,
          issueChecks: result.issueChecks.length,
        });
      } catch (err) {
        logError({
          event: 'diffhound.review_error',
          step,
          owner: job.owner,
          repo: job.repo,
          pullNumber: job.pullNumber,
          headSha: job.headSha,
          durationMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })(),
  );

  return Response.json(
    { accepted: true, pullNumber: job.pullNumber, headSha: job.headSha },
    { status: 202 },
  );
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContext,
  ): Promise<Response> {
    return handleWorkerRequest(request, env, ctx);
  },
};
