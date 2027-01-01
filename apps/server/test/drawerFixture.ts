import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { execa } from 'execa';
import { reviewFindings, runs, tasks } from '../src/db/schema.ts';
import { runAction } from '../src/engine/actions.ts';
import { deferFinding } from '../src/engine/findings.ts';
import { fence, implDone, reviewChanges, setup, type Harness } from './harness.ts';
import { emitTask } from '../src/engine/context.ts';
import { createApp } from '../src/http/app.ts';
import type { DrawerApi } from './drawerApi.ts';

/** Representative drawer, entirely in the test harness. No real user threads or task data. */
export async function seedDrawer(h: Harness) {
  const cards = Array.from({ length: 40 }, (_, i) => h.newTask({
    title: i === 7 ? 'Inspect the large change' : `Sample card ${i + 1}`,
    description: 'Test a **large** change.\n\n- Verify the result\n- Exercise the edge cases',
    touches: [`src/file-${i}.ts`],
  }));
  const id = cards[7]!.id;
  const running = cards[33]!.id;
  await runAction(h.ctx, id, 'start', {});
  await h.finish(id, implDone('Implemented the new behavior.\n\nThe **checks** passed.'));
  const finding = (n: number) => ({
    severity: 'major' as const, file: `src/file-${n}.ts`, line: n + 1, title: `Check case ${n}`,
    detail: `The **case ${n}** can fail when reading a changed file.\n\n- Stale input\n- Missing metadata`,
    suggestion: 'Check the `revision` before loading the file.\n\nAdd a **test** for this case.',
  });
  await h.finish(id, fence({
    verdict: 'changes_requested', summary: 'Follow up on these cases.',
    findings: Array.from({ length: 8 }, (_, n) => finding(n)),
  }));
  const current = h.db.select().from(reviewFindings).where(eq(reviewFindings.taskId, id)).all();
  for (let i = 0; i < 2; i++) {
    deferFinding(h.ctx, id, current[i]!.id, { action: 'link', taskId: cards[8 + i]!.id });
  }
  const runId = current[0]!.runId;
  h.db.insert(reviewFindings).values(Array.from({ length: 70 }, (_, n) => ({
    ...finding(n + 8), id: 'past-' + String(n).padStart(2, '0'), taskId: id, runId, round: 0,
    status: n % 2 ? 'addressed' as const : 'dismissed' as const,
  }))).run();
  h.db.insert(runs).values(Array.from({ length: 29 }, (_, n) => {
    const at = new Date(1_700_000_000_000 + n * 60_000).toISOString();
    return {
      id: 'run-' + n, taskId: id, boardId: h.board.id, kind: 'fix' as const, threadRole: 'task' as const,
      status: 'completed' as const, startedAt: at, finishedAt: at, round: n,
      promptText: 'Historical prompt. '.repeat(1_000), resultRaw: 'Historical result. '.repeat(1_000),
      resultJson: { summary: 'Previous run **' + n + '**.\n\n- Updated the implementation\n- Tested the result' },
    };
  })).run();
  await runAction(h.ctx, running, 'start', {});
  return { id, running, cards, firstDeferred: current[0]!.id };
}

/** Two sizes of review on the same board, each in its own real worktree. */
async function seedDiffs(h: Harness, id: string, medium: string) {
  const wt = path.join(h.tmp, 'review-worktree');
  const git = (dir: string, ...args: string[]) =>
    execa('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.org', '-c', 'core.autocrlf=false', ...args]);
  async function commit(dir: string, changed: boolean, count: number, total: number) {
    const src = path.join(dir, 'src');
    const sample = count === 26 ? 'sample-set' : 'sample';
    fs.mkdirSync(src, { recursive: true });
    for (let f = 0; f < count; f++) {
      const size = Math.floor(total / count) + Number(f < total % count);
      const lines: string[] = [];
      let contextIndex = 0;
      function context(count: number) {
        for (let i = 0; i < count; i++) lines.push(`// Context line ${contextIndex++} for reviewing the changes to file ${f}.`);
      }
      context(3);
      for (let part = 0; part < 4; part++) {
        for (let i = part; i < size; i += 4) {
          lines.push(`const item${i} = readValue("${sample}-${f}", "${changed ? 'after' : 'before'}-change-${i}");`);
        }
        context(part === 3 ? 3 : part === 0 && f < 155 ? 7 : 6);
      }
      fs.writeFileSync(path.join(src, `file-${String(f).padStart(3, '0')}.ts`), lines.join('\n') + '\n');
    }
    await git(dir, 'add', 'src');
    await git(dir, 'commit', '-m', changed ? 'Apply changes' : 'Initial sources');
  }
  await commit(h.repo, false, 191, 2_158);
  await git(h.repo, 'worktree', 'add', '-b', h.task(id).branch!, wt, 'main');
  await commit(wt, true, 191, 15_022);
  h.db.update(tasks).set({
    worktreePath: wt, diffStat: { files: 191, added: 15_022, removed: 2_158 },
  }).where(eq(tasks.id, id)).run();

  await runAction(h.ctx, medium, 'start', { force: true });
  await h.finish(medium, implDone('Review a smaller set of files.'));
  await h.finish(medium, reviewChanges());
  const wt2 = path.join(h.tmp, 'second-review');
  await git(h.repo, 'worktree', 'add', '-b', h.task(medium).branch!, wt2, 'main');
  await commit(wt2, true, 26, 3_108);
  h.db.update(tasks).set({
    worktreePath: wt2, diffStat: { files: 26, added: 3_108, removed: 312 },
  }).where(eq(tasks.id, medium)).run();
}

export async function openDrawerApi(webDistDir: string): Promise<DrawerApi> {
  const h = await setup({ board: { aiReview: true, maxFixRounds: 0, mergeStrategy: 'manual' } });
  try {
    const { id, firstDeferred, running, cards } = await seedDrawer(h);
    await seedDiffs(h, id, cards[23]!.id);
    const app = createApp({ engine: h.engine, port: 4417, webDistDir });
    return {
      id, firstDeferred, slug: h.board.slug, health: h.ctx.health.get(),
      cursor: () => h.ctx.bus.cursor,
      request: async (url, init) => app.request(url, init),
      subscribe: (send) => h.ctx.bus.subscribe((m) => send(m.event, m.data, h.ctx.bus.cursor)),
      reportActivity(count) {
        const at = new Date().toISOString();
        h.db.update(runs).set({ startItemCount: 0 }).where(eq(runs.taskId, running)).run();
        h.db.update(tasks).set({ lastItemCount: count, lastActivityAt: at, updatedAt: at }).where(eq(tasks.id, running)).run();
        emitTask(h.ctx, running);
      },
      deferToSeventhTask(findingId) {
        deferFinding(h.ctx, id, findingId, { action: 'link', taskId: cards[6]!.id });
      },
      async advanceHead() {
        const wt = h.task(id).worktreePath!;
        fs.writeFileSync(path.join(wt, 'late.ts'), 'const newRevision = true;\n');
        await execa('git', ['-C', wt, 'add', 'late.ts']);
        await execa('git', ['-C', wt, '-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-m', 'New revision']);
      },
      close: h.cleanup,
    };
  } catch (error) {
    h.cleanup();
    throw error;
  }
}
