import { describe, expect, it } from 'vitest';
import {
  AgentSettings, checkAgent, continuationChanges, continuationIssue, mergeAgentSettings, PROVIDER_DEFAULT, resolveAgentSettings,
  resolveSubagents, subagentIssue, type AgentRunSnapshot, type T3ModelCatalogView,
} from './index.ts';

const board = { defaultProvider: 'shared', defaultModel: 'base', reviewerModel: 'critic' };
const catalog: T3ModelCatalogView = {
  defaultProvider: 'a',
  capabilities: { startOptions: true, configure: true, configureOptions: true },
  providers: [
    { id: 'a', name: 'Codex', status: 'ready', models: [
      { slug: 'mini', name: 'Mini', hidden: false, isDefault: false },
      { slug: 'full', name: 'Full', hidden: false, isDefault: true, effort: { id: 'reasoningEffort', values: ['high', 'max'] } },
    ] },
    { id: 'b', name: 'Codex', status: 'ready', models: [
      { slug: 'full', name: 'Full', hidden: false, isDefault: true, effort: { id: 'effort', values: ['auto'] } },
    ] },
  ],
};

describe('agent settings', () => {
  it('leaves shared defaults and the reviewer independent of the executor', () => {
    const task = { providerOverride: 'old', modelOverride: 'old-task' };
    expect(resolveAgentSettings(board, task, 'task')).toMatchObject({ provider: 'old', model: 'old-task', legacy: true });
    expect(resolveAgentSettings(board, { providerOverride: 'old' }, 'task').model).toBeNull();
    const edited = { ...board, agentSettings: { executorProvider: 'a', executorModel: 'full', executorEffort: 'high' } };
    expect(resolveAgentSettings(edited, null, 'task')).toMatchObject({ provider: 'a', model: 'full', effort: 'high' });
    expect(resolveAgentSettings(edited, task, 'review')).toMatchObject({ provider: 'shared', model: 'critic', effort: null });
    expect(resolveAgentSettings(edited, null, 'subagent')).toMatchObject({ provider: null, model: null });
  });

  it('only inherits fields that have no explicit selection', () => {
    const defaults = { executorModel: 'full', executorProvider: 'a', executorEffort: 'max', subagentRoles: 'QA', maxSubagents: 2 };
    const settings = { executorEffort: PROVIDER_DEFAULT, subagentRoles: '', maxSubagents: PROVIDER_DEFAULT, skipAiReview: false } as const;
    const b = { ...board, agentSettings: defaults };
    const t = { agentSettings: settings };
    const resolved = resolveAgentSettings(b, t, 'task');
    expect(resolved).toMatchObject({ model: 'full', effort: null, sources: { provider: 'board', model: 'board', effort: 'task' } });
    expect(resolveSubagents(b, t)).toMatchObject({ maxSubagents: null, roles: '', maxSource: 'task', rolesSource: 'task' });
    const updated = mergeAgentSettings(settings, { executorEffort: null });
    expect(updated?.skipAiReview).toBe(false);
    expect(resolveAgentSettings(b, { agentSettings: updated }, 'task').effort).toBe('max');
    expect(mergeAgentSettings(updated, null)).toBeNull();
    expect(mergeAgentSettings({ ...settings, ...{ future: 42 } }, null)).toEqual({ future: 42 });
  });

  it('checks the effective account, model, CLI command and option, including inherited effort', () => {
    const b = { ...board, agentSettings: { executorProvider: 'a', executorEffort: 'high' } };
    const next = (agentSettings: AgentSettings) => resolveAgentSettings(b, { agentSettings }, 'task');
    expect(checkAgent(next({}), catalog, 'start')).toEqual({ provider: 'a', model: 'full', effortKey: 'reasoningEffort', effort: 'high' });
    for (const change of [{ executorProvider: 'b' }, { executorProvider: 'gone' }, { executorModel: 'mini' }]) {
      expect(checkAgent(next(change), catalog, 'start').error).toBeTruthy();
    }
    expect(checkAgent(next({ executorProvider: 'b', executorEffort: 'auto' }), catalog, 'start').effortKey).toBe('effort');
    expect(checkAgent(next({}), { ...catalog, capabilities: undefined }, 'start').error).toContain('--option');
    expect(checkAgent(next({}), { ...catalog, capabilities: undefined }, 'configure').error).toContain('configure');
    expect(checkAgent(next({}), undefined, 'start').error).toContain('catalog');
    expect(checkAgent(next({ executorEffort: PROVIDER_DEFAULT }), catalog, 'start')).toEqual({ provider: 'a', model: 'full' });
  });

  it('distinguishes an explicit reset, a manual T3 choice and changes to another role', () => {
    const active = resolveAgentSettings(board, { agentSettings: { executorEffort: 'high' } }, 'task');
    const prev: AgentRunSnapshot = { requested: active, action: 'start', status: 'sent' };
    expect(continuationChanges(active, prev)).toEqual([]);
    expect(continuationChanges(active, null)).toEqual(['effort']);
    expect(continuationChanges(resolveAgentSettings(board, null, 'task'), prev)).toEqual(['effort']);
    expect(continuationChanges(resolveAgentSettings(board, null, 'task'), null)).toEqual([]);
    expect(continuationChanges(resolveAgentSettings(board, { agentSettings: { executorEffort: 'high', reviewerModel: 'full' } }, 'task'), prev)).toEqual([]);
  });

  it('keeps advisory requests separate from unsupported strict choices', () => {
    for (const subagentMode of ['off', 'managed', 'ask-off', 'instruction', 'default'] as const) {
      const s = resolveSubagents(board, { agentSettings: { subagentMode } });
      expect(Boolean(subagentIssue(s, catalog))).toBe(subagentMode === 'off' || subagentMode === 'managed');
    }
    for (const input of [{ maxSubagents: 0 }, { maxSubagents: 21 }, { maxSubagents: 1.5 }, { subagentRoles: 'a\nb' },
      { executorProvider: '--help' }, { reviewerModel: 'a & b' }, { executorEffort: 'high --wait' }, { options: ['--wait'] }]) {
      expect(AgentSettings.safeParse(input).success).toBe(false);
    }
  });

  it('leaves legacy threads alone and flags an unresolved project reset before sending', () => {
    const current = resolveAgentSettings(board, null, 'task');
    const legacy = resolveAgentSettings({ ...board, defaultProvider: 'another' }, null, 'task');
    expect(continuationChanges(legacy, { requested: current, action: 'start', status: 'sent' })).toEqual([]);
    const reset = resolveAgentSettings(board, { agentSettings: { executorProvider: PROVIDER_DEFAULT } }, 'task');
    expect(continuationIssue(reset, ['provider'])).toContain('project default');
    expect(continuationIssue(reset, ['effort'])).toBeUndefined();
  });
});
