import { QueryClient, QueryObserver, type QueryKey } from '@tanstack/react-query';
import type { TaskView } from '@t3-orchestra/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { optimisticBoardPatch } from '../src/api/boards';
import { applyBoard, applyTask, applyTaskPush, refreshAfterStreamGap, removeTask } from '../src/api/cache';
import { keys } from '../src/api/keys';
import { selectBoardTasks } from '../src/api/tasks';

const id = '8';
const boardId = 'board';
const listKey = keys.tasks(boardId);
const detail = keys.task(id);
const links = keys.links(id);
const activity = keys.activity(id);
const history = [...keys.history(id), 2];
const stat = keys.diff(id);
const patch = keys.patch(id, 'base', 'head', 'a.ts');
const cached = [detail, links, activity, history, stat, patch];

function task(number: number) {
  // Only fields used by the cache and board projection.
  return {
    id: String(number), boardId, number, stage: 'implementing', title: 'Task ' + number,
    activeRun: { id: 'run' + number, status: 'active', events: 4 },
    instructionsVersion: 1, deps: [], linkIds: [], touches: ['src/' + number],
    findings: { total: 1, open: { major: 1 }, deferred: 0 }, reviewRound: 1, fixRound: 0,
    diffStat: { files: 2, added: 1, removed: 1 },
  } as unknown as TaskView;
}

describe('drawer caches', () => {
  let qc: QueryClient;
  const invalid = (key: QueryKey) => qc.getQueryState(key)?.isInvalidated;
  const stale = () => cached.filter(invalid);
  beforeEach(() => {
    qc = new QueryClient();
    qc.setQueryData(listKey, Array.from({ length: 40 }, (_, i) => task(i + 1)));
    for (const key of cached) qc.setQueryData(key, { cached: true });
  });
  afterEach(() => qc.clear());

  it('shares 39 unchanged cards, the task directory and slot data across a live event', () => {
    const observer = new QueryObserver(qc, { queryKey: listKey, queryFn: async (): Promise<TaskView[]> => [], select: selectBoardTasks, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    const before = observer.getCurrentResult().data!;
    const live = structuredClone(before.tasks[33]!);
    live.activeRun!.events++;
    live.lastActivityAt = live.updatedAt = new Date().toISOString();
    applyTask(qc, live);
    const after = observer.getCurrentResult().data!;
    expect(after.tasks.filter((t, i) => t !== before.tasks[i]).map((t) => t.number)).toEqual([34]);
    expect(after.slots).toBe(before.slots);
    expect(after.directory).toBe(before.directory);
    applyTask(qc, { ...live, title: 'Renamed', touches: ['new/path'] });
    const changed = observer.getCurrentResult().data!;
    expect(changed.directory[33]?.title).toBe('Renamed');
    expect(changed.slots[33]?.touches).toEqual(['new/path']);
    unsubscribe();
  });

  it('does not refetch any section on a heartbeat, or overwrite a newer instruction edit', () => {
    const t = task(8);
    t.activeRun!.events++;
    applyTask(qc, t);
    applyTask(qc, { ...t, title: 'Older', instructionsVersion: 0 });
    expect(stale()).toEqual([]);
    expect(qc.getQueryData<TaskView[]>(listKey)![7]!.title).toBe('Task 8');
    expect(qc.getQueryData(detail)).toEqual({ cached: true });
  });

  it('updates context and relevance independently of Git and historical findings', () => {
    const t = task(8);
    applyTask(qc, { ...t, linkIds: ['link'], instructionsVersion: 2 });
    expect(stale()).toEqual([links, activity]);
    qc.setQueryData(links, []);
    qc.setQueryData(activity, []);
    applyTask(qc, { ...t, linkIds: ['link'], instructionsVersion: 2, findingCheck: { summary: 'checked' } as TaskView['findingCheck'] });
    expect(stale()).toEqual([activity]);
  });

  it('discards a stale first response if links change while the drawer is loading', async () => {
    qc.removeQueries({ queryKey: links });
    const signals: AbortSignal[] = [];
    let finish!: (value: string[]) => void;
    const old = new Promise<string[]>((resolve) => { finish = resolve; });
    const observer = new QueryObserver(qc, {
      queryKey: links,
      queryFn: ({ signal }) => {
        signals.push(signal);
        return signals.length === 1 ? old : Promise.resolve(['new link']);
      },
    });
    const unsubscribe = observer.subscribe(() => {});
    applyTask(qc, { ...task(8), linkIds: ['new link'] });
    finish(['obsolete']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(signals[0]!.aborted).toBe(true);
    expect(qc.getQueryData(links)).toEqual(['new link']);
    unsubscribe();
  });

  it('dismissing a finding refreshes its lists and activity only', () => {
    applyTask(qc, { ...task(8), findings: { open: {}, deferred: 0, total: 0 } });
    expect(stale()).toEqual([detail, activity, history]);
  });

  it('updates history on leaving review even if all severity counts match', () => {
    const reviewing = { ...task(8), stage: 'ai_review' as const, reviewRound: 2 };
    qc.setQueryData(listKey, [reviewing]);
    applyTask(qc, { ...structuredClone(reviewing), stage: 'human_review' });
    expect(stale()).toEqual([detail, activity, history]);
  });

  it('refreshes Strict run details and auto-approval errors even when the task row is unchanged', () => {
    applyTaskPush(qc, { ...task(8), refresh: 'detail' });
    expect(stale()).toEqual([detail, activity]);
    expect(qc.getQueryData<TaskView[]>(listKey)![7]).not.toHaveProperty('refresh');
  });

  it('refreshes the timeline for background or settlement events and keeps historical text cached', () => {
    const older = [...activity, 'old-run'];
    qc.setQueryData(older, {});
    applyTaskPush(qc, { ...task(8), refresh: 'activity' });
    expect(stale()).toEqual([activity]);
    expect(invalid(older)).toBe(false);
  });

  it('updates other worktrees on a local merge, preserving unrelated boards and immutable patches', () => {
    const other = keys.diff('other-board-task');
    qc.setQueryData(other, {});
    applyTaskPush(qc, { ...task(2), stage: 'done', refresh: 'base' });
    expect(stale()).toEqual([stat]);
    expect(invalid(other)).toBe(false);
    qc.setQueryData(stat, {});
    applyTask(qc, { ...task(8), stage: 'human_review', stageReason: 'merge_conflict' });
    expect(invalid(stat)).toBe(true);
  });

  it('invalidates only mutable Git data on a new revision, including same-sized changes', () => {
    applyTask(qc, { ...task(8), lastT3RunId: 'external-2' });
    expect(stale()).toEqual([detail, activity, stat]);
    qc.setQueryData(stat, {});
    const board = { slug: 'demo', id: boardId, baseBranch: 'main' };
    qc.setQueryData(keys.board('demo'), board);
    optimisticBoardPatch(qc, { board, patch: { baseBranch: 'next' } });
    expect(qc.getQueryData(keys.board('demo'))).toEqual(board);
    expect(invalid(stat)).toBe(false);
    applyBoard(qc, { slug: 'demo', id: boardId, baseBranch: 'next' } as Parameters<typeof applyBoard>[1]);
    expect(invalid(stat)).toBe(true);
    expect(invalid(patch)).toBe(false);
  });

  it('recovers live data after a stream gap and removes all slices on task removal', async () => {
    for (const key of [keys.t3Models, keys.t3AgentModels, keys.health, keys.settings, keys.boards]) qc.setQueryData(key, {});
    await refreshAfterStreamGap(qc);
    expect(stale()).toEqual([detail, links, activity, history, stat]);
    expect([keys.t3Models, keys.t3AgentModels, keys.health, keys.settings, keys.boards, listKey].map(invalid))
      .toEqual([false, false, false, true, true, true]);
    removeTask(qc, { id, boardId });
    expect(cached.every((key) => qc.getQueryState(key) === undefined)).toBe(true);
  });
});
