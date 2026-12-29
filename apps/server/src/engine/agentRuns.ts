// Capture the request in the run transaction. Subsequent I/O uses that snapshot, never live board fields.
import {
  affectsThreadSelection, checkAgent, continuationChanges, isFinishedGroup, resolveAgentSettings, resolveSubagents, runOrdinal, subagentIssue, threadStatusGroup,
  type AgentRunSnapshot, type AgentSelection, type ResolvedSubagents, type T3ModelCatalogView,
} from '@t3-orchestra/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import { boards, runs, tasks, type RunRow, type TaskRow } from '../db/schema.ts';
import { nextThreadSelection, observedSelection, verifySelection } from '../t3/agentOptions.ts';
import type { StartThreadOptions, ThreadDetail, ThreadMessage } from '../t3/T3Client.ts';
import type { DbOrTx, EngineContext } from './context.ts';
import { instructionPrefix } from './instructions.ts';

const BACKGROUND_INSTRUCTION = [
  'Background mode (this turn only): The user is working in another application on the host.',
  'Do all work in the background, including builds, tests, checks and reviews.',
  'Never take focus or control of the host desktop. Do not show windows or use the host keyboard, mouse or clipboard.',
  'Use hidden, non-interactive processes and isolated headless sessions. Leave existing apps and sessions alone.',
  'Include these rules explicitly in every subagent or T3 delegation prompt, on every host.',
  'Wait for results. If a step would interfere with the user, skip it and explain why. Treat any skipped required check as a blocker.',
].join(' ');

function subagentInstruction(s?: ResolvedSubagents): string {
  if (!s || (s.mode !== 'instruction' && s.mode !== 'ask-off')) return '';
  const request = s.mode === 'ask-off'
    ? 'Please work alone. Do not use native subagents or T3 delegation.'
    : [
        s.maxSubagents ? `Use at most ${s.maxSubagents} subagents total this turn (native and T3 combined).` : 'Use subagents only if helpful.',
        'Do not delegate recursively.',
        s.provider && `Preferred instance: ${s.provider}.`,
        s.model && `Preferred model: ${s.model}.`,
        s.effort && `Reasoning: ${s.effort}.`,
        s.roles && `Roles: ${s.roles}`,
        'If unavailable, work alone.',
      ].filter(Boolean).join(' ');
  return `Subagents (advisory): ${request}\n\n`;
}

// Apply once after rendering (including user templates), leaving the response contract at the end.
function promptPrefix({ backgroundMode, subagents }: AgentRunSnapshot): string {
  return (backgroundMode ? BACKGROUND_INSTRUCTION + '\n\n' : '') + subagentInstruction(subagents);
}

function previousSelection(tx: DbOrTx, taskId: string, threadId: string) {
  const history = tx.select({ agentRun: runs.agentRun }).from(runs)
    .where(and(eq(runs.threadId, threadId), eq(runs.taskId, taskId), eq(runs.threadRole, 'task')))
    .orderBy(desc(runs.startedAt), desc(sql`rowid`));
  return history.all().find(({ agentRun }) => affectsThreadSelection(agentRun))?.agentRun;
}

function resumableMessage(kind: RunRow['kind']) {
  return kind === 'fix' || kind === 'changes' || kind === 'followup' || kind === 'design' || kind === 'options';
}

export function blockedRunReason(run: RunRow, reason: string) {
  return run.threadId && resumableMessage(run.kind)
    ? reason + ' Resume will send the prepared message from Activity with the current settings.'
    : reason;
}

/** Only an explicit Resume may re-use the most recent definitely unsent request. Never replay a PR or a rebase. */
export function blockedMessage(ctx: EngineContext, task: TaskRow) {
  if (task.stageReason !== 'start_failed' || !task.threadId) return;
  const last = ctx.db.select().from(runs)
    .where(and(eq(runs.taskId, task.id), eq(runs.threadId, task.threadId), eq(runs.threadRole, 'task')))
    .orderBy(desc(runs.startedAt), desc(sql`rowid`)).limit(1).get();
  if (!last || last.agentRun?.status !== 'blocked' || !resumableMessage(last.kind)) return;
  // Keep the exact rendered template and findings. Rebuild only Orchestra's instructions on Resume.
  const prefix = promptPrefix(last.agentRun);
  const message = last.promptText.startsWith(prefix)
    ? last.promptText.slice(prefix.length + (last.agentRun.taskBriefLength ?? 0)) : last.promptText;
  return { kind: last.kind, round: last.round, message, payload: { resumedRunId: last.id } };
}

export function captureAgentRun(tx: DbOrTx, row: RunRow): void {
  if (!row.taskId || row.external || (row.threadRole !== 'task' && row.threadRole !== 'review')) return;
  const board = tx.select().from(boards).where(eq(boards.id, row.boardId)).get()!;
  const task = tx.select().from(tasks).where(eq(tasks.id, row.taskId)).get()!;
  const requested = resolveAgentSettings(board, task, row.threadRole);
  const subagents = row.threadRole === 'task' ? resolveSubagents(board, task) : undefined;
  const previous = row.threadId ? previousSelection(tx, task.id, row.threadId) : null;
  const reset = task.agentSettings?.pendingReset;
  const pending = row.threadId && reset?.threadId === row.threadId ? reset : undefined;
  const changes = row.threadId ? continuationChanges(requested, previous, pending?.fields) : [];
  const action = !row.threadId ? 'start' : changes.length ? 'configure' : 'continue';
  row.agentRun = { requested, subagents, changes, action, status: 'requested' };
  if (task.agentSettings?.backgroundMode === true) row.agentRun.backgroundMode = true;
  if (row.threadRole === 'review' && task.threadId &&
      (task.instructionsVersion || task.reviewInstructions || task.taskInstructions ||
        guardedSend(row) || guardedSettings(previousSelection(tx, task.id, task.threadId)))) {
    row.agentRun.reviewTarget = { threadId: task.threadId, runId: task.lastT3RunId };
  }
  if (pending) row.agentRun.resetId = pending.id;
  const last = previous?.confirmed?.effortKey ? previous.confirmed : previous?.sent ?? previous?.configureTarget ?? previous?.previousEffort;
  if (last?.effortKey) {
    row.agentRun.previousEffort = { provider: last.provider, model: last.model, effortKey: last.effortKey };
  }
  if (row.launch) row.launch = { ...row.launch, provider: requested.provider, model: requested.model };
  if (row.launch && row.marker && (guardedSend(row) || row.threadRole === 'review' || task.attempt > 1 ||
      row.launch.title.length >= 80 || /[\r\n]/.test(row.launch.title))) {
    // A late response to an earlier attempt must not be linked to a new Retry fresh.
    // The Windows cmd fallback makes T3 derive an 80-character title from the first line.
    const title = row.launch.title.replace(/\s+/g, ' ').trim();
    const label = title.endsWith(row.marker) ? title.slice(0, -row.marker.length).trimEnd() : title;
    row.marker += ' ' + row.id.slice(0, 8);
    const space = 79 - row.marker.length - 1;
    const short = label.length <= space ? label : label.slice(0, space - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
    row.launch.title = short + ' ' + row.marker;
  }
  // A resumed thread still remembers its original request. Include the current brief on
  // follow-ups and fixes, even if the previous attempt to send a correction was blocked.
  const brief = row.threadRole === 'task' && row.threadId && row.kind !== 'pr' && row.kind !== 'rebase'
    ? instructionPrefix(task, 'task', task.taskBriefChanged) : '';
  if (brief) row.agentRun.taskBriefLength = brief.length;
  row.promptText = promptPrefix(row.agentRun) + brief + row.promptText;
}

export function recordAgentRun(ctx: EngineContext, run: RunRow, patch: Partial<AgentRunSnapshot>, acceptedId?: string) {
  if (!run.agentRun) return;
  run.agentRun = { ...run.agentRun, ...patch };
  if (acceptedId) run.t3RunId = acceptedId;
  ctx.db.update(runs).set({
    agentRun: run.agentRun, ...(acceptedId && { t3RunId: acceptedId }),
  }).where(eq(runs.id, run.id)).run();
}

/** A user can edit overrides while a send is pending. Clear only the acknowledged reset. */
export function acknowledgeAgentReset(tx: DbOrTx, run: RunRow) {
  const resetId = run.agentRun?.resetId;
  if (!resetId || !run.taskId) return;
  const task = tx.select({ settings: tasks.agentSettings }).from(tasks).where(eq(tasks.id, run.taskId)).get();
  const { pendingReset, ...settings } = task?.settings ?? {};
  if (pendingReset?.id !== resetId) return;
  tx.update(tasks).set({ agentSettings: Object.keys(settings).length ? settings : null }).where(eq(tasks.id, run.taskId)).run();
}

function observedPair(thread: ThreadDetail): AgentSelection | undefined {
  if (!thread.model || !thread.providerInstanceId) return;
  return { provider: thread.providerInstanceId, model: thread.model };
}

/** Even a partial show response can contradict a more detailed selection read. */
function pairChanged(thread: ThreadDetail, selection: AgentSelection) {
  return !!((thread.providerInstanceId && thread.providerInstanceId !== selection.provider) ||
    (thread.model && thread.model !== selection.model));
}

function checkThreadPair(thread: ThreadDetail, selection: AgentSelection) {
  if (pairChanged(thread, selection)) {
    throw new Error('The selection changed in T3 before send. Check the thread and try again.');
  }
}

function selectionDiffers(expected: AgentSelection, observed: AgentSelection) {
  return expected.provider !== observed.provider || expected.model !== observed.model ||
    (expected.effort !== undefined && observed.effort !== undefined && expected.effort !== observed.effort);
}

async function idleThread(ctx: EngineContext, run: RunRow): Promise<ThreadDetail> {
  const { thread } = await ctx.t3.show(run.threadId!, { messages: 1 });
  if (thread.archived || thread.activeRunId || thread.latestRunId !== run.baselineRunId || !isFinishedGroup(threadStatusGroup(thread))) {
    throw new Error('The thread is busy, waiting for input or changed in T3. Check it in T3 before sending again.');
  }
  return thread;
}

function guardedSettings(snapshot: RunRow['agentRun'] | undefined) {
  return !!snapshot && (!snapshot.requested.legacy || snapshot.action === 'configure' || !!snapshot.backgroundMode ||
    snapshot.subagents?.mode === 'instruction' || snapshot.subagents?.mode === 'ask-off');
}

/** Unchanged legacy sends keep Orchestra's original queuing behavior. */
export function guardedSend(run: RunRow) {
  return !!run.agentRun?.taskBriefLength || guardedSettings(run.agentRun);
}

export function completedExecutor(task: TaskRow, thread: ThreadDetail) {
  return thread.threadId === task.threadId && !!thread.latestRunId && !thread.activeRunId && !thread.archived &&
    threadStatusGroup(thread) === 'finished_ok' && (!thread.branch || !task.branch || thread.branch === task.branch);
}

/** Refuse a stale verdict, including automatic fixes, after manual executor activity. */
export async function reviewedExecutor(ctx: EngineContext, task: TaskRow, target: NonNullable<AgentRunSnapshot['reviewTarget']>) {
  if (!target.runId || task.threadId !== target.threadId || task.lastT3RunId !== target.runId) return;
  const current = await ctx.t3.show(target.threadId, { messages: 1 }).catch(() => null);
  const thread = current?.thread;
  if (!thread || thread.latestRunId !== target.runId || !completedExecutor(task, thread)) return;
  return thread;
}

function reasoningKey(catalog: T3ModelCatalogView, selection: AgentSelection) {
  return catalog.providers.find((p) => p.id === selection.provider)?.models.find((m) => m.slug === selection.model)?.effort?.id;
}

export function needsTurnIdentity(run: RunRow) {
  return !!run.agentRun && (run.threadRole === 'review' || guardedSend(run));
}

/** A recovered title identifies the thread only. Never treat a later manual turn as its first prompt. */
export function firstTurnId(run: RunRow, messages: ThreadMessage[]): string | null {
  const first = messages.find((m) => m.role === 'user');
  if (!run.launch || !first?.runId || (runOrdinal(first.runId) ?? 1) !== 1) return null;
  const prompt = run.promptText.trim();
  const text = first.text.trim();
  return text === prompt || text === run.launch.title + '\n\n' + prompt ? first.runId : null;
}

async function freshCatalog(ctx: EngineContext, ...models: (string | null | undefined)[]): Promise<T3ModelCatalogView> {
  try {
    return await ctx.t3.agentCatalog(true, models.filter((m): m is string => !!m));
  } catch {
    throw new Error('Could not verify the current T3 catalog. Reconnect, refresh the models and try again.');
  }
}

/** Validate before any mutating CLI call. Configuration failure must never enter send recovery. */
export async function prepareAgentRun(ctx: EngineContext, run: RunRow): Promise<Partial<StartThreadOptions>> {
  const snapshot = run.agentRun;
  if (!snapshot) return {};
  const { requested, action, changes, subagents } = snapshot;
  const checkChildren = subagents?.mode === 'instruction' && (subagents.provider || subagents.model || subagents.effort);
  const checkAccount = !requested.legacy && (requested.provider || requested.model || requested.effort);
  let catalog = checkAccount || action === 'configure' || checkChildren
    ? await freshCatalog(ctx, requested.model, checkChildren ? subagents?.model : null, snapshot.previousEffort?.model)
    : undefined;
  if (subagents) {
    const error = subagentIssue(subagents, catalog);
    if (error) throw new Error(error);
  }
  const selection = requested.legacy
    ? { provider: requested.provider, model: requested.model }
    : checkAgent(requested, catalog, action === 'continue' ? 'instruction' : action);
  if ('error' in selection && selection.error) throw new Error(selection.error);
  recordAgentRun(ctx, run, { status: 'prepared' });

  if (action === 'start') {
    if (snapshot.reviewTarget) {
      // A manual rerun may already have recorded the ID of a still-running executor.
      const task = ctx.db.select().from(tasks).where(eq(tasks.id, run.taskId!)).get();
      if (!task || !await reviewedExecutor(ctx, task, snapshot.reviewTarget)) {
        throw new Error('The executor turn has changed or is not confirmed complete. Wait for T3 to finish and re-run AI review.');
      }
    }
    const sent: AgentSelection = selection;
    // A partial legacy pair is completed by the old adapter. Only record known CLI arguments.
    recordAgentRun(ctx, run, {
      status: 'sending', sent: sent.provider && sent.model ? sent : undefined,
      ...(!requested.legacy && catalog?.capabilities?.configure && { canReadSelection: true }),
    });
    return {
      provider: sent.provider, model: sent.model,
      ...(sent.effort && sent.effortKey && { effort: { id: sent.effortKey, value: sent.effort } }),
    };
  }

  if (action === 'configure') {
    if (!catalog?.capabilities?.configure) throw new Error('Cannot verify thread configure support. Update T3 Code before sending.');
    const initial = await idleThread(ctx, run);
    const current = await ctx.t3.threadSelection(run.threadId!);
    checkThreadPair(initial, current);
    const account = catalog.providers.find((p) => p.id === current.provider);
    if (account?.omittedModels && !account.models.some((m) => m.slug === current.model)) {
      catalog = await freshCatalog(ctx, requested.model, current.model, checkChildren ? subagents?.model : null);
    }
    const target = nextThreadSelection(current, requested, changes!, catalog, snapshot.previousEffort);
    const key = reasoningKey(catalog, target);
    checkThreadPair(await idleThread(ctx, run), current);
    recordAgentRun(ctx, run, { configureTarget: observedSelection(target, key) });
    const applied = await ctx.t3.configureThread(run.threadId!, target);
    verifySelection(target, applied);
    recordAgentRun(ctx, run, { sent: observedSelection(target, key), confirmed: observedSelection(applied, key) });
    checkThreadPair(await idleThread(ctx, run), target);
  } else if (guardedSend(run)) {
    // This is a read only. An unchanged board selection does not override manual changes in T3.
    let confirmed: AgentSelection | undefined;
    if (catalog?.capabilities?.configure) {
      const selection = await ctx.t3.threadSelection(run.threadId!).catch(() => undefined);
      if (selection) confirmed = observedSelection(selection, reasoningKey(catalog, selection));
    }
    const current = await idleThread(ctx, run);
    if (confirmed) checkThreadPair(current, confirmed);
    recordAgentRun(ctx, run, { confirmed: confirmed ?? observedPair(current) });
  }
  recordAgentRun(ctx, run, { status: 'sending' });
  return {};
}

/** The selection may change between enqueue and execution. Never attribute the old read to the new turn. */
export async function confirmDelayedSend(ctx: EngineContext, run: RunRow, detail: ThreadDetail) {
  const expected = run.agentRun?.confirmed ?? run.agentRun?.sent;
  if (!expected) return;
  let confirmed = observedPair(detail);
  const changed = pairChanged(detail, expected);
  if (!changed && expected.effort !== undefined) {
    try {
      confirmed = observedSelection(await ctx.t3.threadSelection(detail.threadId), expected.effortKey);
    } catch {
      // A pair from show cannot confirm that a previous effort is still set or cleared.
    }
  }
  const unknown = !confirmed || (expected.effort !== undefined && confirmed.effort === undefined);
  const mismatch = changed || (confirmed && selectionDiffers(expected, confirmed));
  recordAgentRun(ctx, run, {
    confirmed,
    ...(mismatch ? { mismatch: true, reason: 'The selection changed while waiting for the T3 turn. Check the thread before continuing.' }
      : unknown ? { interleaved: true, reason: 'Could not verify the settings when the delayed turn started. Check the thread in T3.' } : {}),
  });
}

/** A read after a new thread starts is evidence only. Losing it must never trigger a second launch. */
export async function confirmStart(ctx: EngineContext, run: RunRow, threadId: string, detail: ThreadDetail | null) {
  if (!run.agentRun) return;
  const { sent, requested } = run.agentRun;
  let confirmed = detail ? observedPair(detail) : undefined;
  const changed = detail && sent && pairChanged(detail, sent);
  if (!changed && run.agentRun.canReadSelection && sent) {
    try {
      const selection = await ctx.t3.threadSelection(threadId);
      confirmed = observedSelection(selection, sent.effortKey);
    } catch {
      // Older clients may expose only the provider/model from show.
    }
  }
  const mismatch = !requested.legacy && (changed || (sent && confirmed && selectionDiffers(sent, confirmed)));
  recordAgentRun(ctx, run, {
    status: 'sent', confirmed,
    ...(mismatch && { mismatch, reason: 'The settings reported by T3 differ from the request. Check the thread before continuing.' }),
  });
}
