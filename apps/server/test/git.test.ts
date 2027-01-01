import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execa } from 'execa';
import { eq } from 'drizzle-orm';
import * as git from '../src/git/git.ts';
import type { DiffView } from '@t3-orchestra/shared';
import { createApp } from '../src/http/app.ts';
import { tasks } from '../src/db/schema.ts';
import { runAction } from '../src/engine/actions.ts';
import { gitRepo, implDone, reviewPass, setup, type Harness } from './harness.ts';

const g = (dir: string, ...a: string[]) => execa('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);

async function commitFile(dir: string, file: string, content: string, msg = `edit ${file}`) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
  await g(dir, 'add', '-A');
  await g(dir, 'commit', '-m', msg);
}

describe('git helpers', () => {
  let tmp: string;
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

  it('diff stat, uncommitted, behind-by, merge and conflict-abort', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3orchestra-git-'));
    const root = await gitRepo(path.join(tmp, 'repo'));
    const wt = path.join(tmp, 'wt');
    await g(root, 'worktree', 'add', '-b', 'feature', wt, 'main');

    await commitFile(wt, 'src/a.ts', 'one\ntwo\n');
    const files = await git.diffFiles(wt, 'main');
    expect(files).toEqual([{ path: 'src/a.ts', added: 2, removed: 0, binary: false }]);
    expect(git.summarize(files)).toEqual({ added: 2, removed: 0, files: 1 });
    expect(await git.diffPatch(wt, 'main')).toContain('+one');

    fs.writeFileSync(path.join(wt, 'scratch.txt'), 'x');
    expect(await git.uncommitted(wt)).toEqual(['scratch.txt']);
    expect(await git.trackedChanges(wt)).toEqual([]);
    fs.rmSync(path.join(wt, 'scratch.txt'));

    await commitFile(root, 'other.md', 'x');
    expect(await git.behindBy(root, 'main', 'feature')).toBe(1);

    const ok = await git.mergeNoFf(root, 'feature', '#1 feature (T3 Orchestra)');
    expect(ok.ok).toBe(true);
    const log = (await g(root, 'log', '-1', '--format=%s')).stdout;
    expect(log).toBe('#1 feature (T3 Orchestra)');

    // conflict: both sides edit the same line
    await g(root, 'worktree', 'add', '-b', 'clash', path.join(tmp, 'wt2'), 'main');
    await commitFile(path.join(tmp, 'wt2'), 'README.md', 'theirs\n');
    await commitFile(root, 'README.md', 'ours\n');
    const conflict = await git.mergeNoFf(root, 'clash', 'merge clash');
    expect(conflict).toEqual({ ok: false, conflict: true, files: ['README.md'] });
    expect(await git.refExists(root, 'MERGE_HEAD')).toBe(false); // aborted
    expect(await git.trackedChanges(root)).toEqual([]);
    expect(await git.currentBranch(root)).toBe('main');
  });
});

describe('on-demand diffs', () => {
  let h: Harness;
  afterEach(() => { vi.restoreAllMocks(); h?.cleanup(); });

  it('parses NUL-delimited names without interpreting rename punctuation or embedded whitespace', () => {
    expect(git.parseNumstat('3\t1\t\0old\nname\0new\tname\0-\t-\timage => test\0')).toEqual([
      { path: 'new\tname', previousPath: 'old\nname', added: 3, removed: 1, binary: false },
      { path: 'image => test', added: 0, removed: 0, binary: true },
    ]);
  });

  it('bounds oversized patches without hiding files or depending on a previous stats request', async () => {
    h = await setup();
    const { id } = h.newTask({ title: 'Generated file' });
    const wt = path.join(h.tmp, 'huge');
    await g(h.repo, 'worktree', 'add', '-b', 'generated', wt, 'main');
    h.db.update(tasks).set({ branch: 'generated', worktreePath: wt }).where(eq(tasks.id, id)).run();
    fs.writeFileSync(path.join(wt, 'a.txt'), 'keep this change\n');
    fs.writeFileSync(path.join(wt, 'c.txt'), 'last small file\n');
    await commitFile(wt, 'b.txt', 'x'.repeat(3_100_000) + '\n');
    const revisions = await git.diffRevisions(wt, 'main');
    // A client may hold a cached list across a server restart.
    const single = await h.engine.diffPatch(id, { ...revisions, path: 'b.txt' });
    expect(single.truncated).toBe(true);
    expect(single.patch).toHaveLength(3_000_000);
    const legacy = await h.engine.diff(id, true);
    expect(legacy.files).toHaveLength(3);
    const all = await h.engine.diffPatch(id, revisions);
    expect(all).toEqual({ patch: legacy.patch, truncated: true });
    expect(all.patch).toContain('keep this change');
    expect(all.patch).not.toContain('b.txt');
    const last = await h.engine.diffPatch(id, { ...revisions, path: 'c.txt' });
    expect(last.truncated).toBe(false);
    expect(last.patch).toContain('last small file');
  });

  it('keeps Git from pairing a move into a directory with a closer sibling match', async () => {
    h = await setup();
    const { id } = h.newTask({ title: 'Ambiguous rename' });
    const wt = path.join(h.tmp, 'wt');
    const original = Array.from({ length: 10 }, (_, i) => 'line ' + i + '\n').join('');
    await commitFile(h.repo, 'a', original.replace('line 0', 'line A'));
    await commitFile(h.repo, 'z', original);
    await g(h.repo, 'worktree', 'add', '-b', 'moves', wt, 'main');
    h.db.update(tasks).set({ branch: 'moves', worktreePath: wt }).where(eq(tasks.id, id)).run();
    fs.unlinkSync(path.join(wt, 'a'));
    fs.unlinkSync(path.join(wt, 'z'));
    fs.mkdirSync(path.join(wt, 'a'));
    fs.writeFileSync(path.join(wt, 'a', 'b'), original.replace('line 9', 'modified'));
    await commitFile(wt, 'a/c', original);
    const { baseSha, head, files } = await h.engine.diff(id, false);
    const selected = files.find((file) => file.path === 'a/b')!;
    expect(selected.previousPath).toBe('a');
    const { patch } = await h.engine.diffPatch(id, { baseSha: baseSha!, head: head!, path: selected.path });
    expect(patch).toContain('rename from ' + selected.previousPath);
    expect(patch).toContain('rename to a/b');
    expect(patch).not.toContain('a/c');
    expect(patch).toContain('+modified');
  });

  it('lists files first, restricts patches to literal changed paths and rejects stale revisions', async () => {
    h = await setup();
    const { id } = h.newTask({ title: 'Inspect diff' });
    const wt = path.join(h.tmp, 'wt');
    const listing = vi.spyOn(git, 'diffFiles');
    await commitFile(h.repo, 'item', 'moved into directory\n');
    await commitFile(h.repo, 'folder', 'old file\n');
    await g(h.repo, 'worktree', 'add', '-b', 'feature', wt, 'main');
    h.db.update(tasks).set({ branch: 'feature', worktreePath: wt }).where(eq(tasks.id, id)).run();
    fs.renameSync(path.join(wt, 'README.md'), path.join(wt, 'новое имя.md'));
    fs.unlinkSync(path.join(wt, 'item'));
    fs.mkdirSync(path.join(wt, 'item'));
    fs.writeFileSync(path.join(wt, 'item', 'moved.txt'), 'moved into directory\n');
    fs.writeFileSync(path.join(wt, 'item', 'sibling.txt'), 'unrelated sibling\n');
    fs.unlinkSync(path.join(wt, 'folder'));
    fs.mkdirSync(path.join(wt, 'folder'));
    fs.writeFileSync(path.join(wt, 'folder', 'child.txt'), 'new child\n');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'unrelated\n');
    fs.writeFileSync(path.join(wt, 'image.bin'), Buffer.from([1, 0, 2, 3]));
    await commitFile(wt, '[a].txt', 'literal\n');
    const app = createApp({ engine: h.engine, port: 4417 });
    const get = (params: Record<string, string>) =>
      app.request(`/api/tasks/${id}/diff?${new URLSearchParams(params)}`, { headers: { host: 'localhost:4417' } });
    const stat = await (await get({ view: 'stat' })).json() as DiffView;
    expect(stat).not.toHaveProperty('patch');
    expect(stat.files).toContainEqual(expect.objectContaining({ path: 'новое имя.md', previousPath: 'README.md' }));
    expect(stat.files).toContainEqual(expect.objectContaining({ path: 'image.bin', binary: true }));
    expect(stat.files).toHaveLength(8);
    const revision = { view: 'patch', head: stat.head!, baseSha: stat.baseSha! };
    const getPatch = async (file: string) => {
      const response = await get({ ...revision, path: file });
      expect(response.status).toBe(200);
      return (await response.json() as { patch: string }).patch;
    };
    const literal = await getPatch('[a].txt');
    expect(literal).toContain('+literal');
    expect(literal).not.toContain('+unrelated');
    expect(await getPatch('новое имя.md')).toContain('rename from README.md');
    expect(await getPatch('image.bin')).toContain('Binary files');
    const moved = await getPatch('item/moved.txt');
    expect(moved).toContain('rename from item');
    expect(moved).not.toContain('sibling.txt');
    const removed = await getPatch('folder');
    expect(removed).toContain('-old file');
    expect(removed).not.toContain('new child');
    expect(h.task(id).diffStat).toEqual(git.summarize(stat.files));
    for (const name of ['../README.md', ':(glob)*', 'README.md', '--stat', '*']) {
      expect((await get({ ...revision, path: name })).status).toBe(404);
    }
    expect((await get({ view: 'patch' })).status).toBe(400);
    expect(listing).toHaveBeenCalledTimes(1);
    const full = await (await get({ view: 'full' })).json() as DiffView;
    expect(full.patch).toContain('+unrelated');
    expect(await (await get(revision)).json()).toEqual({ patch: full.patch, truncated: false });
    await commitFile(h.repo, 'next.txt', 'advance base');
    expect((await get(revision)).status).toBe(409);
    await commitFile(wt, 'a.txt', 'advance head');
    expect((await get({ ...revision, baseSha: (await git.headSha(h.repo))!, path: 'a.txt' })).status).toBe(409);
  });
});

describe('approve with the local merge strategy (spec §13)', () => {
  let h: Harness;
  afterEach(() => h?.cleanup());

  async function reviewedTask(title: string, file: string, content: string) {
    const t = h.newTask({ title, complexity: 'trivial' });
    await runAction(h.ctx, t.id, 'start', {});
    const task = h.task(t.id);
    const wt = path.join(h.tmp, `wt-${task.number}`);
    await g(h.repo, 'worktree', 'add', '-b', task.branch!, wt, 'main');
    await commitFile(wt, file, content, `#${task.number}: work`);
    h.db.update(tasks).set({ worktreePath: wt }).where(eq(tasks.id, t.id)).run();
    h.fake.get(task.threadId!).detail.worktreePath = wt; // T3 reports the worktree
    await h.finish(t.id, implDone());
    expect(h.task(t.id).stage).toBe('human_review');
    return { id: t.id, wt };
  }

  it('merges into the base branch and marks the task done', async () => {
    h = await setup();
    const { id } = await reviewedTask('Add a', 'a.txt', 'a\n');
    expect(h.view(id).diffStat).toEqual({ added: 1, removed: 0, files: 1 });
    const refreshes: string[] = [];
    h.ctx.bus.subscribe((m) => { if (m.event === 'task' && m.data.refresh) refreshes.push(m.data.refresh); });
    await runAction(h.ctx, id, 'approve', {});
    expect(refreshes).toContain('base');
    expect(h.task(id).stage).toBe('done');
    expect((await g(h.repo, 'log', '-1', '--format=%s')).stdout).toBe('#1 Add a (T3 Orchestra)');
    expect(fs.readFileSync(path.join(h.repo, 'a.txt'), 'utf8').trim()).toBe('a'); // autocrlf-safe
  });

  it('refuses a dirty worktree, a dirty root, and a root on another branch', async () => {
    h = await setup();
    const { id, wt } = await reviewedTask('Add b', 'b.txt', 'b\n');
    fs.writeFileSync(path.join(wt, 'left.txt'), 'oops');
    await expect(runAction(h.ctx, id, 'approve', {})).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    fs.rmSync(path.join(wt, 'left.txt'));

    fs.writeFileSync(path.join(h.repo, 'README.md'), 'local edit\n');
    await expect(runAction(h.ctx, id, 'approve', {})).rejects.toMatchObject({ code: 'DIRTY_ROOT' });
    await g(h.repo, 'checkout', '--', 'README.md');

    await g(h.repo, 'checkout', '-b', 'elsewhere');
    await expect(runAction(h.ctx, id, 'approve', {})).rejects.toMatchObject({ code: 'DIRTY_ROOT' });
    await g(h.repo, 'checkout', 'main');

    // Untracked files in the root don't block.
    fs.writeFileSync(path.join(h.repo, 'notes.local'), 'x');
    await runAction(h.ctx, id, 'approve', {});
    expect(h.task(id).stage).toBe('done');
  });

  it('merges while the context folder the board writes has uncommitted changes', async () => {
    h = await setup();
    await commitFile(h.repo, '.t3orchestra/context/graph.json', '{}\n', 'context');
    const { id } = await reviewedTask('Add c', 'c.txt', 'c\n');
    fs.writeFileSync(path.join(h.repo, '.t3orchestra', 'context', 'graph.json'), '{"changed":true}\n');
    await runAction(h.ctx, id, 'approve', {});
    expect(h.task(id).stage).toBe('done');
    expect(fs.readFileSync(path.join(h.repo, '.t3orchestra', 'context', 'graph.json'), 'utf8')).toContain('changed');
  });

  it('refuses to "merge" a branch with no commits', async () => {
    h = await setup();
    const t = h.newTask({ title: 'Nothing', complexity: 'trivial' });
    await runAction(h.ctx, t.id, 'start', {});
    const task = h.task(t.id);
    const wt = path.join(h.tmp, 'wt-empty');
    await g(h.repo, 'worktree', 'add', '-b', task.branch!, wt, 'main');
    h.fake.get(task.threadId!).detail.worktreePath = wt;
    await h.finish(t.id, implDone());
    await expect(runAction(h.ctx, t.id, 'approve', {})).rejects.toMatchObject({ code: 'NOTHING_TO_MERGE' });
    expect(h.task(t.id).stage).toBe('human_review');
  });

  it('a conflict aborts, sets merge_conflict and offers Update branch', async () => {
    h = await setup();
    const { id } = await reviewedTask('Edit readme', 'README.md', 'from the task\n');
    await commitFile(h.repo, 'README.md', 'from main\n');
    await expect(runAction(h.ctx, id, 'approve', {})).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    expect(h.task(id)).toMatchObject({ stage: 'human_review', stageReason: 'merge_conflict' });
    expect(await git.refExists(h.repo, 'MERGE_HEAD')).toBe(false);

    const diff = await h.engine.diff(id, false);
    expect(diff.behindBy).toBe(1);

    await runAction(h.ctx, id, 'update-branch', {});
    expect(h.task(id).stage).toBe('implementing');
    const sent = h.fake.calls.filter((c) => c.op === 'send').at(-1)!.args as { message: string };
    expect(sent.message).toContain('`main` has moved since you started');
  });
});

describe("auto-approve: AI review score under the board's limit", () => {
  let h: Harness;
  afterEach(() => h?.cleanup());

  /** A task with one commit in its own worktree, finished and waiting in AI review. */
  async function builtTask(title: string, file: string, dependsOn: string[] = []) {
    const t = h.newTask({ title, dependsOn });
    await runAction(h.ctx, t.id, 'start', { force: true });
    const task = h.task(t.id);
    const wt = path.join(h.tmp, `wt-${task.number}`);
    await g(h.repo, 'worktree', 'add', '-b', task.branch!, wt, 'main');
    await commitFile(wt, file, `${title}\n`, `#${task.number}: work`);
    h.fake.get(task.threadId!).detail.worktreePath = wt;
    await h.finish(t.id, implDone());
    expect(h.task(t.id).stage).toBe('ai_review');
    return t.id;
  }
  const reviewNotes = (id: string) => h.notifications().filter((n) => n.type === 'human_review' && n.taskId === id);

  it('merges a task scored under the limit without the user, and its dependents start', async () => {
    h = await setup({ board: { autoApproveBelow: 6, autoRun: true } });
    const a = await builtTask('Add a', 'a.txt');
    const b = h.newTask({ title: 'Use a', dependsOn: [a] });
    await runAction(h.ctx, b.id, 'move-to-ready', {});

    await h.finish(a, reviewPass(5));
    expect(h.task(a)).toMatchObject({ stage: 'done', stageReason: 'auto_approved', reviewScore: 5, reviewScoreReason: 'scored 5' });
    expect(h.view(a).diffStat).toEqual({ added: 1, removed: 0, files: 1 });
    expect((await g(h.repo, 'log', '-1', '--format=%s')).stdout).toBe('#1 Add a (T3 Orchestra)');
    expect(reviewNotes(a)).toEqual([]);
    const ev = h.db.$client.prepare("SELECT payload FROM events WHERE task_id = ? AND payload LIKE '%auto.approve%'").get(a) as { payload: string };
    expect(JSON.parse(ev.payload)).toMatchObject({ event: 'auto.approve', actor: 'reconciler', score: 5, below: 6 });

    await h.engine.scheduler.run();
    expect(h.task(b.id).stage).toBe('implementing');
  });

  it('a score at the limit, no score, or auto-approve off waits for the user', async () => {
    h = await setup({ board: { autoApproveBelow: 6 } });
    const atLimit = await builtTask('Six', 'six.txt');
    await h.finish(atLimit, reviewPass(6));
    expect(h.task(atLimit)).toMatchObject({ stage: 'human_review', stageReason: 'ai_passed', reviewScore: 6 });
    expect(reviewNotes(atLimit)).toHaveLength(1);

    const unscored = await builtTask('Unscored', 'none.txt');
    await h.finish(unscored, reviewPass());
    expect(h.task(unscored)).toMatchObject({ stage: 'human_review', reviewScore: null });

    h.db.$client.prepare('UPDATE boards SET auto_approve_below = NULL').run();
    const off = await builtTask('Off', 'off.txt');
    await h.finish(off, reviewPass(1));
    expect(h.task(off)).toMatchObject({ stage: 'human_review', reviewScore: 1 });

    // Changing the code again drops the old score; the next review gives a new one.
    await runAction(h.ctx, off, 'request-changes', { text: 'rename it' });
    expect(h.task(off)).toMatchObject({ stage: 'implementing', reviewScore: null, reviewScoreReason: null });
  });

  it('a failed auto-approve leaves the task with the user and says why', async () => {
    h = await setup({ board: { autoApproveBelow: 6 } });
    const id = await builtTask('Add c', 'c.txt');
    fs.writeFileSync(path.join(h.repo, 'README.md'), 'local edit\n'); // dirty root checkout
    const refreshes: string[] = [];
    h.ctx.bus.subscribe((m) => { if (m.event === 'task' && m.data.refresh) refreshes.push(m.data.refresh); });
    await h.finish(id, reviewPass(2));
    expect(refreshes).toContain('detail');
    expect(h.task(id)).toMatchObject({ stage: 'human_review', stageReason: 'ai_passed', reviewScore: 2 });
    const failed = h.db.$client.prepare("SELECT payload FROM events WHERE task_id = ? AND type = 'auto_approve_failed'").get(id) as { payload: string };
    expect(JSON.parse(failed.payload)).toMatchObject({ score: 2, below: 6, message: expect.stringContaining('uncommitted') });
    expect(reviewNotes(id).map((n) => n.title)).toEqual(['#1 ready for review (AI passed 2/10, auto-approve failed)']);
  });
});
