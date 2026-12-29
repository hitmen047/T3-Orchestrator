import { z } from 'zod';
import type { T3ModelCatalogView } from './views.ts';

/** null removes an override. A deliberate provider default masks whatever the board chose. */
export const PROVIDER_DEFAULT = '$default';
export const SUBAGENT_MODES = ['default', 'off', 'managed', 'instruction', 'ask-off'] as const;
export const MAX_SUBAGENTS = 20;
export const MAX_SUBAGENT_ROLES = 300;

// These are catalog identifiers, never flags. The CLI adapter also validates its final arguments.
export const CatalogId = z.string().trim().min(1).max(256).regex(/^(?!.* -)[\p{L}\p{N}_@][\p{L}\p{N}._:/@+~#()\[\] -]*$/u);
const choice = z.union([CatalogId, z.literal(PROVIDER_DEFAULT)]).nullish();

export const BoardAgentSettings = z.strictObject({
  executorProvider: choice,
  executorModel: choice,
  executorEffort: choice,
  reviewerProvider: choice,
  reviewerModel: choice,
  reviewerEffort: choice,
  subagentMode: z.enum(SUBAGENT_MODES).nullish(),
  maxSubagents: z.union([z.number().int().min(1).max(MAX_SUBAGENTS), z.literal(PROVIDER_DEFAULT)]).nullish(),
  subagentProvider: choice,
  subagentModel: choice,
  subagentEffort: choice,
  subagentRoles: z.string().trim().max(MAX_SUBAGENT_ROLES).regex(/^[^\u0000-\u001f]+$|^$/).nullish(),
});

export const AgentSettings = BoardAgentSettings.extend({
  skipAiReview: z.boolean().nullish(),
  backgroundMode: z.boolean().nullish(),
});
export type AgentSettings = z.infer<typeof AgentSettings>;
export type AgentRole = 'task' | 'review' | 'subagent';
export type SettingSource = 'task' | 'board' | 'default';
export type SubagentMode = (typeof SUBAGENT_MODES)[number];
export type AgentField = 'provider' | 'model' | 'effort';

export function mergeAgentSettings(base: AgentSettings | null | undefined, patch: AgentSettings | null | undefined): AgentSettings | null {
  const merged = { ...base };
  for (const key of Object.keys(AgentSettings.shape) as (keyof AgentSettings)[]) {
    const value = patch === null ? null : patch?.[key];
    if (value === null) delete merged[key];
    else if (value !== undefined) Object.assign(merged, { [key]: value });
  }
  return Object.keys(merged).length ? merged : null;
}

export interface ResolvedAgent {
  role: AgentRole;
  provider: string | null;
  model: string | null;
  effort: string | null;
  sources: Record<AgentField, SettingSource>;
  explicit: AgentField[];
  /** Old two-field selections retain Orchestra's model-only and provider-only fallbacks. */
  legacy: boolean;
}

export interface ResolvedSubagents extends ResolvedAgent {
  mode: SubagentMode;
  maxSubagents: number | null;
  roles: string;
  modeSource: SettingSource;
  maxSource: SettingSource;
  rolesSource: SettingSource;
}

interface BoardInput {
  defaultProvider: string | null;
  defaultModel: string | null;
  reviewerModel: string | null;
  agentSettings?: AgentSettings | null;
}

interface TaskInput {
  providerOverride?: string | null;
  modelOverride?: string | null;
  agentSettings?: AgentSettings | null;
}

/**
 * An old override has no advanced field or run snapshot to compare after a reset.
 * Remember the user's choice to inherit on this thread, without copying board values.
 */
export function legacyResetFields(task: TaskInput, patch: AgentSettings | null | undefined, pending: AgentField[] = []) {
  const fields = new Set(pending);
  for (const key of ['provider', 'model'] as const) {
    const name = key === 'provider' ? 'executorProvider' : 'executorModel';
    const value = patch === null ? null : patch?.[name];
    if (value === undefined) continue;
    if (value !== null) fields.delete(key);
    else if (task[`${key}Override`] || task.agentSettings?.[name] != null) fields.add(key);
  }
  return [...fields];
}

const source = (task: unknown, board: unknown): SettingSource => task != null ? 'task' : board != null ? 'board' : 'default';
const value = (v: string | null | undefined) => v === PROVIDER_DEFAULT ? null : v || null;

/** A role always starts from its own defaults. A model inherited from a different account never travels with it. */
export function resolveAgentSettings(board: BoardInput, task: TaskInput | null, role: AgentRole): ResolvedAgent {
  const b = board.agentSettings;
  const t = task?.agentSettings;
  const prefix = role === 'task' ? 'executor' : role === 'review' ? 'reviewer' : 'subagent';
  const p = `${prefix}Provider` as const;
  const m = `${prefix}Model` as const;
  const e = `${prefix}Effort` as const;
  const sharedProvider = role === 'subagent' ? null : board.defaultProvider || null;
  const sharedModel = role === 'subagent' ? null : (role === 'review' && board.reviewerModel) || board.defaultModel || null;
  const bp = b?.[p] ?? sharedProvider;
  const tp = t?.[p] ?? (role === 'task' ? task?.providerOverride || null : null);
  const provider = value(tp ?? bp);
  const bm = provider === value(bp) ? b?.[m] ?? (provider === sharedProvider ? sharedModel : null) : null;
  const tm = t?.[m] ?? (role === 'task' ? task?.modelOverride || null : null);
  const explicit: AgentField[] = [];
  if (t?.[p] != null || (tp == null && b?.[p] != null)) explicit.push('provider');
  if (t?.[m] != null || (tm == null && provider === value(bp) && b?.[m] != null)) explicit.push('model');
  if (t?.[e] != null || b?.[e] != null) explicit.push('effort');
  return {
    role,
    provider,
    model: value(tm ?? bm),
    effort: value(t?.[e] ?? b?.[e]),
    sources: { provider: source(tp, bp), model: source(tm, bm), effort: source(t?.[e], b?.[e]) },
    explicit,
    legacy: !explicit.length,
  };
}

export function resolveSubagents(board: BoardInput, task: TaskInput | null): ResolvedSubagents {
  const b = board.agentSettings;
  const t = task?.agentSettings;
  const max = t?.maxSubagents ?? b?.maxSubagents;
  return {
    ...resolveAgentSettings(board, task, 'subagent'),
    mode: t?.subagentMode ?? b?.subagentMode ?? 'default',
    maxSubagents: typeof max === 'number' ? max : null,
    roles: t?.subagentRoles ?? b?.subagentRoles ?? '',
    modeSource: source(t?.subagentMode, b?.subagentMode),
    maxSource: source(t?.maxSubagents, b?.maxSubagents),
    rolesSource: source(t?.subagentRoles, b?.subagentRoles),
  };
}

export interface AgentSelection {
  provider: string | null;
  model: string | null;
  /** Missing = not reported. Null = no explicit effort. */
  effort?: string | null;
  effortKey?: string;
}

export interface AgentRunSnapshot {
  requested: ResolvedAgent;
  /** Length of the current task brief added to a continuation. Rebuild it after a blocked send. */
  taskBriefLength?: number;
  subagents?: ResolvedSubagents;
  /** The prompt requests background work. This does not certify desktop isolation. */
  backgroundMode?: boolean;
  /** An independent review applies to the executor turn that was current when it was queued. */
  reviewTarget?: { threadId: string; runId: string | null };
  action: 'start' | 'configure' | 'continue';
  changes?: AgentField[];
  /** Only acknowledge the pending legacy reset captured by this turn. */
  resetId?: string;
  /** Used only when a subsequent catalog no longer identifies an option we previously set. */
  previousEffort?: Pick<AgentSelection, 'provider' | 'model' | 'effortKey'>;
  /** Durable intent before the write. Configure can succeed independently of the message. */
  configureTarget?: AgentSelection;
  /** Verified read support at dispatch. Avoid a second catalog and auth session after start. */
  canReadSelection?: boolean;
  /** A queue acknowledgement alone does not identify the run that will produce the answer. */
  delivery?: 'queued' | 'unconfirmed' | 'answered';
  interleaved?: boolean;
  status: 'requested' | 'prepared' | 'sending' | 'sent' | 'blocked' | 'uncertain';
  /** A confirmed discrepancy is different from an unavailable read-back. */
  mismatch?: boolean;
  sent?: AgentSelection;
  confirmed?: AgentSelection;
  reason?: string;
}

/** A failed send does not undo an earlier configuration write. */
export function affectsThreadSelection(snapshot: AgentRunSnapshot | null | undefined) {
  return snapshot?.status === 'sent' || !!snapshot?.configureTarget;
}

/** A manual selection in T3 survives until the corresponding Orchestra setting changes. */
export function continuationChanges(next: ResolvedAgent, previous?: AgentRunSnapshot | null, reset: AgentField[] = []): AgentField[] {
  const last = previous?.requested;
  if (!last) return [...new Set([...next.explicit, ...reset])];
  // Older boards only chose a model when creating a thread. Changing their shared defaults
  // must not turn an ordinary send into a configure call.
  const retry = previous.status !== 'sent' && !!previous.configureTarget;
  if (!retry && !previous.mismatch && last.legacy && next.legacy) return reset;
  return (['provider', 'model', 'effort'] as const).filter((field) =>
    reset.includes(field) ||
    (retry && previous.changes?.includes(field)) ||
    next[field] !== last[field] || next.sources[field] !== last.sources[field] ||
    next.explicit.includes(field) !== last.explicit.includes(field) ||
    (previous.mismatch && previous.sent?.[field] !== undefined && previous.sent[field] !== previous.confirmed?.[field]),
  );
}

/** Without a project selection the CLI cannot turn an existing thread back into a new project-default thread. */
export function continuationIssue(next: ResolvedAgent, changes: AgentField[]) {
  if (changes.includes('provider') && !next.provider && !next.model) {
    return 'T3 does not report the project default for this thread. Pick an account to switch, or keep the thread selection.';
  }
}

/** Both the next-run preview and the server use these checks. No guessing an effort from a model name. */
export function checkAgent(
  agent: ResolvedAgent,
  catalog: T3ModelCatalogView | undefined,
  action: 'start' | 'configure' | 'instruction',
): AgentSelection & { error?: string } {
  const { provider, model, effort } = agent;
  const fail = (error: string) => ({ provider, model, error });
  const caps = catalog?.capabilities;
  if (action === 'configure' && !caps?.configure) {
    return fail('Cannot confirm thread configure support. Update T3 Code or keep the current thread settings.');
  }
  if (!provider && !model && !effort) return { provider, model };
  if (!catalog) return fail('T3 catalog unavailable. Reconnect and refresh, or reset the selection.');
  if (!provider && !model) return fail('Choose an account and model before setting a reasoning level.');
  let account = catalog.providers.find((p) => p.id === (provider ?? catalog.defaultProvider));
  if (!provider && model && agent.legacy && !account?.models.some((m) => m.slug === model)) {
    account = catalog.providers.find((p) => p.models.some((m) => m.slug === model));
  }
  if (!provider && !account) return fail('T3 did not identify the default account. Select an account for this model.');
  if (!account || account.status !== 'ready') return fail(`Account ${provider ?? catalog.defaultProvider} unavailable. Reconnect it or choose another account.`);
  const entry = model ? account.models.find((m) => m.slug === model)
    : account.models.find((m) => m.isDefault) ?? (agent.legacy ? account.models[0] : undefined);
  if (!entry && !model) return fail(`T3 did not identify the default model for ${account.id}. Select a model.`);
  if (!entry || entry.unavailable) return fail(`${model || 'Default model'} unavailable on ${account.id}. Select a compatible model or reset.`);
  if (effort) {
    if (action !== 'instruction' && !(action === 'start' ? caps?.startOptions : caps?.configureOptions)) {
      return fail('This CLI does not confirm --option support. Update T3 Code or select Provider default.');
    }
    if (!entry.effort?.values.includes(effort)) {
      return fail(`Reasoning “${effort}” is not offered for ${account.id} / ${entry.slug}. Choose a listed level or Provider default.`);
    }
  }
  if (action === 'start' && !agent.legacy && !caps?.startSelection) {
    return fail('Cannot confirm --provider and --model support for thread start. Check the T3 CLI or reset the selection.');
  }
  return { provider: account.id, model: entry.slug, ...(effort && { effort, effortKey: entry.effort!.id }) };
}

export function subagentIssue(s: ResolvedSubagents, catalog?: T3ModelCatalogView): string | undefined {
  if (s.mode === 'off' || s.mode === 'managed') {
    return 'T3 cannot enforce subagent limits or disable delegation here. Choose an explicit advisory instruction or Default.';
  }
  if (s.mode === 'instruction') return checkAgent(s, catalog, 'instruction').error;
}
