import {
  checkAgent, legacyResetFields, mergeAgentSettings, PROVIDER_DEFAULT, resolveAgentSettings, resolveSubagents, subagentIssue,
  type BoardSettings, type PatchTaskBody,
} from '@t3-orchestra/shared';
import type { TaskRow } from '../db/schema.ts';
import { newId } from '../util.ts';
import { AppError, getBoardOrThrow, getTaskOrThrow, type EngineContext } from './context.ts';

type TaskFields = Pick<TaskRow, 'providerOverride' | 'modelOverride' | 'skipAiReview' | 'agentSettings'>;

/** Keep old clients' three columns in sync. A legacy PATCH only replaces the fields it names. */
export function taskAgentFields(current: (TaskFields & Pick<TaskRow, 'threadId'>) | undefined, body: PatchTaskBody): TaskFields {
  const patch = body.agentSettings;
  let agentSettings: TaskFields['agentSettings'] = mergeAgentSettings(current?.agentSettings, patch);
  const sync = (key: 'executorProvider' | 'executorModel' | 'skipAiReview', legacy: keyof Omit<TaskFields, 'agentSettings'>) => {
    if (patch === null || patch?.[key] !== undefined) {
      const v = patch?.[key];
      return v === PROVIDER_DEFAULT ? null : v;
    }
    if (body[legacy] !== undefined) {
      agentSettings = mergeAgentSettings(agentSettings, { [key]: null });
      return body[legacy];
    }
    return current?.[legacy];
  };
  const provider = sync('executorProvider', 'providerOverride');
  const model = sync('executorModel', 'modelOverride');
  const skip = sync('skipAiReview', 'skipAiReview');
  const pending = current?.agentSettings?.pendingReset;
  if (pending || (current?.threadId && patch !== undefined)) {
    const retained = pending?.fields.filter((field) =>
      (field !== 'provider' || body.providerOverride === undefined) && (field !== 'model' || body.modelOverride === undefined));
    const fields = current?.threadId
      ? legacyResetFields(current, patch, pending?.threadId === current.threadId ? retained : undefined)
      : [];
    if (agentSettings) delete agentSettings.pendingReset;
    if (fields.length && current?.threadId) {
      const unchanged = pending?.threadId === current.threadId && fields.join() === pending.fields.join();
      agentSettings = {
        ...agentSettings,
        pendingReset: unchanged ? pending : { id: newId(), threadId: current.threadId, fields },
      };
    } else if (agentSettings && !Object.keys(agentSettings).length) agentSettings = null;
  }
  return {
    providerOverride: typeof provider === 'string' ? provider : null,
    modelOverride: typeof model === 'string' ? model : null,
    skipAiReview: skip === true,
    agentSettings,
  };
}

type EditState = { board: BoardSettings; task?: TaskFields };

/** Compare the resolved roles. This also catches clears and edits made through the old API. */
function affected(before: EditState, after: EditState, current?: TaskRow) {
  const role = (name: 'task' | 'review') => {
    const next = resolveAgentSettings(after.board, after.task ?? null, name);
    if (next.legacy) return;
    const old = resolveAgentSettings(before.board, before.task ?? null, name);
    return JSON.stringify(old) === JSON.stringify(next) ? undefined : next;
  };
  const prev = resolveSubagents(before.board, before.task ?? null);
  const next = resolveSubagents(after.board, after.task ?? null);
  const preferenceChanged = prev.provider !== next.provider || prev.model !== next.model || prev.effort !== next.effort;
  return {
    executor: role('task'), reviewer: role('review'),
    subagents: JSON.stringify(prev) !== JSON.stringify(next) ? next : undefined,
    preferenceChanged, configure: !!current?.threadId, retry: current?.stage === 'failed',
  };
}

/** A vanished account must not prevent editing the title, the other role, or clearing a bad choice. */
async function validateEdit(ctx: EngineContext, read: () => ReturnType<typeof affected>) {
  const changed = read();
  const sub = changed.subagents;
  const selected = [changed.executor, changed.reviewer, sub?.mode === 'instruction' || changed.preferenceChanged ? sub : undefined];
  const models = selected.map((a) => a?.model).filter((m): m is string => !!m);
  const needsCatalog = selected.some((a) => a && (a.provider || a.model || a.effort));
  const catalog = needsCatalog ? await ctx.t3.agentCatalog(false, models).catch(() => undefined) : undefined;
  // An independent patch can change a dependency while T3 is answering.
  const { executor, reviewer, subagents, preferenceChanged, configure, retry } = needsCatalog ? read() : changed;
  const check = (message?: string) => {
    if (message) throw new AppError('VALIDATION', message);
  };
  if (executor && (executor.provider || executor.model || executor.effort)) {
    const issue = checkAgent(executor, catalog, configure ? 'configure' : 'start').error;
    // A failed task can be resumed in place or started fresh. Keep either valid choice available.
    if (issue && (!configure || !retry || checkAgent(executor, catalog, 'start').error)) check(issue);
  }
  if (reviewer) check(checkAgent(reviewer, catalog, 'start').error);
  if (subagents) {
    check(subagentIssue(subagents, catalog));
    if (subagents.mode !== 'instruction' && preferenceChanged && !subagents.legacy) {
      check(checkAgent(subagents, catalog, 'instruction').error);
    }
  }
}

export async function validateBoardEdit(ctx: EngineContext, boardId: string | null, patch: Partial<BoardSettings>) {
  if (patch.agentSettings === undefined && patch.defaultProvider === undefined &&
      patch.defaultModel === undefined && patch.reviewerModel === undefined) return;
  await validateEdit(ctx, () => {
    const current = boardId ? getBoardOrThrow(ctx, boardId) : ctx.settings.get().boardDefaults;
    const board = { ...current, ...patch, agentSettings: mergeAgentSettings(current.agentSettings, patch.agentSettings) };
    return affected({ board: current }, { board });
  });
}

export async function validateTaskEdit(ctx: EngineContext, id: { taskId: string } | { boardId: string }, body: PatchTaskBody) {
  if (body.agentSettings === undefined && body.providerOverride === undefined && body.modelOverride === undefined) return;
  await validateEdit(ctx, () => {
    const current = 'taskId' in id ? getTaskOrThrow(ctx, id.taskId) : undefined;
    const board = getBoardOrThrow(ctx, 'boardId' in id ? id.boardId : current!.boardId);
    return affected({ board, task: current }, { board, task: taskAgentFields(current, body) }, current);
  });
}
