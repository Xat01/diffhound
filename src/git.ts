import { execFileSync } from 'node:child_process';

export type GitDiffMode = 'unstaged' | 'staged' | 'range';

export interface GitDiffOptions {
  mode: GitDiffMode;
  base?: string;
  cwd?: string;
}

const MAX_DIFF_BUFFER_BYTES = 10 * 1024 * 1024;

export function getGitDiff(options: GitDiffOptions): string {
  const args = ['diff', '--unified=3', '--no-color'];

  if (options.mode === 'staged') {
    args.push('--cached');
  } else if (options.mode === 'range') {
    const base = options.base?.trim() ?? '';
    if (base.length === 0) {
      throw new Error('Missing --base ref for range diff.');
    }
    if (base.startsWith('-')) {
      throw new Error(`Invalid base ref "${base}": must not start with "-".`);
    }
    args.push(`${base}..HEAD`);
  }

  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: MAX_DIFF_BUFFER_BYTES,
    cwd: options.cwd,
  });
}
