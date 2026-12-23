#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_BUDGET, filterAndBudgetDiff, type BudgetedDiff } from './diff/filter.js';
import { parseUnifiedDiff } from './diff/parser.js';
import { getGitDiff } from './git.js';
import type { FetchFn } from './github/api.js';
import { DEFAULT_MODEL, type CreateInteractionFn } from './review/gemini.js';
import { DEFAULT_OPENAI_MODEL } from './review/openai.js';
import { resolveProviderConfig, reviewDiff } from './review/provider.js';
import { DEFAULT_MIN_CONFIDENCE, type Finding } from './review/schema.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface CliDeps {
  getDiff?: typeof getGitDiff;
  createInteraction?: CreateInteractionFn;
  fetchFn?: FetchFn;
  io?: CliIo;
}

const HELP_TEXT = [
  'Usage:',
  '  diffhound review [options]',
  '',
  'Options:',
  '  --staged              Review staged changes (git diff --cached)',
  '  --base <ref>          Review commits in <ref>..HEAD',
  '  --dry-run             Parse, filter, and report budget without calling LLM',
  '  --provider <name>     Provider: gemini (default) or openai (OpenAI-compatible)',
  '  --base-url <url>      Base URL for OpenAI-compatible endpoints (e.g. Ollama, OpenRouter)',
  `  --model <name>        Model name (default: ${DEFAULT_MODEL} / ${DEFAULT_OPENAI_MODEL})`,
  '  --thinking-level <l>  Gemini thinking level (minimal|low|medium|high|xhigh)',
  `  --max-files <n>       Max files included (default: ${DEFAULT_BUDGET.maxFiles})`,
  `  --max-lines <n>       Max changed lines included (default: ${DEFAULT_BUDGET.maxChangedLines})`,
  `  --max-tokens <n>      Max estimated input tokens (default: ${DEFAULT_BUDGET.maxInputTokens})`,
  `  --min-confidence <n>  Minimum finding confidence 0..1 (default: ${DEFAULT_MIN_CONFIDENCE})`,
  '  --help                Show this help message',
].join('\n');

function parsePositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number.parseInt(raw, 10);
  if (!Number.isInteger(num) || num <= 0 || String(num) !== raw.trim()) {
    throw new Error(`Invalid ${flag}: "${raw}". Must be a positive integer.`);
  }
  return num;
}

function parseConfidence(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    throw new Error(`Invalid --min-confidence: "${raw}". Must be between 0 and 1.`);
  }
  return num;
}

export function formatBudgetSummary(budgeted: BudgetedDiff): string {
  const lines: string[] = [
    `DiffHound: ${budgeted.included.length} file(s) included, ${budgeted.skipped.length} skipped, ${budgeted.totalChangedLines} changed line(s), ~${budgeted.estimatedTokens} input token(s)${budgeted.truncated ? ' [TRUNCATED]' : ''}`,
  ];
  if (budgeted.skipped.length > 0) {
    lines.push('Skipped:');
    for (const item of budgeted.skipped) {
      lines.push(`  - ${item.path} (${item.reason})`);
    }
  }
  return lines.join('\n');
}

export function formatReviewPlain(findings: Finding[]): string {
  if (findings.length === 0) {
    return 'No findings.';
  }

  const blocks: string[] = [];
  for (const finding of findings) {
    const lineRange =
      finding.startLine === finding.endLine
        ? `${finding.startLine}`
        : `${finding.startLine}-${finding.endLine}`;
    const lines: string[] = [
      `${finding.file}:${lineRange} [${finding.severity}] (confidence: ${finding.confidence.toFixed(2)})`,
      `  ${finding.comment}`,
    ];
    if (finding.suggestion && finding.suggestion.trim().length > 0) {
      lines.push('  Suggestion:');
      for (const sLine of finding.suggestion.replace(/\r\n/g, '\n').split('\n')) {
        lines.push(`    ${sLine}`);
      }
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

export async function runCli(argv: string[], deps?: CliDeps): Promise<number> {
  const io: CliIo = deps?.io ?? {
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
  };
  const readDiff = deps?.getDiff ?? getGitDiff;

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        staged: { type: 'boolean', default: false },
        base: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        provider: { type: 'string' },
        'base-url': { type: 'string' },
        model: { type: 'string' },
        'thinking-level': { type: 'string' },
        'max-files': { type: 'string' },
        'max-lines': { type: 'string' },
        'max-tokens': { type: 'string' },
        'min-confidence': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${message}\n\n${HELP_TEXT}`);
    return 1;
  }

  if (parsed.values.help || argv.length === 0) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const command = parsed.positionals[0];
  if (command !== 'review') {
    io.stderr(`Unknown command "${command ?? ''}".\n\n${HELP_TEXT}`);
    return 1;
  }

  if (parsed.values.staged && parsed.values.base !== undefined) {
    io.stderr('Error: --staged and --base cannot be used together.');
    return 1;
  }

  let maxFiles: number | undefined;
  let maxChangedLines: number | undefined;
  let maxInputTokens: number | undefined;
  let minConfidence: number | undefined;
  try {
    maxFiles = parsePositiveInt(parsed.values['max-files'], '--max-files');
    maxChangedLines = parsePositiveInt(parsed.values['max-lines'], '--max-lines');
    maxInputTokens = parsePositiveInt(parsed.values['max-tokens'], '--max-tokens');
    minConfidence = parseConfidence(parsed.values['min-confidence']);
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let rawDiff: string;
  try {
    const mode = parsed.values.staged
      ? 'staged'
      : parsed.values.base !== undefined
        ? 'range'
        : 'unstaged';
    rawDiff = readDiff({ mode, base: parsed.values.base });
  } catch (err) {
    io.stderr(`Error reading git diff: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const files = parseUnifiedDiff(rawDiff);
  if (files.length === 0) {
    io.stdout('No diff changes found.');
    return 0;
  }

  const budgeted = filterAndBudgetDiff(files, {
    maxFiles,
    maxChangedLines,
    maxInputTokens,
  });

  io.stdout(formatBudgetSummary(budgeted));

  if (parsed.values['dry-run']) {
    return 0;
  }

  if (budgeted.included.length === 0) {
    io.stdout('No reviewable files remain after filtering and budget caps.');
    return 0;
  }

  try {
    const config = resolveProviderConfig({
      provider: parsed.values.provider,
      baseUrl: parsed.values['base-url'],
      model: parsed.values.model,
      thinkingLevel: parsed.values['thinking-level'],
    });
    const result = await reviewDiff(budgeted.included, {
      provider: config.provider,
      apiKey: config.apiKey,
      model: config.model,
      baseUrl: config.baseUrl,
      thinkingLevel: config.thinkingLevel,
      minConfidence,
      annotatedDiff: budgeted.annotatedDiff,
      createInteraction: deps?.createInteraction,
      fetchFn: deps?.fetchFn,
    });
    io.stdout(`Provider: ${result.provider}`);
    io.stdout(`Model: ${result.model}`);
    io.stdout(formatReviewPlain(result.findings));
    return 0;
  } catch (err) {
    io.stderr(`Review failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
