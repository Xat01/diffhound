export {
  formatAnnotatedDiff,
  getValidNewLineSet,
  parseUnifiedDiff,
  type DiffFile,
  type DiffFileStatus,
  type DiffHunk,
  type DiffLine,
  type DiffLineType,
} from './diff/parser.js';

export {
  DEFAULT_BUDGET,
  estimateTokens,
  filterAndBudgetDiff,
  isIgnoredPath,
  type BudgetConfig,
  type BudgetedDiff,
  type SkipReason,
  type SkippedFile,
} from './diff/filter.js';

export {
  DEFAULT_MAX_FINDINGS,
  DEFAULT_MIN_CONFIDENCE,
  FindingSchema,
  REVIEW_JSON_SCHEMA,
  ReviewResponseSchema,
  SeveritySchema,
  filterValidFindings,
  type FilterFindingsOptions,
  type Finding,
  type ReviewResponse,
  type Severity,
} from './review/schema.js';

export { REVIEW_SYSTEM_INSTRUCTION, buildReviewPrompt } from './review/prompt.js';

export {
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MODEL,
  reviewDiffWithGemini,
  type CreateInteractionFn,
  type GeminiReviewOptions,
  type InteractionRequest,
  type InteractionResult,
  type ReviewOutput,
} from './review/gemini.js';

export { getGitDiff, type GitDiffMode, type GitDiffOptions } from './git.js';

export {
  DEFAULT_GITHUB_API_URL,
  MAX_COMMENT_PAGES,
  MAX_DIFF_BYTES,
  createGitHubClient,
  readStreamWithByteLimit,
  type FetchFn,
  type GitHubClient,
  type GitHubClientOptions,
  type InlineReviewComment,
  type IssueComment,
  type PullRequestReviewPayload,
} from './github/api.js';

export {
  reviewPullRequest,
  type ReviewPullRequestOptions,
  type ReviewPullRequestResult,
} from './github/runner.js';

export {
  formatInlineCommentBody,
  isContiguousInSingleHunk,
  mapFindingsToGitHubReview,
  type MappedReview,
} from './github/mapper.js';

export {
  SUMMARY_MARKER,
  extractLastReviewedSha,
  findSummaryComment,
  renderSummaryComment,
  type SummaryInput,
} from './github/summary.js';

export {
  parsePullRequestEvent,
  runGitHubAction,
  type ActionDeps,
  type ActionIo,
  type PullRequestEventContext,
} from './github/action.js';

export {
  createAppJwt,
  createInstallationToken,
  verifyWebhookSignature,
  type CreateInstallationTokenOptions,
} from './worker/auth.js';

export {
  MAX_WEBHOOK_BYTES,
  handleWorkerRequest,
  type WorkerDeps,
  type WorkerEnv,
  type WorkerExecutionContext,
} from './worker/index.js';
