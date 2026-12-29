// Keep discovery, wire-format parsing and argv generation independent of the task engine.
import { stripVTControlCharacters } from 'node:util';
import { CatalogId, checkAgent, continuationIssue, type AgentField, type AgentSelection, type ResolvedAgent, type T3ModelCatalogView, type T3ModelView } from '@t3-orchestra/shared';

type Capabilities = NonNullable<T3ModelCatalogView['capabilities']>;
export interface ModelOption {
  id: string;
  value: string | boolean;
}

export interface ThreadSelection {
  provider: string;
  model: string;
  options: ModelOption[];
}

const record = (raw: unknown) => raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
const validId = (v: unknown): v is string => typeof v === 'string' && v === v.trim() && CatalogId.safeParse(v).success;
const optionId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z][a-zA-Z0-9._:-]{0,79}$/.test(id);
const isEffort = (id: string) => id === 'reasoningEffort' || id === 'reasoning_effort' || id === 'effort' || id === 'thought_level';

export function cliCapabilities(start: string | null, configure: string | null, thread: string | null): Capabilities {
  // T3 can color individual flags even in a pipe when the parent terminal forces color.
  if (start) start = stripVTControlCharacters(start);
  if (configure) configure = stripVTControlCharacters(configure);
  if (thread) thread = stripVTControlCharacters(thread);
  const has = (help: string, flag: string) => new RegExp(`^\\s*--${flag}(?:\\s|$)`, 'm').test(help);
  const readable = (help: string | null, command: string): help is string =>
    !!help && help.includes(`thread ${command}`) && has(help, 'json');
  const startSelection = readable(start, 'start') ? has(start, 'provider') && has(start, 'model') : null;
  const canConfigure = readable(configure, 'configure') ? has(configure, 'provider') && has(configure, 'model')
    : thread && /^\s*start\s/m.test(thread) && !/^\s*configure\s/m.test(thread) ? false : null;
  return {
    startSelection,
    startOptions: startSelection && start ? has(start, 'option') : startSelection,
    configure: canConfigure,
    configureOptions: canConfigure && configure ? has(configure, 'option') : canConfigure,
  };
}

/** Only expose an unambiguous, selectable reasoning option from orchestrator_capabilities. */
export function modelEffort(options: unknown): T3ModelView['effort'] {
  if (!Array.isArray(options)) return;
  const levels = options.map(record).filter((o) => typeof o.id === 'string' && isEffort(o.id));
  const level = levels[0];
  if (levels.length !== 1 || !level || !optionId(level.id) || !Array.isArray(level.values)) return;
  const values = level.values.filter(validId).filter((id) => id !== 'true' && id !== 'false');
  if (values.length) return { id: level.id, values: [...new Set(values)] };
}

/** configure --json returns the selection itself. Some clients wrap it or use a map for options. */
export function parseThreadSelection(raw: unknown): ThreadSelection {
  const selection = record(record(raw).modelSelection ?? raw);
  const provider = selection.instanceId ?? selection.providerInstanceId;
  const model = selection.model;
  const source = selection.options;
  const invalid = () => new Error('Could not verify the T3 thread settings. Check them in T3 Code.');
  if (!validId(provider) || !validId(model) || (source !== undefined && (!source || typeof source !== 'object'))) throw invalid();
  const entries = Array.isArray(source) ? source : Object.entries(record(source)).map(([id, value]) => ({ id, value }));
  const options: ModelOption[] = [];
  for (const entry of entries) {
    const { id, value } = record(entry);
    if (!optionId(id) || (typeof value !== 'boolean' && !validId(value)) || options.some((o) => o.id === id)) throw invalid();
    options.push({ id, value });
  }
  return { provider, model, options };
}

/** Only selected IDs and the reasoning level may be recorded in a run. */
export function observedSelection(selection: ThreadSelection, key?: string): AgentSelection {
  const levels = selection.options.filter((o) => o.id === key || isEffort(o.id));
  const option = levels[0];
  if (levels.length > 1 || (option && typeof option.value !== 'string')) {
    throw new Error('The thread has ambiguous reasoning options. Check the selected level in T3 Code before sending.');
  }
  return {
    provider: selection.provider, model: selection.model,
    effort: typeof option?.value === 'string' ? option.value : null,
    ...(option && { effortKey: option.id }),
  };
}

export function selectionArgs(selection: ThreadSelection): string[] {
  const { provider, model, options } = parseThreadSelection({ ...selection, instanceId: selection.provider });
  if (options.some((o) => o.value === 'true' || o.value === 'false')) {
    throw new Error('The CLI would change the type of a saved thread option. Adjust the selection in T3 Code before sending.');
  }
  return ['--provider', provider, '--model', model, ...options.flatMap((o) => ['--option', `${o.id}=${o.value}`])];
}

export function verifySelection(expected: ThreadSelection, actual: ThreadSelection): void {
  if (expected.provider !== actual.provider || expected.model !== actual.model ||
    expected.options.length !== actual.options.length ||
    !expected.options.every((o) => actual.options.some((a) => a.id === o.id && a.value === o.value))) {
    throw new Error('T3 did not confirm the exact model and options. Check the thread in T3 Code before trying again.');
  }
}

/** Change only the requested fields. Configure replaces the entire selection, including options. */
export function nextThreadSelection(
  current: ThreadSelection,
  requested: ResolvedAgent,
  changes: AgentField[],
  catalog: T3ModelCatalogView,
  previous?: AgentSelection,
): ThreadSelection {
  const changeAccount = changes.includes('provider');
  const changeModel = changeAccount || changes.includes('model');
  const issue = continuationIssue(requested, changes);
  if (issue) throw new Error(issue);
  if ((!changeAccount && requested.provider && requested.provider !== current.provider) ||
      (!changeModel && requested.model && requested.model !== current.model)) {
    throw new Error('The thread uses a different account or model. Match the selection in T3 or explicitly choose the new pair before sending.');
  }
  const prior = catalog.providers.find((p) => p.id === current.provider)?.models.find((m) => m.slug === current.model);
  if (previous?.effortKey && previous.provider === current.provider && previous.model === current.model &&
    previous.effortKey !== prior?.effort?.id && current.options.some((o) => o.id === previous.effortKey)) {
    throw new Error('The catalog changed and the previous effort option is still active. Check and clear it in T3 Code before sending.');
  }
  const level = observedSelection(current, prior?.effort?.id);
  const target = {
    ...requested,
    legacy: false,
    provider: changeAccount ? requested.provider : current.provider,
    model: changeModel ? requested.model : current.model,
    effort: changes.includes('effort') || requested.explicit.includes('effort') ? requested.effort : level.effort ?? null,
  };
  const { provider, model, effort, effortKey, error } = checkAgent(target, catalog, 'configure');
  if (error || !provider || !model) throw new Error(error ?? 'Select an account and model to configure the thread.');
  // Never carry a speed, permission or custom setting to a different account or silently drop it.
  const options = current.options.filter((o) => o.id !== level.effortKey);
  if (options.length && (provider !== current.provider || model !== current.model)) {
    throw new Error('Other thread options are active. Select the desired model in T3 first so those options are preserved.');
  }
  if (effort && effortKey) options.push({ id: effortKey, value: effort });
  if (options.length && !catalog.capabilities?.configureOptions) {
    throw new Error('This T3 CLI cannot preserve thread options. Update T3 Code before sending.');
  }
  return { provider, model, options };
}
