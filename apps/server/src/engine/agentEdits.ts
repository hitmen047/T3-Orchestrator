import {
  checkAgent, legacyResetFields, mergeAgentSettings, PROVIDER_DEFAULT, resolveAgentSettings, resolveSubagents, subagentIssue,
  type AgentSettings, type BoardSettings, type PatchTaskBody, type T3ModelCatalogView,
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

/** A vanished account must not prevent editing the title, the other role, or clearing a bad choice. */
function validateEdit(
  board: BoardSettings,
  task: TaskFields | null,
  changed: AgentSettings,
  catalog: T3ModelCatalogView | undefined,
) {
  const touched = Object.entries(changed).filter(([, value]) => value != null).map(([key]) => key);
  const check = (message?: string) => {
    if (message) throw new AppError('VALIDATION', message);
  };
  if (touched.some((k) => k.startsWith('executor'))) check(checkAgent(resolveAgentSettings(board, task, 'task'), catalog, 'start').error);
  if (touched.some((k) => k.startsWith('reviewer'))) check(checkAgent(resolveAgentSettings(board, task, 'review'), catalog, 'start').error);
  if (touched.some((k) => k.startsWith('subagent') || k === 'maxSubagents')) {
    const sub = resolveSubagents(board, task);
    check(subagentIssue(sub, catalog));
    if (sub.mode !== 'instruction' && touched.some((k) => /^subagent(Provider|Model|Effort)$/.test(k))) {
      check(checkAgent(sub, catalog, 'instruction').error);
    }
  }
}

async function editCatalog(ctx: EngineContext, patch: AgentSettings) {
  if (!Object.entries(patch).some(([key, value]) => key !== 'skipAiReview' && value != null)) return;
  const models = [patch.executorModel, patch.reviewerModel, patch.subagentModel];
  return ctx.t3.agentCatalog(false, models.filter((m): m is string => !!m && m !== PROVIDER_DEFAULT)).catch(() => undefined);
}

export async function validateBoardEdit(ctx: EngineContext, boardId: string | null, patch: Partial<BoardSettings>) {
  if (!patch.agentSettings) return;
  const catalog = await editCatalog(ctx, patch.agentSettings);
  const current = boardId ? getBoardOrThrow(ctx, boardId) : ctx.settings.get().boardDefaults;
  const board = { ...current, ...patch, agentSettings: mergeAgentSettings(current.agentSettings, patch.agentSettings) };
  validateEdit(board, null, patch.agentSettings, catalog);
}

export async function validateTaskEdit(ctx: EngineContext, id: { taskId: string } | { boardId: string }, body: PatchTaskBody) {
  if (!body.agentSettings) return;
  const catalog = await editCatalog(ctx, body.agentSettings);
  const current = 'taskId' in id ? getTaskOrThrow(ctx, id.taskId) : undefined;
  const board = getBoardOrThrow(ctx, 'boardId' in id ? id.boardId : current!.boardId);
  validateEdit(board, taskAgentFields(current, body), body.agentSettings, catalog);
}
