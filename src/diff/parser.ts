export type DiffLineType = 'context' | 'add' | 'delete';

export interface DiffLine {
  type: DiffLineType;
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface DiffFile {
  oldPath: string;
  newPath: string;
  status: DiffFileStatus;
  isBinary: boolean;
  hunks: DiffHunk[];
  addedLines: number;
  deletedLines: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\t/g, '\t');
  }
  return trimmed;
}

function stripDiffPrefix(rawPath: string): string {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === '/dev/null') return unquoted;
  if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) {
    return unquoted.slice(2);
  }
  return unquoted;
}

function parseDiffGitHeader(line: string): { oldPath: string; newPath: string } {
  const rest = line.slice('diff --git '.length);
  // Handle quoted paths like "a/foo bar.ts" "b/foo bar.ts"
  if (rest.startsWith('"')) {
    const firstEnd = rest.indexOf('"', 1);
    if (firstEnd !== -1) {
      const first = rest.slice(0, firstEnd + 1);
      const second = rest.slice(firstEnd + 1).trim();
      return {
        oldPath: stripDiffPrefix(first),
        newPath: stripDiffPrefix(second),
      };
    }
  }
  const match = rest.match(/^a\/(.+?) b\/(.+)$/);
  if (match && match[1] !== undefined && match[2] !== undefined) {
    return { oldPath: match[1], newPath: match[2] };
  }
  const parts = rest.split(/\s+/);
  return {
    oldPath: stripDiffPrefix(parts[0] ?? ''),
    newPath: stripDiffPrefix(parts[1] ?? parts[0] ?? ''),
  };
}

export function parseUnifiedDiff(rawDiff: string): DiffFile[] {
  const normalized = rawDiff.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.trim().length === 0) {
    return [];
  }

  const lines = normalized.split('\n');
  const files: DiffFile[] = [];

  let currentFile: DiffFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const finalizeFile = (): void => {
    if (currentFile) {
      files.push(currentFile);
      currentFile = null;
      currentHunk = null;
    }
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      finalizeFile();
      const { oldPath, newPath } = parseDiffGitHeader(line);
      currentFile = {
        oldPath,
        newPath,
        status: 'modified',
        isBinary: false,
        hunks: [],
        addedLines: 0,
        deletedLines: 0,
      };
      continue;
    }

    if (!currentFile) {
      continue;
    }

    if (!currentHunk) {
      if (line.startsWith('new file mode ')) {
        currentFile.status = 'added';
        continue;
      }
      if (line.startsWith('deleted file mode ')) {
        currentFile.status = 'deleted';
        continue;
      }
      if (line.startsWith('rename from ')) {
        currentFile.status = 'renamed';
        currentFile.oldPath = unquoteGitPath(line.slice('rename from '.length));
        continue;
      }
      if (line.startsWith('rename to ')) {
        currentFile.status = 'renamed';
        currentFile.newPath = unquoteGitPath(line.slice('rename to '.length));
        continue;
      }
      if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
        currentFile.isBinary = true;
        continue;
      }
      if (line === 'GIT binary patch') {
        currentFile.isBinary = true;
        continue;
      }
      if (line.startsWith('--- ')) {
        const pathPart = line.slice(4).trim();
        if (pathPart === '/dev/null') {
          currentFile.status = 'added';
        } else {
          currentFile.oldPath = stripDiffPrefix(pathPart);
        }
        continue;
      }
      if (line.startsWith('+++ ')) {
        const pathPart = line.slice(4).trim();
        if (pathPart === '/dev/null') {
          currentFile.status = 'deleted';
        } else {
          currentFile.newPath = stripDiffPrefix(pathPart);
        }
        continue;
      }
    }

    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1] ?? '0', 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3] ?? '0', 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;

      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      oldLine = oldStart;
      newLine = newStart;
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    if (line === '\\ No newline at end of file') {
      continue;
    }

    const prefix = line[0];
    if (prefix === '+') {
      currentHunk.lines.push({
        type: 'add',
        content: line.slice(1),
        oldLine: null,
        newLine,
      });
      newLine += 1;
      currentFile.addedLines += 1;
    } else if (prefix === '-') {
      currentHunk.lines.push({
        type: 'delete',
        content: line.slice(1),
        oldLine,
        newLine: null,
      });
      oldLine += 1;
      currentFile.deletedLines += 1;
    } else if (prefix === ' ') {
      currentHunk.lines.push({
        type: 'context',
        content: line.slice(1),
        oldLine,
        newLine,
      });
      oldLine += 1;
      newLine += 1;
    } else if (line === '') {
      // Ignore trailing empty line introduced by splitting at final newline.
      continue;
    }
  }

  finalizeFile();
  return files;
}

export function getValidNewLineSet(file: DiffFile): Set<number> {
  const valid = new Set<number>();
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.newLine !== null) {
        valid.add(line.newLine);
      }
    }
  }
  return valid;
}

export function formatAnnotatedDiff(files: DiffFile[]): string {
  const sections: string[] = [];

  for (const file of files) {
    const displayPath = file.status === 'deleted' ? file.oldPath : file.newPath;
    const header =
      file.status === 'renamed'
        ? `=== FILE: ${file.newPath} (renamed from ${file.oldPath}) ===`
        : `=== FILE: ${displayPath} (${file.status}) ===`;

    const body: string[] = [header];
    for (const hunk of file.hunks) {
      body.push(hunk.header);
      for (const line of hunk.lines) {
        if (line.type === 'add') {
          body.push(`[L${line.newLine}] +${line.content}`);
        } else if (line.type === 'delete') {
          body.push(`[DEL:${line.oldLine}] -${line.content}`);
        } else {
          body.push(`[L${line.newLine}]  ${line.content}`);
        }
      }
    }
    sections.push(body.join('\n'));
  }

  return sections.join('\n\n');
}
