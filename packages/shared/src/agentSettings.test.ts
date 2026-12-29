import { describe, expect, it } from 'vitest';
import {
  AUTO_MODEL, AgentSettings, catalogForModels, checkAgent, continuationChanges, continuationIssue, mergeAgentSettings, PROVIDER_DEFAULT, resolveAgentSettings,
  resolveSubagents, subagentIssue, subagentModels, type AgentRunSnapshot, type T3ModelCatalogView,
} from './index.ts';

const board = { defaultProvider: 'shared', defaultModel: 'base', reviewerModel: 'critic' };
const catalog: T3ModelCatalogView = {
  defaultProvider: 'a',
  capabilities: { startSelection: true, startOptions: true, configure: true, configureOptions: true },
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

  it('keeps blank legacy choices inherited and ignores masked advanced defaults', () => {
    const blank = resolveAgentSettings(board, { providerOverride: '', modelOverride: '' }, 'task');
    expect(blank).toMatchObject({ legacy: true, provider: 'shared', model: 'base', sources: { provider: 'board', model: 'board' } });
    const advanced = { ...board, agentSettings: { executorProvider: 'b', executorModel: 'full' } };
    const old = resolveAgentSettings(advanced, { providerOverride: 'a', modelOverride: 'mini' }, 'task');
    expect(old).toMatchObject({ provider: 'a', model: 'mini', legacy: true, explicit: [] });
    expect(resolveAgentSettings(advanced, { providerOverride: 'a' }, 'task')).toMatchObject({ legacy: true, model: null });
    expect(continuationChanges(old, null, ['provider'])).toEqual(['provider']);
    expect(continuationChanges(blank, { requested: old, action: 'start', status: 'sent' }, ['model'])).toEqual(['model']);
  });

  it('does not guess an account or model from an incomplete catalog', () => {
    const short = { ...catalog, defaultProvider: null, providers: catalog.providers.map((p) => ({
      ...p, omittedModels: 2, models: p.models.map((m) => ({ ...m, isDefault: false })),
    })) };
    const base = { ...board, defaultProvider: null, defaultModel: null };
    const pick = (agentSettings: AgentSettings) => checkAgent(resolveAgentSettings(base, { agentSettings }, 'task'), short, 'start');
    expect(pick({ executorProvider: 'a' }).error).toMatch(/default model/);
    expect(pick({ executorModel: 'full' }).error).toMatch(/default account/);
    expect(pick({ executorProvider: 'b', executorModel: 'full' })).toEqual({ provider: 'b', model: 'full' });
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

  it('requires confirmed first-turn flags for an explicit pair even without a reasoning option', () => {
    const pair = resolveAgentSettings(board, { agentSettings: { executorProvider: 'a', executorModel: 'mini' } }, 'task');
    for (const startSelection of [false, null]) {
      const stale = { ...catalog, capabilities: { ...catalog.capabilities!, startSelection, startOptions: false } };
      expect(checkAgent(pair, stale, 'start').error).toContain('--provider');
      expect(checkAgent(pair, stale, 'configure').error).toBeUndefined();
      expect(checkAgent(pair, stale, 'instruction').error).toBeUndefined();
    }
    const old = { ...catalog, capabilities: { ...catalog.capabilities!, startOptions: false } };
    expect(checkAgent(pair, old, 'start').error).toBeUndefined();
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

  it('requires the local ACP connection only for strict choices', () => {
    for (const subagentMode of ['off', 'managed', 'ask-off', 'instruction', 'default'] as const) {
      const s = resolveSubagents(board, { agentSettings: { subagentMode } });
      expect(Boolean(subagentIssue(s, catalog))).toBe(subagentMode === 'off' || subagentMode === 'managed');
    }
    for (const input of [{ maxSubagents: 0 }, { maxSubagents: 21 }, { maxSubagents: 1.5 }, { subagentRoles: 'a\nb' },
      { executorProvider: '--help' }, { reviewerModel: 'a & b' }, { executorEffort: 'high --wait' }, { options: ['--wait'] }]) {
      expect(AgentSettings.safeParse(input).success).toBe(false);
    }
  });

  it('inherits worker and review lists independently and resets each override as a whole', () => {
    const workers = [{ provider: 'a', model: 'full', effort: 'high' }, { provider: 'a', model: 'mini' }];
    const reviewers = [{ provider: 'b', model: AUTO_MODEL }];
    const agentSettings: AgentSettings = {
      subagentMode: 'instruction', subagentTargets: workers, maxSubagents: 2, subagentRoles: 'Tests',
      reviewerSubagentMode: 'instruction', reviewerSubagentTargets: reviewers, maxReviewerSubagents: 1, reviewerSubagentRoles: 'QA',
    };
    const b = { ...board, agentSettings };
    const patch: AgentSettings = { subagentMode: 'ask-off', reviewerSubagentTargets: [workers[0]!] };
    const t = { agentSettings: patch };
    expect(resolveSubagents(b, t)).toMatchObject({
      mode: 'ask-off', targets: workers, targetsSource: 'board', roles: 'Tests', maxSubagents: 2,
    });
    expect(resolveSubagents(b, t, 'review')).toMatchObject({
      mode: 'instruction', targets: [workers[0]], targetsSource: 'task', roles: 'QA', maxSubagents: 1,
    });
    const reset = mergeAgentSettings(patch, { reviewerSubagentTargets: null });
    expect(resolveSubagents(b, { agentSettings: reset }, 'review').targets).toEqual(reviewers);
    expect(resolveSubagents(b, { agentSettings: { subagentProvider: 'b', subagentModel: 'full' } }).targets).toBeUndefined();
    const old = mergeAgentSettings(agentSettings, { subagentProvider: 'b', subagentModel: 'full' });
    expect(old).not.toHaveProperty('subagentTargets');
    expect(mergeAgentSettings(old, { subagentTargets: workers })).toEqual(agentSettings);
  });

  it('validates every entry on its own account and permits Auto without a default model', () => {
    const targets = [{ provider: 'a', model: 'full', effort: 'high' }, { provider: 'b', model: AUTO_MODEL }];
    const s = resolveSubagents(board, { agentSettings: { subagentMode: 'instruction', subagentTargets: targets } });
    const short = { ...catalog, defaultProvider: null, providers: catalog.providers.map((p) => ({
      ...p, models: p.models.map((m) => ({ ...m, isDefault: false })),
    })) };
    expect(subagentIssue(s, short)).toBeUndefined();
    expect(subagentModels(s)).toEqual(['full']);
    expect(subagentIssue({ ...s, targets: [...targets, { provider: 'b', model: 'full', effort: 'high' }] }, catalog)).toMatch(/Worker 3.*Reasoning/);
    expect(subagentIssue({ ...s, targets: [{ provider: 'b', model: 'mini' }] }, catalog, 'review')).toMatch(/Reviewer 1.*unavailable/);
    expect(subagentIssue(s, { ...short, providers: short.providers.slice(0, 1) })).toMatch(/Worker 2.*on b/);
    expect(subagentIssue({ ...s, mode: 'ask-off' }, undefined)).toBeUndefined();
    expect(subagentIssue({ ...s, targets: undefined }, catalog, 'review')).toMatch(/reviewer account/);
    for (const invalid of [[], [{ model: AUTO_MODEL }], [{ provider: 'a', model: AUTO_MODEL, effort: 'high' }],
      [{ provider: 'a', model: AUTO_MODEL, variant: 'high' }], [{ provider: 'a', model: 'full', effort: 'high', variant: 'high' }],
      [{ provider: '--flag', model: 'mini' }], [{ provider: 'a', model: 'full', options: {} }], [...targets, targets[0]],
      Array.from({ length: 21 }, (_, i) => ({ provider: 'a', model: 'test-' + i }))]) {
      expect(AgentSettings.safeParse({ subagentTargets: invalid }).success).toBe(false);
      expect(AgentSettings.safeParse({ reviewerSubagentTargets: invalid }).success).toBe(false);
    }
  });

  it('collects more than six shortlisted models in bounded searches without mixing accounts or mutating the cache', async () => {
    const ids = Array.from({ length: 14 }, (_, i) => 'model-' + i);
    const batches: string[][] = [];
    const result = await catalogForModels([null, AUTO_MODEL, ...ids, ids[1]], async (batch) => {
      batches.push(batch);
      return { ...catalog, providers: catalog.providers.map((p) => ({
        ...p, omittedModels: ids.length - batch.length,
        models: [...p.models, ...batch.map((slug) => ({ slug, name: p.id, isDefault: false, hidden: false }))],
      })) };
    });
    expect(batches.map((b) => b.length)).toEqual([6, 6, 2]);
    expect(batches.flat()).toEqual(ids);
    for (const p of result.providers) {
      expect(p.models.filter((m) => m.name === p.id).map((m) => m.slug)).toEqual(ids);
      expect(p.omittedModels).toBeUndefined();
    }
    expect(catalog.providers[0]?.models).toHaveLength(2);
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
