import { formatAnnotatedFile, type DiffFile } from './parser.js';

export interface BudgetConfig {
  maxFiles: number;
  maxChangedLines: number;
  maxInputTokens: number;
}

export const DEFAULT_BUDGET: Readonly<BudgetConfig> = {
  maxFiles: 10,
  maxChangedLines: 500,
  maxInputTokens: 12_000,
};

export type SkipReason =
  | 'binary'
  | 'ignored'
  | 'no-hunks'
  | 'max-files'
  | 'max-changed-lines'
  | 'max-input-tokens';

export interface SkippedFile {
  path: string;
  reason: SkipReason;
}

export interface BudgetedDiff {
  included: DiffFile[];
  skipped: SkippedFile[];
  totalChangedLines: number;
  estimatedTokens: number;
  truncated: boolean;
  annotatedDiff: string;
}

const IGNORED_BASENAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'poetry.lock',
  'uv.lock',
  'gemfile.lock',
  'composer.lock',
  'go.sum',
  'bun.lock',
  'bun.lockb',
]);

const IGNORED_DIR_SEGMENTS = new Set([
  'dist',
  'build',
  'out',
  '.next',
  'node_modules',
  'vendor',
  'coverage',
  '__pycache__',
]);

const IGNORED_EXTENSIONS = [
  '.min.js',
  '.min.css',
  '.map',
  '.snap',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.webp',
  '.woff',
  '.woff2',
  '.pdf',
  '.wasm',
  '.exe',
  '.dll',
  '.zip',
  '.gz',
];

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function isIgnoredPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/');
  const basename = segments[segments.length - 1] ?? '';

  if (IGNORED_BASENAMES.has(basename)) {
    return true;
  }

  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (seg !== undefined && IGNORED_DIR_SEGMENTS.has(seg)) {
      return true;
    }
  }

  for (const ext of IGNORED_EXTENSIONS) {
    if (normalized.endsWith(ext)) {
      return true;
    }
  }

  return false;
}

export function filterAndBudgetDiff(
  files: DiffFile[],
  budgetOverrides?: Partial<BudgetConfig>,
): BudgetedDiff {
  const budget: BudgetConfig = {
    maxFiles: budgetOverrides?.maxFiles ?? DEFAULT_BUDGET.maxFiles,
    maxChangedLines: budgetOverrides?.maxChangedLines ?? DEFAULT_BUDGET.maxChangedLines,
    maxInputTokens: budgetOverrides?.maxInputTokens ?? DEFAULT_BUDGET.maxInputTokens,
  };

  const included: DiffFile[] = [];
  const includedSections: string[] = [];
  const skipped: SkippedFile[] = [];
  let totalChangedLines = 0;
  let totalChars = 0;
  let estimatedTokens = 0;
  let truncated = false;

  for (const file of files) {
    const targetPath = file.status === 'deleted' ? file.oldPath : file.newPath;

    if (file.isBinary) {
      skipped.push({ path: targetPath, reason: 'binary' });
      continue;
    }

    if (isIgnoredPath(targetPath)) {
      skipped.push({ path: targetPath, reason: 'ignored' });
      continue;
    }

    if (file.hunks.length === 0) {
      skipped.push({ path: targetPath, reason: 'no-hunks' });
      continue;
    }

    if (included.length >= budget.maxFiles) {
      skipped.push({ path: targetPath, reason: 'max-files' });
      truncated = true;
      continue;
    }

    const fileChangedLines = file.addedLines + file.deletedLines;
    if (totalChangedLines + fileChangedLines > budget.maxChangedLines) {
      skipped.push({ path: targetPath, reason: 'max-changed-lines' });
      truncated = true;
      continue;
    }

    const section = formatAnnotatedFile(file);
    const candidateChars = totalChars + (includedSections.length > 0 ? 2 : 0) + section.length;
    const candidateTokens = Math.ceil(candidateChars / 4);
    if (candidateTokens > budget.maxInputTokens) {
      skipped.push({ path: targetPath, reason: 'max-input-tokens' });
      truncated = true;
      continue;
    }

    included.push(file);
    includedSections.push(section);
    totalChangedLines += fileChangedLines;
    totalChars = candidateChars;
    estimatedTokens = candidateTokens;
  }

  return {
    included,
    skipped,
    totalChangedLines,
    estimatedTokens,
    truncated,
    annotatedDiff: includedSections.join('\n\n'),
  };
}
