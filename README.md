# DiffHound

Minimal, open-source AI code reviewer (Local CLI, GitHub Action, and Self-Hosted Cloudflare Worker GitHub App).

## Setup

```bash
npm install
npm run build
```

Set a Gemini API key (free tier supported via Google AI Studio):

```bash
export GEMINI_API_KEY="your-key"
# PowerShell:
$env:GEMINI_API_KEY = "your-key"
```

Optional model and thinking-level overrides (defaults to `gemini-4-hydrogen` on CLI/Action, `gemini-3.5-flash-lite` on Cloudflare Worker to stay inside the 30s `ctx.waitUntil()` cap, and `gpt-4.1-mini` for OpenAI-compatible mode):

```bash
export DIFFHOUND_MODEL="gemini-4-hydrogen"
export DIFFHOUND_THINKING_LEVEL="low" # minimal | low | medium | high | xhigh
```

### Multi-Provider (OpenAI-Compatible Endpoints)

DiffHound supports any OpenAI-compatible `/chat/completions` API (OpenAI, OpenRouter, DeepSeek, Groq, or local Ollama) with zero extra dependencies:

```bash
# OpenAI / OpenRouter / Groq
export OPENAI_API_KEY="your-key"
node dist/src/cli.js review --staged --provider openai --model gpt-4.1-mini

# Local Ollama (no API key required on loopback)
node dist/src/cli.js review --staged --provider openai --base-url http://localhost:11434/v1 --model qwen2.5-coder
```

Inline GitHub suggestions are deterministically validated against the selected hunk lines: clean replacements render as committable ```` ```suggestion ```` blocks, oversized or boundary-overlapping blocks downgrade to manual code blocks, and no-op or diff-marker leaks are omitted.

## Usage

```bash
# Review unstaged working tree changes
node dist/src/cli.js review

# Review staged changes
node dist/src/cli.js review --staged

# Review commits since a base ref
node dist/src/cli.js review --base main

# Check diff filtering & token budget without calling the API
node dist/src/cli.js review --staged --dry-run
```

## GitHub Action Usage

Add `.github/workflows/diffhound.yml` using the safe `pull_request` event (never execute untrusted fork code under `pull_request_target`):

```yaml
name: DiffHound Review

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - uses: <your-org>/diffhound@main
        with:
          github-token: ${{ github.token }}
          gemini-api-key: ${{ secrets.GEMINI_API_KEY }}
```

- **Fork PRs:** When `GEMINI_API_KEY` is unavailable on a public fork PR, DiffHound logs a notice and exits `0` cleanly without failing CI.
- **No-op Re-runs:** The summary comment stores `<!-- diffhound:sha:<head_sha> -->`. Re-running on the same commit skips both diff fetching and LLM calls.
- **PR-vs-Issue Checks:** When a PR description references same-repo closing keywords (`Closes #12`, `Fixes #34`, `Resolves #56` — up to 3 issues, truncated to 2,000 chars each), DiffHound fetches those issues and evaluates whether the diff satisfies their requirements in the same single LLM pass under `### Linked Issue Checks`. Issue text is wrapped in `<untrusted_linked_issues>` delimiters and treated strictly as untrusted data.
- **Zero Extra Dependencies:** Uses Node's built-in `fetch` against the GitHub REST API and runs `npm ci` + `tsc` inside `${{ github.action_path }}` (never the target repository).

## Self-Hosted GitHub App (Cloudflare Workers — $0 Free Tier)

Install DiffHound once across your repositories with zero workflow files in any repo. Uses the Cloudflare Workers Free plan with zero databases, KV, D1, R2, or Queues.

1. **Create a GitHub App** (**Settings → Developer settings → GitHub Apps → New GitHub App**):
   - **Webhook URL:** `https://<your-worker>.workers.dev/webhooks/github`
   - **Webhook secret:** generate a strong random secret
   - **Permissions:**
     - Repository **Contents**: `Read-only`
     - Repository **Pull requests**: `Read and write`
     - Repository **Issues**: `Read and write`
   - **Subscribe to events:** `Pull request`
   - Generate and download a **Private key** (`.pem`) and note the **App ID**.
2. **Configure the 4 Wrangler secrets** (never commit secrets to config or source):
   ```bash
   npx wrangler secret put GITHUB_APP_ID
   npx wrangler secret put GITHUB_APP_PRIVATE_KEY
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   npx wrangler secret put GEMINI_API_KEY
   ```
3. **Deploy the Worker** (uses `npx` — `wrangler` is intentionally not bundled in `package.json`):
   ```bash
   npx wrangler deploy
   ```
4. **Install the App** on your GitHub account or selected repositories.

> **Public-repo quota warning:** Installing the self-hosted App with your owner `GEMINI_API_KEY` on **public** repositories allows external fork PRs to consume your API quota. Restrict installation to private or trusted repositories unless you accept public quota usage.
>
> **Workers Free plan limits:** Background reviews run inside `ctx.waitUntil()` (30s wall-clock cap, with a default `24000ms` LLM timeout via `DIFFHOUND_TIMEOUT_MS`) and the Free plan's `10ms` CPU limit per invocation. Both `gemini-4-hydrogen` (`low`) and `gemini-3.8-flash` (`low`) exceeded the 30s `waitUntil()` cap on live multi-file PRs, so the Worker defaults to `gemini-3.5-flash-lite` (while CLI and GitHub Action default to `gemini-4-hydrogen` with optional `--thinking-level` / `DIFFHOUND_THINKING_LEVEL`). Parsed RSA keys and SDK clients are cached across warm isolates. Set `DIFFHOUND_PROVIDER=openai` with `OPENAI_API_KEY` (and optional `DIFFHOUND_BASE_URL`) to use an OpenAI-compatible provider on Workers. Verify live latency on your target PR size before relying on unattended reviews.

## Default Resource Caps

- `maxFiles`: `10`
- `maxChangedLines`: `500`
- `maxInputTokens`: `12000` (estimated at `ceil(chars / 4)`)
- `maxOutputTokens`: `2048`
- `maxFindings`: `10`
- `minConfidence`: `0.7`

## License

MIT
