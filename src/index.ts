export {
  formatAnnotatedDiff,
  formatAnnotatedFile,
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
  IssueCheckStatusSchema,
  IssueRequirementCheckSchema,
  REVIEW_JSON_SCHEMA,
  REVIEW_WITH_ISSUES_JSON_SCHEMA,
  ReviewResponseSchema,
  SeveritySchema,
  filterValidFindings,
  filterValidIssueChecks,
  type FilterFindingsOptions,
  type Finding,
  type IssueCheckStatus,
  type IssueRequirementCheck,
  type ReviewResponse,
  type Severity,
} from './review/schema.js';

export {
  REVIEW_SYSTEM_INSTRUCTION,
  REVIEW_WITH_ISSUES_SYSTEM_INSTRUCTION,
  buildReviewPrompt,
} from './review/prompt.js';

export {
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MODEL,
  normalizeThinkingLevel,
  reviewDiffWithGemini,
  type CreateInteractionFn,
  type GeminiReviewOptions,
  type InteractionRequest,
  type InteractionResult,
  type ProviderName,
  type ReviewOutput,
  type ThinkingLevel,
} from './review/gemini.js';

export {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  isLoopbackBaseUrl,
  reviewDiffWithOpenAI,
  type OpenAIReviewOptions,
} from './review/openai.js';

export {
  normalizeProviderName,
  resolveProviderConfig,
  reviewDiff,
  type ResolveProviderInput,
  type ResolvedProviderConfig,
  type ReviewDiffOptions,
} from './review/provider.js';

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
  type GitHubIssue,
  type InlineReviewComment,
  type IssueComment,
  type PullRequestReviewPayload,
} from './github/api.js';

export {
  MAX_ISSUE_BODY_CHARS,
  MAX_LINKED_ISSUES,
  extractLinkedIssueNumbers,
  formatLinkedIssuesBlock,
  truncateIssueBody,
  type LinkedIssueContext,
} from './github/issues.js';

export {
  reviewPullRequest,
  type ReviewPullRequestOptions,
  type ReviewPullRequestResult,
  type ReviewStageTimingsMs,
} from './github/runner.js';

export {
  formatInlineCommentBody,
  isContiguousInSingleHunk,
  mapFindingsToGitHubReview,
  validateSuggestionForRange,
  type MappedReview,
  type SuggestionValidationResult,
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
  DEFAULT_WORKER_GEMINI_MODEL,
  DEFAULT_WORKER_LLM_TIMEOUT_MS,
  MAX_WEBHOOK_BYTES,
  handleWorkerRequest,
  type WorkerDeps,
  type WorkerEnv,
  type WorkerExecutionContext,
} from './worker/index.js';
