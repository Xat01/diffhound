export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
export const MAX_DIFF_BYTES = 10 * 1024 * 1024;
export const MAX_COMMENT_PAGES = 5;
const COMMENTS_PER_PAGE = 100;

export interface IssueComment {
  id: number;
  body: string;
}

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  isPullRequest: boolean;
}

export interface InlineReviewComment {
  path: string;
  line: number;
  side: 'RIGHT';
  start_line?: number;
  start_side?: 'RIGHT';
  body: string;
}

export interface PullRequestReviewPayload {
  commit_id: string;
  event: 'COMMENT';
  body?: string;
  comments: InlineReviewComment[];
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface GitHubClientOptions {
  token: string;
  owner: string;
  repo: string;
  apiBaseUrl?: string;
  fetchFn?: FetchFn;
  maxDiffBytes?: number;
}

export interface GitHubClient {
  getPullRequestDiff(pullNumber: number): Promise<string>;
  getIssue?(issueNumber: number): Promise<GitHubIssue | null>;
  listIssueComments(pullNumber: number): Promise<IssueComment[]>;
  createIssueComment(pullNumber: number, body: string): Promise<IssueComment>;
  updateIssueComment(commentId: number, body: string): Promise<IssueComment>;
  createPullRequestReview(pullNumber: number, payload: PullRequestReviewPayload): Promise<void>;
}

export async function readStreamWithByteLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (body === null) {
    return new Uint8Array(new ArrayBuffer(0));
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value.byteLength === 0) {
        continue;
      }
      if (totalBytes + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${label} exceeds max allowed size (> ${maxBytes} bytes).`);
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(new ArrayBuffer(totalBytes));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function buildHeaders(token: string, accept: string, hasJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'diffhound',
  };
  if (hasJsonBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

async function ensureOk(res: Response, context: string): Promise<void> {
  if (res.ok) return;
  let detail = '';
  try {
    detail = (await res.text()).trim().slice(0, 500);
  } catch {
    detail = '';
  }
  const suffix = detail.length > 0 ? `: ${detail}` : '';
  throw new Error(`GitHub API ${context} failed (${res.status} ${res.statusText})${suffix}`);
}

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const baseUrl = (options.apiBaseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, '');
  const fetchFn: FetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  const maxDiffBytes = options.maxDiffBytes ?? MAX_DIFF_BYTES;
  const repoPath = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`;

  return {
    async getPullRequestDiff(pullNumber: number): Promise<string> {
      const url = `${baseUrl}${repoPath}/pulls/${pullNumber}`;
      const res = await fetchFn(url, {
        method: 'GET',
        headers: buildHeaders(options.token, 'application/vnd.github.v3.diff'),
      });
      await ensureOk(res, `GET pull diff #${pullNumber}`);

      const contentLengthHeader = res.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const declaredBytes = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declaredBytes) && declaredBytes > maxDiffBytes) {
          await res.body?.cancel().catch(() => {});
          throw new Error(
            `PR #${pullNumber} diff exceeds max allowed size (${declaredBytes} > ${maxDiffBytes} bytes).`,
          );
        }
      }

      const bytes = await readStreamWithByteLimit(res.body, maxDiffBytes, `PR #${pullNumber} diff`);
      return new TextDecoder('utf-8').decode(bytes);
    },

    async getIssue(issueNumber: number): Promise<GitHubIssue | null> {
      const url = `${baseUrl}${repoPath}/issues/${issueNumber}`;
      const res = await fetchFn(url, {
        method: 'GET',
        headers: buildHeaders(options.token, 'application/vnd.github+json'),
      });
      if (res.status === 404 || res.status === 410) {
        return null;
      }
      await ensureOk(res, `GET issue #${issueNumber}`);
      const data = (await res.json()) as {
        number?: unknown;
        title?: unknown;
        body?: unknown;
        state?: unknown;
        pull_request?: unknown;
      };
      if (typeof data.number !== 'number' || typeof data.title !== 'string') {
        throw new Error(`GitHub API GET issue #${issueNumber} returned invalid payload.`);
      }
      return {
        number: data.number,
        title: data.title,
        body: typeof data.body === 'string' ? data.body : '',
        state: typeof data.state === 'string' ? data.state : 'open',
        isPullRequest: Boolean(data.pull_request),
      };
    },

    async listIssueComments(pullNumber: number): Promise<IssueComment[]> {
      const collected: IssueComment[] = [];

      for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
        const url = `${baseUrl}${repoPath}/issues/${pullNumber}/comments?per_page=${COMMENTS_PER_PAGE}&page=${page}`;
        const res = await fetchFn(url, {
          method: 'GET',
          headers: buildHeaders(options.token, 'application/vnd.github+json'),
        });
        await ensureOk(res, `GET issue comments #${pullNumber} page ${page}`);

        const batch = (await res.json()) as IssueComment[];
        for (const item of batch) {
          if (typeof item.id === 'number' && typeof item.body === 'string') {
            collected.push({ id: item.id, body: item.body });
          }
        }

        if (batch.length < COMMENTS_PER_PAGE) {
          break;
        }
      }

      return collected;
    },

    async createIssueComment(pullNumber: number, body: string): Promise<IssueComment> {
      const url = `${baseUrl}${repoPath}/issues/${pullNumber}/comments`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: buildHeaders(options.token, 'application/vnd.github+json', true),
        body: JSON.stringify({ body }),
      });
      await ensureOk(res, `POST issue comment #${pullNumber}`);
      const data = (await res.json()) as IssueComment;
      return { id: data.id, body: data.body };
    },

    async updateIssueComment(commentId: number, body: string): Promise<IssueComment> {
      const url = `${baseUrl}${repoPath}/issues/comments/${commentId}`;
      const res = await fetchFn(url, {
        method: 'PATCH',
        headers: buildHeaders(options.token, 'application/vnd.github+json', true),
        body: JSON.stringify({ body }),
      });
      await ensureOk(res, `PATCH issue comment ${commentId}`);
      const data = (await res.json()) as IssueComment;
      return { id: data.id, body: data.body };
    },

    async createPullRequestReview(
      pullNumber: number,
      payload: PullRequestReviewPayload,
    ): Promise<void> {
      const url = `${baseUrl}${repoPath}/pulls/${pullNumber}/reviews`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: buildHeaders(options.token, 'application/vnd.github+json', true),
        body: JSON.stringify(payload),
      });
      await ensureOk(res, `POST PR review #${pullNumber}`);
    },
  };
}
