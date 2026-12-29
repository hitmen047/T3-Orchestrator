import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { fileActions, openWorkspace } from '../src/strict/workspace.ts';
import { gitRepo } from './harness.ts';

const parse = z.discriminatedUnion('action', fileActions);
const invalid = [
  '../a', '/a', 'C:/a', 'foo\\file', 'foo//bar', 'sub/./file', '.git/config', 'a/.gitmodules',
  '.env.local', 'sub/.ENV', 'a/.codex/auth.json', '.claude/settings.json', 'a/strict-agents.json',
  'NUL.txt', 'a/COM1', 'a/dir./file', 'a/file:ads', 'a/file ', '.ssh/id_rsa', 'cert.pem', 'a/SHORT~1',
];
it('disallows sensitive files, absolute names and platform-specific path aliases for all operations', () => {
  for (const file of invalid) {
    expect(parse.safeParse({ action: 'read', path: file }).success, file).toBe(false);
    expect(parse.safeParse({ action: 'create', path: file, content: 'bad' }).success, file).toBe(false);
  }
  expect(parse.safeParse({ action: 'create', path: 'ok', content: 'bad\0text' }).success).toBe(false);
  expect(parse.safeParse({ action: 'read', path: 'текст/тест.txt' }).success).toBe(true);
});

let project: string;
let root: string;
const git = (...args: string[]) => execa('git', ['-C', root, ...args]);
const open = (readOnly = false, dir = root) => openWorkspace({
  project, root: dir, branch: 'feature', base: 'main', title: 'Strict tests', readOnly, signal: new AbortController().signal,
});
const file = (name: string) => path.join(root, name);

async function setup() {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-workspace-')));
  onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 2 }));
  project = await gitRepo(path.join(tmp, 'repo'));
  root = path.join(tmp, 'checkout');
  await execa('git', ['-C', project, 'worktree', 'add', '-b', 'feature', root, 'main']);
  await git('config', 'user.name', 'Test');
  await git('config', 'user.email', 'test@example.invalid');
}

it('worktree stages changes only in memory and commits only to the task branch', async () => {
  await setup();
  const work = await open();
  const replace = { action: 'replace' as const, path: 'README.md', before: '# test', after: '# changed' };
  expect(() => work.action(replace)).toThrow(/Read/);
  const original = work.action({ action: 'read', path: 'README.md' });
  expect(() => work.action({ ...replace, before: 't' })).toThrow(/exactly once/);
  work.action(replace);
  work.action({ action: 'create', path: 'docs/новый.md', content: 'Пример\n' });
  expect(() => work.action({ action: 'create', path: 'docs/НОВЫЙ.md', content: 'duplicate' })).toThrow(/conflicts/);
  expect(() => work.action({ action: 'create', path: 'docs', content: 'file' })).toThrow(/conflicts/);
  expect(work.action({ action: 'list', contains: 'новый' })).toBe('docs/новый.md');
  expect(fs.readFileSync(file('README.md'), 'utf8')).toBe(original);
  expect(fs.existsSync(file('docs'))).toBe(false);
  await work.finish();
  expect((await git('status', '--porcelain')).stdout).toBe('');
  expect(fs.readFileSync(file('README.md'), 'utf8')).toContain('changed');
  expect(fs.readFileSync(path.join(project, 'README.md'), 'utf8')).toContain('# test');
  const review = await open(true);
  expect(review.action({ action: 'diff' })).toContain('Пример');
  review.action({ action: 'read', path: 'README.md' });
  expect(() => review.action(replace)).toThrow(/read-only/);
  expect(() => review.action({ action: 'delete', path: 'README.md' })).toThrow(/read-only/);
  expect(() => review.action({ action: 'create', path: 'file', content: 'aaa' })).toThrow(/read-only/);
});

it('worktree refuses the main checkout, external edits and branch switches', async () => {
  await setup();
  await expect(open(false, project)).rejects.toThrow(/dedicated/);
  const work = await open();
  work.action({ action: 'read', path: 'README.md' });
  work.action({ action: 'delete', path: 'README.md' });
  fs.writeFileSync(file('README.md'), 'user edit');
  await expect(work.finish()).rejects.toThrow(/changed/);
  await expect(open()).rejects.toThrow(/uncommitted/);
  expect(fs.readFileSync(file('README.md'), 'utf8')).toBe('user edit');
  await git('switch', '-c', 'other');
  await expect(open()).rejects.toThrow(/changed/);
});

it('worktree never forwards protected contents in a diff, including deleted files', async () => {
  await setup();
  fs.writeFileSync(file('.env'), 'private');
  await git('add', '-f', '.env');
  await git('commit', '-m', 'Protected');
  await expect(open(true)).rejects.toThrow(/protected/);
  await git('branch', 'baseline');
  await git('rm', '.env');
  await git('commit', '-m', 'Deleted');
  await expect(openWorkspace({ project, root, branch: 'feature', base: 'baseline', title: 'Review', readOnly: true,
    signal: new AbortController().signal })).rejects.toThrow(/protected/);
});

it('worktree rejects links, binary files and attempts to access untracked content', async () => {
  await setup();
  fs.linkSync(path.join(project, 'README.md'), file('hardlink'));
  fs.writeFileSync(file('binary'), Buffer.from([0xC0, 0xAF, 0x00]));
  await git('add', 'hardlink', 'binary');
  await git('commit', '-m', 'Test files');
  const work = await open();
  fs.symlinkSync(project, file('outside'), process.platform === 'win32' ? 'junction' : 'dir');
  expect(() => work.action({ action: 'read', path: 'hardlink' })).toThrow(/regular text/);
  expect(() => work.action({ action: 'read', path: 'binary' })).toThrow(/UTF-8/);
  expect(() => work.action({ action: 'read', path: 'not-in-index' })).toThrow(/index/);
  expect(() => work.action({ action: 'create', path: 'outside/test', content: '?' })).toThrow(/regular text/);
  expect(fs.existsSync(path.join(project, 'test'))).toBe(false);
});
