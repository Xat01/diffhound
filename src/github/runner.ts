import { filterAndBudgetDiff } from '../diff/filter.js';
import { parseUnifiedDiff } from '../diff/parser.js';
import { reviewDiffWithGemini, type CreateInteractionFn } from '../review/gemini.js';
import type { GitHubClient } from './api.js';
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
  apiKey: string;
  model: string;
  maxFiles: number;
  maxChangedLines: number;
  maxInputTokens: number;
  minConfidence: number;
  createInteraction?: CreateInteractionFn;
}

export interface ReviewPullRequestResult {
  skipped: boolean;
  reason?: 'already-reviewed';
  commentId?: number;
  commentAction?: 'created' | 'updated';
  inlineCount: number;
  fallbackCount: number;
  findingCount: number;
  includedFiles: number;
  skippedFiles: number;
}

export async function reviewPullRequest(
  options: ReviewPullRequestOptions,
): Promise<ReviewPullRequestResult> {
  const comments = await options.client.listIssueComments(options.pullNumber);
  const existing = findSummaryComment(comments);

  if (existing && extractLastReviewedSha(existing.body) === options.headSha) {
    return {
      skipped: true,
      reason: 'already-reviewed',
      commentId: existing.id,
      inlineCount: 0,
      fallbackCount: 0,
      findingCount: 0,
      includedFiles: 0,
      skippedFiles: 0,
    };
  }

  const rawDiff = await options.client.getPullRequestDiff(options.pullNumber);
  const files = parseUnifiedDiff(rawDiff);
  const budgeted = filterAndBudgetDiff(files, {
    maxFiles: options.maxFiles,
    maxChangedLines: options.maxChangedLines,
    maxInputTokens: options.maxInputTokens,
  });

  const findings =
    budgeted.included.length > 0
      ? (
          await reviewDiffWithGemini(budgeted.included, {
            apiKey: options.apiKey,
            model: options.model,
            minConfidence: options.minConfidence,
            createInteraction: options.createInteraction,
          })
        ).findings
      : [];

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
    model: options.model,
    budgeted,
    findings,
    inlineCount: mapped.inlineComments.length,
    fallbackFindings: mapped.fallbackFindings,
  });

  if (existing) {
    await options.client.updateIssueComment(existing.id, summaryBody);
    return {
      skipped: false,
      commentId: existing.id,
      commentAction: 'updated',
      inlineCount: mapped.inlineComments.length,
      fallbackCount: mapped.fallbackFindings.length,
      findingCount: findings.length,
      includedFiles: budgeted.included.length,
      skippedFiles: budgeted.skipped.length,
    };
  }

  const created = await options.client.createIssueComment(options.pullNumber, summaryBody);
  return {
    skipped: false,
    commentId: created.id,
    commentAction: 'created',
    inlineCount: mapped.inlineComments.length,
    fallbackCount: mapped.fallbackFindings.length,
    findingCount: findings.length,
    includedFiles: budgeted.included.length,
    skippedFiles: budgeted.skipped.length,
  };
}
