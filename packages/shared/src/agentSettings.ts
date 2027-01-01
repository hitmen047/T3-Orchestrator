import { z } from 'zod';
import type { T3ModelCatalogView } from './views.ts';

/** null removes an override. A deliberate provider default masks whatever the board chose. */
export const PROVIDER_DEFAULT = '$default';
/** Ask the parent to choose a model for each subtask, strictly within this account. */
export const AUTO_MODEL = '$auto';
export const STRICT_MODEL = 'orchestra-strict-v1';
export const DEFAULT_STRICT_SUBAGENTS = 3;
export const SUBAGENT_MODES = ['default', 'off', 'managed', 'instruction', 'ask-off'] as const;
export const MAX_SUBAGENTS = 20;
export const MAX_SUBAGENT_ROLES = 300;
export const MAX_MODEL_SEARCHES = 6;

// These are catalog identifiers, never flags. The CLI adapter also validates its final arguments.
export const CatalogId = z.string().trim().min(1).max(256).regex(/^(?!.* -)[\p{L}\p{N}_@][\p{L}\p{N}._:/@+~#()\[\] -]*$/u);
const choice = z.union([CatalogId, z.literal(PROVIDER_DEFAULT)]).nullish();
const count = z.union([z.number().int().min(1).max(MAX_SUBAGENTS), z.literal(PROVIDER_DEFAULT)]).nullish();
const roles = z.string().trim().max(MAX_SUBAGENT_ROLES).regex(/^[^\u0000-\u001f]+$|^$/).nullish();

export const SubagentTarget = z.strictObject({
  provider: CatalogId,
  model: z.union([CatalogId, z.literal(AUTO_MODEL)]),
  effort: CatalogId.nullish(),
  variant: CatalogId.nullish(),
}).refine((row) => !(row.effort && row.variant), 'Choose one model option.')
  .refine((row) => row.model !== AUTO_MODEL || !(row.effort || row.variant), 'Choose a specific model before setting model options.');
export type SubagentTarget = z.infer<typeof SubagentTarget>;

export function subagentTargetKey({ provider, model, effort, variant }: SubagentTarget) {
  return JSON.stringify([provider, model, effort, variant]);
}

export const SubagentTargets = z.array(SubagentTarget).min(1).max(MAX_SUBAGENTS).refine(
  (rows) => new Set(rows.map(subagentTargetKey)).size === rows.length,
  'Remove duplicate subagent choices or choose a different model or effort.',
);

export const BoardAgentSettings = z.strictObject({
  executorProvider: choice,
  executorModel: choice,
  executorEffort: choice,
  reviewerProvider: choice,
  reviewerModel: choice,
  reviewerEffort: choice,
  subagentMode: z.enum(SUBAGENT_MODES).nullish(),
  subagentTargets: SubagentTargets.nullish(),
  maxSubagents: count,
  subagentProvider: choice,
  subagentModel: choice,
  subagentEffort: choice,
  subagentRoles: roles,
  reviewerSubagentMode: z.enum(SUBAGENT_MODES).nullish(),
  reviewerSubagentTargets: SubagentTargets.nullish(),
  maxReviewerSubagents: count,
  reviewerSubagentRoles: roles,
});

export const AgentSettings = BoardAgentSettings.extend({
  skipAiReview: z.boolean().nullish(),
  backgroundMode: z.boolean().nullish(),
});
export type AgentSettings = z.infer<typeof AgentSettings>;
export type AgentRole = 'task' | 'review' | 'subagent' | 'findings';
export type SettingSource = 'task' | 'board' | 'default';
export type SubagentMode = (typeof SUBAGENT_MODES)[number];
export function isStrictMode(mode: SubagentMode | undefined) {
  return mode === 'managed' || mode === 'off';
}
export type AgentField = 'provider' | 'model' | 'effort';

/** Each parent owns four independent, inheritable fields. Only workers have legacy single preferences. */
export const SUBAGENT_KEYS = {
  task: { mode: 'subagentMode', targets: 'subagentTargets', limit: 'maxSubagents', roles: 'subagentRoles' },
  review: { mode: 'reviewerSubagentMode', targets: 'reviewerSubagentTargets', limit: 'maxReviewerSubagents', roles: 'reviewerSubagentRoles' },
} as const;

function hasSingleTarget(settings?: AgentSettings | null) {
  return settings?.subagentProvider != null || settings?.subagentModel != null || settings?.subagentEffort != null;
}

export function mergeAgentSettings(base: AgentSettings | null | undefined, patch: AgentSettings | null | undefined): AgentSettings | null {
  const merged = { ...base };
  for (const key of Object.keys(AgentSettings.shape) as (keyof AgentSettings)[]) {
    const value = patch === null ? null : patch?.[key];
    if (value === null) delete merged[key];
    else if (value !== undefined) Object.assign(merged, { [key]: value });
  }
  // The original worker preference and its replacement list are mutually exclusive.
  if (patch?.subagentTargets) {
    delete merged.subagentProvider;
    delete merged.subagentModel;
    delete merged.subagentEffort;
  } else if (hasSingleTarget(patch)) delete merged.subagentTargets;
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
  /** Missing on historical snapshots and single-preference executor turns. */
  targets?: SubagentTarget[];
  targetsSource?: SettingSource;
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
export function resolveAgentSettings(board: BoardInput, task: TaskInput | null, role: Exclude<AgentRole, 'findings'>): ResolvedAgent {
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

export function resolveSubagents(board: BoardInput, task: TaskInput | null, parent: 'task' | 'review' = 'task'): ResolvedSubagents {
  const b = board.agentSettings;
  const t = task?.agentSettings;
  const { mode: modeKey, targets: targetsKey, limit: maxKey, roles: rolesKey } = SUBAGENT_KEYS[parent];
  const max = t?.[maxKey] ?? b?.[maxKey];
  // An existing card's own single worker preference wins over a new board list.
  const targets = t?.[targetsKey] ?? (parent === 'task' && hasSingleTarget(t) ? null : b?.[targetsKey]);
  const single = parent === 'task' && !targets;
  return {
    ...resolveAgentSettings(single ? board : { ...board, agentSettings: null }, single ? task : null, 'subagent'),
    ...(targets && { targets, targetsSource: source(t?.[targetsKey], b?.[targetsKey]) }),
    mode: t?.[modeKey] ?? b?.[modeKey] ?? 'default',
    maxSubagents: typeof max === 'number' ? max : null,
    roles: t?.[rolesKey] ?? b?.[rolesKey] ?? '',
    modeSource: source(t?.[modeKey], b?.[modeKey]),
    maxSource: source(t?.[maxKey], b?.[maxKey]),
    rolesSource: source(t?.[rolesKey], b?.[rolesKey]),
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
  strict?: {
    provider: string;
    /** Integrity check for crash recovery, never the one-use ACP turn reference itself. */
    messageDigest?: string;
    resultDigest?: string;
    status: 'waiting' | 'running' | 'completed' | 'failed';
    error?: string;
    calls: {
      role: 'executor' | 'worker' | 'reviewer' | 'review-helper';
      provider: string;
      model: string;
      effort?: string;
      status: 'running' | 'completed' | 'failed' | 'denied';
      reason?: string;
    }[];
  };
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
export function continuationChanges(next: ResolvedAgent, previous?: AgentRunSnapshot | null,
  reset: AgentField[] = [], mode?: SubagentMode): AgentField[] {
  const strict = isStrictMode(mode);
  if (strict || isStrictMode(previous?.subagents?.mode)) {
    // A new subscription inside the same verified ACP transport changes only the local
    // dispatch plan. Entering or leaving Strict must switch the entire T3 selection.
    if (strict && previous?.strict && previous.status === 'sent' && !previous.mismatch) return [];
    return ['provider', 'model', 'effort'];
  }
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

/** Auto is a routing instruction, never a catalog search or a provider default. */
export function subagentModels(s: ResolvedSubagents): string[] {
  if (s.targets) return s.targets.map((t) => t.model).filter((model) => model !== AUTO_MODEL);
  return s.model ? [s.model] : [];
}

export function needsSubagentCatalog(s: ResolvedSubagents): boolean {
  return isStrictMode(s.mode) || s.mode === 'instruction' && !!(s.targets || s.provider || s.model || s.effort);
}

/** Each MCP session and HTTP request is bounded. A card can have more than six different model IDs. */
export async function catalogForModels(
  models: readonly (string | null | undefined)[],
  read: (batch: string[]) => Promise<T3ModelCatalogView>,
): Promise<T3ModelCatalogView> {
  const ids = [...new Set(models.filter((m): m is string => !!m && m !== AUTO_MODEL))];
  const catalog = await read(ids.splice(0, MAX_MODEL_SEARCHES));
  let providers = catalog.providers;
  while (ids.length) {
    const batch = ids.splice(0, MAX_MODEL_SEARCHES).filter((id) => {
      const listed = (p: typeof providers[number]) => p.models.some((m) => m.slug === id);
      return !providers.some(listed) || providers.some((p) => p.omittedModels && !listed(p));
    });
    if (!batch.length) continue;
    const extra = await read(batch);
    providers = providers.map((p) => {
      const matches = extra.providers.find((other) => other.id === p.id);
      if (matches?.status !== 'ready') return { ...p, status: 'unavailable' };
      const known = new Set(p.models.map((m) => m.slug));
      const added = matches.models.filter((m) => !known.has(m.slug));
      return { ...p, models: [...p.models, ...added], omittedModels: Math.max(0, (p.omittedModels ?? 0) - added.length) || undefined };
    });
  }
  return { ...catalog, providers };
}

function strictSetupIssue(catalog?: T3ModelCatalogView) {
  if (catalog?.strict?.error) return catalog.strict.error;
  if (!catalog?.strict?.provider) return 'Connect the local Orchestra ACP provider to use strict mode.';
  if (!catalog.capabilities?.startSelection) return 'Strict mode requires T3 thread start with an explicit provider and model.';
}

export function strictParentIssue(parent: ResolvedAgent, catalog?: T3ModelCatalogView) {
  const setup = strictSetupIssue(catalog);
  if (setup) return setup;
  if (!parent.provider || !parent.model) return 'Choose a specific account and model for the main agent in strict mode.';
  const account = catalog?.strict?.accounts.find((a) => a.provider === parent.provider);
  if (!account?.models.includes(parent.model)) return 'This account and model are not connected to Orchestra for strict mode.';
  return checkAgent({ ...parent, legacy: false }, catalog, 'instruction').error;
}

export function subagentIssue(s: ResolvedSubagents, catalog?: T3ModelCatalogView, parent: 'task' | 'review' = 'task'): string | undefined {
  if (isStrictMode(s.mode)) {
    const setup = strictSetupIssue(catalog);
    if (setup || s.mode === 'off') return setup;
    if (!s.targets?.length) return 'Add at least one allowed subagent or turn subagents off.';
  } else if (s.mode !== 'instruction') return;
  if (!s.targets) {
    return parent === 'review' ? 'Select a reviewer account.' : checkAgent(s, catalog, 'instruction').error;
  }
  const parsed = SubagentTargets.safeParse(s.targets);
  if (!parsed.success) return parsed.error.issues[0]?.message;
  if (!catalog) return 'T3 catalog unavailable. Reconnect and refresh, or disable these subagents.';
  for (const [i, target] of s.targets.entries()) {
    const name = `${parent === 'review' ? 'Reviewer' : 'Worker'} ${i + 1}`;
    const account = catalog.providers.find((p) => p.id === target.provider);
    if (s.mode === 'managed') {
      const bound = catalog.strict?.accounts.find((a) => a.provider === target.provider);
      if (!bound?.models.length || (target.model === AUTO_MODEL
        ? !account?.models.some((m) => !m.hidden && !m.unavailable && bound.models.includes(m.slug))
        : !bound.models.includes(target.model))) {
        return `${name} · This account and model are not connected for strict mode.`;
      }
      if (target.variant) return `${name} · Strict mode does not support provider variants.`;
    }
    if (target.model === AUTO_MODEL) {
      if (account?.status !== 'ready' || !account.models.some((m) => !m.hidden && !m.unavailable)) {
        return `${name} · No available models on ${target.provider}. Reconnect or select another account.`;
      }
    } else {
      const issue = checkAgent({ ...s, ...target, effort: target.effort ?? null, legacy: false }, catalog, 'instruction').error;
      if (issue) return `${name} · ${issue}`;
      if (target.variant && !account?.models.find((m) => m.slug === target.model)?.variants?.includes(target.variant)) {
        return `${name} · Variant “${target.variant}” is unavailable on ${target.provider} / ${target.model}.`;
      }
    }
  }
}
