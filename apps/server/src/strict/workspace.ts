import fs from 'node:fs';
import path from 'node:path';
import { execa } from 'execa';
import { z } from 'zod';

// The model has no terminal. All paths and changes stay in an isolated task worktree.
// Use forward slashes on every OS and reject NTFS devices, ADS, aliases and link traversal.
const reserved = /^(?:\.{1,2}|\.git(?:modules|attributes)?|\.t3|\.codex|\.claude|\.ssh|\.aws|\.gnupg|\.mcp\.json|\.npmrc|\.netrc|\.env(?:\..*)?|strict-agents\.json|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:key|pem|pfx|p12))$/i;
function allowed(file: string) {
  return file.length > 0 && file.length <= 1024 && file.split('/').every((part) =>
    part && !/[. ]$|[\\:<>?"*|\x00-\x1f~]/.test(part) && !reserved.test(part));
}
const name = z.string().refine(allowed);
const text = z.string().max(128_000).refine((s) => !s.includes('\0'));
const offset = z.number().int().min(0).max(10_000_000).optional();
export const fileActions = [
  z.strictObject({ action: z.literal('list'), contains: z.string().max(256).optional(), offset }),
  z.strictObject({ action: z.literal('read'), path: name, offset }),
  z.strictObject({ action: z.literal('diff'), offset }),
  z.strictObject({ action: z.literal('replace'), path: name, before: text.min(1), after: text }),
  z.strictObject({ action: z.literal('create'), path: name, content: text }),
  z.strictObject({ action: z.literal('delete'), path: name }),
] as const;
export type FileAction = z.infer<typeof fileActions[number]>;
export type Workspace = {
  action: (a: FileAction) => string;
  finish: () => Promise<void>;
};

export class StrictError extends Error {}
const maxFile = 512 * 1024;
const maxOutput = 16_000;
function page(text: string, offset = 0) {
  const next = offset + maxOutput;
  return text.slice(offset, next) + (text.length > next ? `\n[continued at offset ${next}]` : '');
}

function safePath(root: string, file: string, allowMissing: boolean) {
  if (!allowed(file)) throw new StrictError('Invalid worktree path.');
  let current = root;
  const parts = file.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat && allowMissing) continue;
    const leaf = index === parts.length - 1;
    if (!stat || stat.isSymbolicLink() || (leaf ? !stat.isFile() || stat.nlink !== 1 || stat.size > maxFile : !stat.isDirectory())) {
      throw new StrictError('Only small, regular text files in the task worktree are accessible.');
    }
  }
  return current;
}

export function sameDirectory(a: string, b: string) {
  return path.relative(fs.realpathSync.native(a), fs.realpathSync.native(b)) === '';
}

interface Worktree {
  project: string;
  root: string;
  branch: string;
  base: string;
  readOnly: boolean;
  title: string;
  signal: AbortSignal;
}

export async function openWorkspace({ project, root, branch, base, readOnly, title, signal }: Worktree): Promise<Workspace> {
  // Constants and server-owned branch names only. Never interpret a model reply as a git command.
  async function git(cwd: string, ...args: string[]) {
    signal.throwIfAborted();
    const result = await execa('git', [
      '--no-optional-locks', '--literal-pathspecs', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
      '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'core.pager=cat', ...args,
    ], { cwd, windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024, cancelSignal: signal,
      env: { GIT_TERMINAL_PROMPT: '0', GIT_DIR: undefined, GIT_INDEX_FILE: undefined, GIT_WORK_TREE: undefined } });
    return result.stdout;
  }
  const command = (...args: string[]) => git(root, ...args);
  root = fs.realpathSync.native(root);
  if (sameDirectory(root, project) || !sameDirectory(root, await command('rev-parse', '--show-toplevel')) ||
      !sameDirectory(await command('rev-parse', '--path-format=absolute', '--git-common-dir'),
        await git(project, 'rev-parse', '--path-format=absolute', '--git-common-dir')) ||
      !base || base.startsWith('-') || branch === base) {
    throw new StrictError('Strict mode requires a dedicated task worktree in the board repository.');
  }
  await command('check-ref-format', '--branch', base);
  const head = await command('rev-parse', 'HEAD');
  const assertClean = async () => {
    if (await command('symbolic-ref', '--short', 'HEAD') !== branch || await command('rev-parse', 'HEAD') !== head ||
        await command('status', '--porcelain', '--untracked-files=all')) {
      throw new StrictError('The task worktree changed or contains uncommitted files. Check its branch and changes before resuming.');
    }
  };
  await assertClean();
  const tracked = new Set((await command('ls-files', '-z')).split('\0').filter(allowed));
  // Check both ends of renames, including deleted files. Never expose a protected path
  // via a diff or let a reviewer approve a silently filtered subset of the changes.
  const comparison = await command('merge-base', base, head);
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
  const changed = await command(...diffArgs, '--name-only', '-z', comparison, head, '--');
  if (changed.split('\0').some((file) => file && !allowed(file))) {
    throw new StrictError('The task diff includes protected paths. Inspect these changes outside strict mode.');
  }
  const diff = await command(...diffArgs, comparison, head, '--');
  const edits = new Map<string, { original: string | null; content: string | null }>();
  const read = (file: string) => {
    if (!tracked.has(file)) throw new StrictError('Only files in the worktree index can be opened.');
    const buf = fs.readFileSync(safePath(root, file, false));
    if (buf.includes(0) || !buf.equals(Buffer.from(buf.toString('utf8')))) throw new StrictError('Only UTF-8 text files are supported.');
    return buf.toString('utf8');
  };
  const current = (file: string) => {
    const edit = edits.get(file);
    if (edit?.content === null) throw new StrictError('This file has been removed.');
    return edit?.content ?? read(file);
  };
  const opened = new Set<string>();

  function action(a: FileAction) {
    signal.throwIfAborted();
    if (a.action === 'list') {
      const files = [...new Set([...tracked, ...edits.keys()])].filter((p) => edits.get(p)?.content !== null && p.includes(a.contains ?? ''));
      return page(files.join('\n'), a.offset);
    }
    if (a.action === 'diff') return page(diff + '\nPending paths: ' + [...edits.keys()].join(', '), a.offset);
    if (a.action === 'read') {
      const content = current(a.path);
      opened.add(a.path);
      return page(content, a.offset);
    }
    if (readOnly) throw new StrictError('Review is read-only.');
    if (edits.size >= 100 && !edits.has(a.path)) throw new StrictError('Too many modified files for one strict turn.');
    if (a.action === 'create') {
      if (tracked.has(a.path) || edits.has(a.path) || fs.existsSync(safePath(root, a.path, true))) {
        throw new StrictError('The target already exists.');
      }
      const key = a.path.toLowerCase();
      for (const other of edits.keys()) {
        const existing = other.toLowerCase();
        if (existing === key || key.startsWith(existing + '/') || existing.startsWith(key + '/')) {
          throw new StrictError('The target conflicts with another edited path.');
        }
      }
      edits.set(a.path, { original: null, content: a.content });
    } else {
      if (!opened.has(a.path)) throw new StrictError('Read a file before changing it.');
      const body = current(a.path);
      const original = edits.get(a.path)?.original;
      let content: string | null = null;
      if (a.action === 'replace') {
        const start = body.indexOf(a.before);
        if (start < 0 || body.indexOf(a.before, start + 1) >= 0) throw new StrictError('The text to replace must match exactly once.');
        content = body.slice(0, start) + a.after + body.slice(start + a.before.length);
        if (Buffer.byteLength(content) > maxFile) throw new StrictError('The edited file is too large.');
      }
      const prior = original === undefined ? body : original;
      if (prior === content) edits.delete(a.path);
      else edits.set(a.path, { original: prior, content });
    }
    return 'Change staged in memory.';
  }

  async function finish() {
    await assertClean();
    if (!edits.size || readOnly) return;
    // Recheck everything before touching disk. A rejected or cancelled model action never reaches here.
    for (const [file, { original }] of edits) {
      if (original === null ? fs.existsSync(safePath(root, file, true)) : read(file) !== original) {
        throw new StrictError('A file changed outside Orchestra. Check the worktree.');
      }
    }
    signal.throwIfAborted();
    for (const [file, { original, content }] of edits) {
      const target = safePath(root, file, original === null);
      if (content === null) fs.unlinkSync(target);
      else {
        if (original === null) fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, { flag: original === null ? 'wx' : 'w' });
      }
    }
    // Stage only the paths the dispatcher wrote. A git failure leaves these changes for inspection.
    const paths = [...edits.keys()];
    try {
      await command('add', '--', ...paths);
      await command('commit', '--only', '-m', title.replace(/[\r\n\0]/g, ' ').slice(0, 150), '--', ...paths);
    } catch {
      throw new StrictError('Could not commit the prepared changes. Inspect the task worktree before resuming.');
    }
  }
  return { action, finish };
}
