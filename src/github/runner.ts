import { filterAndBudgetDiff } from '../diff/filter.js';
import { parseUnifiedDiff } from '../diff/parser.js';
import type { CreateInteractionFn, ThinkingLevel } from '../review/gemini.js';
import { reviewDiff, type ProviderName } from '../review/provider.js';
import type { IssueRequirementCheck } from '../review/schema.js';
import type { FetchFn, GitHubClient } from './api.js';
import {
  extractLinkedIssueNumbers,
  truncateIssueBody,
  type LinkedIssueContext,
} from './issues.js';
import { mapFindingsToGitHubReview } from './mapper.js';
import {
  extractLastReviewedSha,
  findSummaryComment,
  renderSummaryComment,
} from './summary.js';

export interface ReviewPullRequestOptions {
  client: GitHubClient;
  pullNumber: number;
  headSha: string;
  prBody?: string;
  provider?: ProviderName;
  apiKey?: string;
  model: string;
  baseUrl?: string;
  thinkingLevel?: ThinkingLevel;
  timeoutMs?: number;
  maxFiles: number;
  maxChangedLines: number;
  maxInputTokens: number;
  minConfidence: number;
  createInteraction?: CreateInteractionFn;
  fetchFn?: FetchFn;
}

export interface ReviewStageTimingsMs {
  commentsMs: number;
  diffMs: number;
  budgetMs: number;
  issuesMs: number;
  llmMs: number;
  publishMs: number;
}

export interface ReviewPullRequestResult {
  skipped: boolean;
  reason?: 'already-reviewed';
  provider: ProviderName;
  commentId?: number;
  commentAction?: 'created' | 'updated';
  inlineCount: number;
  fallbackCount: number;
  findingCount: number;
  includedFiles: number;
  skippedFiles: number;
  linkedIssueNumbers: number[];
  issueChecks: IssueRequirementCheck[];
  timingsMs: ReviewStageTimingsMs;
}

export async function reviewPullRequest(
  options: ReviewPullRequestOptions,
): Promise<ReviewPullRequestResult> {
  const provider: ProviderName = options.provider ?? 'gemini';

  const commentsStart = Date.now();
  const comments = await options.client.listIssueComments(options.pullNumber);
  const commentsMs = Date.now() - commentsStart;
  const existing = findSummaryComment(comments);

  if (existing && extractLastReviewedSha(existing.body) === options.headSha) {
    return {
      skipped: true,
      reason: 'already-reviewed',
      provider,
      commentId: existing.id,
      inlineCount: 0,
      fallbackCount: 0,
      findingCount: 0,
      includedFiles: 0,
      skippedFiles: 0,
      linkedIssueNumbers: [],
      issueChecks: [],
      timingsMs: { commentsMs, diffMs: 0, budgetMs: 0, issuesMs: 0, llmMs: 0, publishMs: 0 },
    };
  }

  const diffStart = Date.now();
  const rawDiff = await options.client.getPullRequestDiff(options.pullNumber);
  const diffMs = Date.now() - diffStart;

  const budgetStart = Date.now();
  const files = parseUnifiedDiff(rawDiff);
  const budgeted = filterAndBudgetDiff(files, {
    maxFiles: options.maxFiles,
    maxChangedLines: options.maxChangedLines,
    maxInputTokens: options.maxInputTokens,
  });
  const budgetMs = Date.now() - budgetStart;

  let issuesMs = 0;
  const linkedIssues: LinkedIssueContext[] = [];
  const candidateIssueNumbers = extractLinkedIssueNumbers(options.prBody).filter(
    (num) => num !== options.pullNumber,
  );
  if (budgeted.included.length > 0 && candidateIssueNumbers.length > 0 && options.client.getIssue) {
    const issuesStart = Date.now();
    const fetched = await Promise.all(
      candidateIssueNumbers.map((num) => options.client.getIssue!(num).catch(() => null)),
    );
    for (const issue of fetched) {
      if (issue && !issue.isPullRequest) {
        linkedIssues.push({
          number: issue.number,
          title: issue.title,
          body: truncateIssueBody(issue.body),
          state: issue.state,
        });
      }
    }
    issuesMs = Date.now() - issuesStart;
  }

  const llmStart = Date.now();
  const reviewOutput =
    budgeted.included.length > 0
      ? await reviewDiff(budgeted.included, {
          provider,
          apiKey: options.apiKey,
          model: options.model,
          baseUrl: options.baseUrl,
          thinkingLevel: options.thinkingLevel,
          minConfidence: options.minConfidence,
          annotatedDiff: budgeted.annotatedDiff,
          linkedIssues,
          timeoutMs: options.timeoutMs,
          createInteraction: options.createInteraction,
          fetchFn: options.fetchFn,
        })
      : { provider, model: options.model, findings: [], rawFindingCount: 0, issueChecks: [] };
  const findings = reviewOutput.findings;
  const issueChecks = reviewOutput.issueChecks ?? [];
  const llmMs = Date.now() - llmStart;

  const publishStart = Date.now();
  const mapped = mapFindingsToGitHubReview(findings, budgeted.included);

  if (mapped.inlineComments.length > 0) {
    await options.client.createPullRequestReview(options.pullNumber, {
      commit_id: options.headSha,
      event: 'COMMENT',
      comments: mapped.inlineComments,
    });
  }

  const summaryBody = renderSummaryComment({
    headSha: options.headSha,
    provider,
    model: options.model,
    budgeted,
    findings,
    inlineCount: mapped.inlineComments.length,
    fallbackFindings: mapped.fallbackFindings,
    issueChecks,
  });

  const linkedIssueNumbers = linkedIssues.map((issue) => issue.number);

  if (existing) {
    await options.client.updateIssueComment(existing.id, summaryBody);
    const publishMs = Date.now() - publishStart;
    return {
      skipped: false,
      provider,
      commentId: existing.id,
      commentAction: 'updated',
      inlineCount: mapped.inlineComments.length,
      fallbackCount: mapped.fallbackFindings.length,
      findingCount: findings.length,
      includedFiles: budgeted.included.length,
      skippedFiles: budgeted.skipped.length,
      linkedIssueNumbers,
      issueChecks,
      timingsMs: { commentsMs, diffMs, budgetMs, issuesMs, llmMs, publishMs },
    };
  }

  const created = await options.client.createIssueComment(options.pullNumber, summaryBody);
  const publishMs = Date.now() - publishStart;
  return {
    skipped: false,
    provider,
    commentId: created.id,
    commentAction: 'created',
    inlineCount: mapped.inlineComments.length,
    fallbackCount: mapped.fallbackFindings.length,
    findingCount: findings.length,
    includedFiles: budgeted.included.length,
      skippedFiles: budgeted.skipped.length,
      linkedIssueNumbers,
      issueChecks,
      timingsMs: { commentsMs, diffMs, budgetMs, issuesMs, llmMs, publishMs },
  };
}
