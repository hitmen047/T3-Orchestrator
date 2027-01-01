// Helpers that write server pushes and mutation results straight into the query cache.
import type { QueryClient, QueryFilters } from '@tanstack/react-query';
import type { BoardView, MilestoneView, PlanDetailView, PlanView, StreamEvents, TaskView } from '@t3-orchestra/shared';
import { keys } from './keys';

function upsertById<T extends { id: string }>(list: T[] | undefined, item: T): T[] | undefined {
  if (!list) return list;
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

/** Invalidation alone reuses a pending first read in React Query. Cancel
 * it so an event received before that response cannot be overwritten. */
function invalidateReads(qc: QueryClient, filters: QueryFilters) {
  void qc.cancelQueries({ ...filters, fetchStatus: 'fetching' });
  return qc.invalidateQueries(filters);
}

function refreshBoardDiff(qc: QueryClient, boardId: string, taskId?: string) {
  const ids = new Set(qc.getQueryData<TaskView[]>(keys.tasks(boardId))?.map((task) => task.id));
  if (taskId) ids.add(taskId);
  void invalidateReads(qc, {
    queryKey: ['diff'],
    predicate: ({ queryKey }) => queryKey[2] === 'stat' && ids.has(String(queryKey[1])),
  });
}

export function applyTaskPush(qc: QueryClient, { refresh, ...task }: StreamEvents['task']) {
  // A local merge moves the base of every worktree. Keep transient stream
  // hints out of the cached TaskView so a repeated push stays cheap.
  applyTask(qc, task, {
    refreshActivity: refresh === 'activity',
    refreshDetail: refresh === 'detail',
    refreshBase: refresh === 'base',
  });
}

// The list owns editable task fields. Drawer data, link snapshots, activity,
// closed findings and Git stats are independent reads with different lifetimes.
export function applyTask(qc: QueryClient, task: TaskView, opts: { refreshDetail?: boolean; refreshActivity?: boolean; refreshBase?: boolean } = {}): void {
  if (opts.refreshBase) refreshBoardDiff(qc, task.boardId, task.id);
  const key = keys.tasks(task.boardId);
  const prev = qc.getQueryData<TaskView[]>(key)?.find((t) => t.id === task.id);
  if (prev && prev.instructionsVersion > task.instructionsVersion) return;
  const list = qc.setQueryData<TaskView[]>(key, (old) => upsertById(old, task));
  // Use the structurally shared value: a heartbeat changes the activity
  // counters but preserves references to findings, links, agent settings, etc.
  const next = list?.find((t) => t.id === task.id) ?? task;
  const id = next.id;
  if (!prev) {
    if (!qc.getQueryState(keys.task(id)) && !qc.getQueryState(keys.diff(id))) return;
    void invalidateReads(qc, { queryKey: keys.task(id) });
    if (!opts.refreshBase) void invalidateReads(qc, { queryKey: keys.diff(id), exact: true });
    return;
  }
  const run = prev.activeRun?.id !== next.activeRun?.id || prev.activeRun?.status !== next.activeRun?.status ||
    prev.threadId !== next.threadId || prev.fixRound !== next.fixRound || prev.reviewRound !== next.reviewRound ||
    prev.activitySinceReview !== next.activitySinceReview || prev.lastT3RunId !== next.lastT3RunId;
  // A review can replace every finding without changing any severity count.
  const findings = prev.findings !== next.findings || prev.reviewRound !== next.reviewRound ||
    (prev.stage === 'ai_review' && next.stage !== 'ai_review');
  const links = prev.linkIds !== next.linkIds;
  const drawer = opts.refreshDetail || run || findings || prev.design !== next.design ||
    prev.stage !== next.stage || prev.stageReason !== next.stageReason || prev.reviewScore !== next.reviewScore ||
    prev.lastSummary !== next.lastSummary || prev.lastMessage !== next.lastMessage || prev.resultMissing !== next.resultMissing;
  const activity = opts.refreshActivity || drawer || links || prev.findingCheck !== next.findingCheck ||
    prev.instructionsVersion !== next.instructionsVersion || prev.activeRun?.instructionUpdate !== next.activeRun?.instructionUpdate ||
    prev.agentSettings !== next.agentSettings || prev.deps !== next.deps || prev.prUrl !== next.prUrl ||
    prev.attention !== next.attention || prev.providerOverride !== next.providerOverride || prev.modelOverride !== next.modelOverride ||
    prev.skipAiReview !== next.skipAiReview;
  const git = run || prev.worktreePath !== next.worktreePath || prev.branch !== next.branch ||
    prev.diffStat !== next.diffStat || (prev.stage === 'done') !== (next.stage === 'done') ||
    (prev.stageReason !== 'merge_conflict' && next.stageReason === 'merge_conflict');

  if (drawer) void invalidateReads(qc, { queryKey: keys.task(id), exact: true });
  if (links) void invalidateReads(qc, { queryKey: keys.links(id) });
  if (activity) {
    // Only the current or just-finished run can have new prompt/result text.
    const key = keys.activity(id);
    void invalidateReads(qc, {
      queryKey: key,
      predicate: ({ queryKey }) => queryKey.length === key.length ||
        queryKey[key.length] === prev.activeRun?.id || queryKey[key.length] === next.activeRun?.id,
    });
  }
  if (findings) void invalidateReads(qc, { queryKey: keys.history(id) });
  if (git && !opts.refreshBase) void invalidateReads(qc, { queryKey: keys.diff(id), exact: true });
}

// Only data that can change via the stream needs a refresh after a gap.
// Health arrives in the handshake. Patch keys describe immutable commits.
const liveCollections = new Set([
  'boards', 'board', 'stats', 'tasks', 'task', 'milestones', 'suggestions', 'plans', 'plan',
  'insights', 'insight', 'ideas', 'marketing', 'security', 'knowledge', 'knowledge-preview',
  'project-runs', 'project-run-log', 'run-info', 'finding-draft',
]);

export function refreshAfterStreamGap(qc: QueryClient) {
  return invalidateReads(qc, {
    predicate: ({ queryKey: key }) => liveCollections.has(String(key[0])) ||
      (key[0] === 'diff' && key[2] === 'stat') || (key[0] === 'settings' && key.length === 1),
  });
}

export function removeTask(qc: QueryClient, ev: { id: string; boardId: string }): void {
  qc.setQueryData<TaskView[]>(keys.tasks(ev.boardId), (old) => old?.filter((t) => t.id !== ev.id));
  qc.removeQueries({ queryKey: keys.task(ev.id) });
  qc.removeQueries({ queryKey: keys.diffPrefix(ev.id) });
}

export function applyBoard(qc: QueryClient, board: BoardView): void {
  const prev = qc.getQueryData<BoardView>(keys.board(board.slug)) ?? qc.getQueryData<BoardView>(keys.board(board.id));
  if (prev && prev.baseBranch !== board.baseBranch) refreshBoardDiff(qc, board.id);
  qc.setQueryData<BoardView[]>(keys.boards, (old) => {
    if (!old) return old;
    if (board.archivedAt) return old.filter((b) => b.id !== board.id);
    return upsertById(old, board);
  });
  qc.setQueryData(keys.board(board.id), board);
  qc.setQueryData(keys.board(board.slug), board);
}

export function applyMilestone(qc: QueryClient, m: MilestoneView): void {
  qc.setQueryData<MilestoneView[]>(keys.milestones(m.boardId), (old) =>
    upsertById(old, m)?.sort((a, b) => a.position - b.position || a.number - b.number),
  );
}

export function removeMilestone(qc: QueryClient, ev: { id: string; boardId: string }): void {
  qc.setQueryData<MilestoneView[]>(keys.milestones(ev.boardId), (old) => old?.filter((m) => m.id !== ev.id));
}

function planDetailSignature(p: PlanView): string {
  return JSON.stringify([p.status, p.currentVersion, p.error, p.threadId, p.attention, p.acceptedKeys]);
}

export function applyPlan(qc: QueryClient, plan: PlanView): void {
  qc.setQueryData<PlanView[]>(keys.plans(plan.boardId), (old) => {
    if (!old) return old;
    if (plan.status === 'discarded') return old.filter((p) => p.id !== plan.id);
    const exists = old.some((p) => p.id === plan.id);
    return exists ? old.map((p) => (p.id === plan.id ? plan : p)) : [plan, ...old];
  });
  let stale = false;
  qc.setQueryData<PlanDetailView>(keys.plan(plan.id), (old) => {
    if (!old) return old;
    if (planDetailSignature(old) !== planDetailSignature(plan)) stale = true;
    return { ...old, ...plan };
  });
  if (stale) void qc.invalidateQueries({ queryKey: keys.plan(plan.id), exact: true });
}

export function applyPlanDetail(qc: QueryClient, plan: PlanDetailView): void {
  qc.setQueryData(keys.plan(plan.id), plan);
  qc.setQueryData<PlanView[]>(keys.plans(plan.boardId), (old) =>
    old?.map((p) => {
      if (p.id !== plan.id) return p;
      const { versions: _v, proposals: _p, changedKeys: _c, addedKeys: _a, specRounds: _s, spec: _t, runs: _r, ...view } = plan;
      return view;
    }),
  );
}

/** All task lists currently in the cache (for the tab-title badge and notification links). */
export function cachedTaskLists(qc: QueryClient): Array<[string, TaskView[]]> {
  return qc
    .getQueriesData<TaskView[]>({ queryKey: keys.tasksPrefix })
    .filter((entry): entry is [readonly unknown[], TaskView[]] => Array.isArray(entry[1]))
    .map(([key, list]) => [String(key[1]), list]);
}
