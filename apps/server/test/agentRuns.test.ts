import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUTO_MODEL, PROVIDER_DEFAULT, type AgentSettings } from '@t3-orchestra/shared';
import { runs, tasks } from '../src/db/schema.ts';
import { taskDetailView } from '../src/db/views.ts';
import { runAction } from '../src/engine/actions.ts';
import { patchBoard } from '../src/engine/boards.ts';
import { insertRun, launchRun, modelFor, recoverStartingRun } from '../src/engine/runs.ts';
import { applyTransition } from '../src/engine/transitions.ts';
import { patchTask } from '../src/engine/tasks.ts';
import { T3CliError, type StartThreadOptions } from '../src/t3/T3Client.ts';
import { implDone, reviewChanges, reviewPass, setup, type Harness } from './harness.ts';

const executor = { executorProvider: 'codex', executorModel: 'gpt-5.5', executorEffort: 'high' };
const reviewer = { reviewerProvider: 'claudeAgent', reviewerModel: 'claude-opus-5-5', reviewerEffort: 'medium' };
const advice: AgentSettings = {
  subagentMode: 'instruction', subagentProvider: 'codex', subagentModel: 'gpt-5.5-mini', subagentEffort: 'low',
  maxSubagents: 2, subagentRoles: 'Review tests',
};
const started = { provider: 'codex', model: 'gpt-5.5', effort: { id: 'reasoningEffort', value: 'high' } };
const title = 'Проверка работы с карточкой';
let h: Harness;
afterEach(() => h?.cleanup());

function calls(op: string) {
  return h.fake.calls.filter((c) => c.op === op).map((c) => c.args as StartThreadOptions);
}

async function humanReview(settings: AgentSettings = executor) {
  h = await setup({ board: { aiReview: false, agentSettings: settings } });
  const t = h.newTask({ title });
  await runAction(h.ctx, t.id, 'start', {});
  await h.finish(t.id, implDone());
  expect(h.task(t.id).stage).toBe('human_review');
  return h.task(t.id);
}

describe('agent run snapshots', () => {
  it('keeps the old provider, model and prompts for legacy clients with no new CLI dependencies', async () => {
    h = await setup({ board: { defaultProvider: 'shared', defaultModel: 'base', reviewerModel: 'critic', plannerModel: 'plan' } });
    const catalog = vi.spyOn(h.fake, 'modelCatalog').mockRejectedValue(new Error('old client'));
    const task = h.newTask({ title, providerOverride: 'old', modelOverride: 'special' });
    expect(modelFor(h.board, task, 'plan')).toEqual({ provider: 'shared', model: 'plan' });
    await runAction(h.ctx, task.id, 'start', {});
    expect(calls('start')[0]).toMatchObject({ provider: 'old', model: 'special' });
    expect(calls('start')[0]!.message).not.toContain('Subagents (advisory)');
    expect(calls('start')[0]!.message).not.toContain('Background mode');
    expect(h.openRun(task.id)?.agentRun).not.toHaveProperty('backgroundMode');
    await h.finish(task.id, implDone());
    expect(calls('start')[1]).toMatchObject({ provider: 'shared', model: 'critic' });
    await h.finish(task.id, reviewPass());
    const thread = h.fake.get(h.task(task.id).threadId!);
    thread.detail.model = 'manually-set';
    await patchBoard(h.ctx, h.board.id, { defaultModel: 'changed', defaultProvider: 'another' });
    await runAction(h.ctx, task.id, 'send-message', { text: 'next' });
    expect(thread.detail.model).toBe('manually-set');
    expect(catalog).not.toHaveBeenCalled();
    expect(calls('configure')).toEqual([]);
  });

  it('does not reconfigure a manual thread when the old card masks the edited board fields', async () => {
    h = await setup({ board: { aiReview: false } });
    const task = h.newTask({ title, providerOverride: 'codex', modelOverride: 'gpt-5.5' });
    await runAction(h.ctx, task.id, 'start', {});
    await h.finish(task.id, implDone());
    const thread = h.fake.get(h.task(task.id).threadId!);
    thread.detail.providerInstanceId = 'codex-work';
    await patchBoard(h.ctx, h.board.id, { agentSettings: { executorProvider: 'codex', executorModel: 'gpt-5.5-mini' } });
    const catalog = vi.spyOn(h.fake, 'agentCatalog');
    await runAction(h.ctx, task.id, 'request-changes', { text: 'go' });
    expect(thread.detail.providerInstanceId).toBe('codex-work');
    expect(catalog).not.toHaveBeenCalled();
    expect(calls('configure')).toHaveLength(0);
    expect(calls('send')).toHaveLength(1);
  });

  it.each([true, false])('applies a cleared legacy override once, also on migrated cards (pre-upgrade %s)', async (migrated) => {
    h = await setup({ board: { aiReview: false, defaultProvider: 'codex', defaultModel: 'gpt-5.5' } });
    const task = h.newTask({ title, providerOverride: 'codex-work', modelOverride: 'gpt-5.5' });
    await runAction(h.ctx, task.id, 'start', {});
    await h.finish(task.id, implDone());
    if (migrated) h.db.update(runs).set({ agentRun: null }).where(eq(runs.taskId, task.id)).run();
    const original = h.task(task.id);
    patchTask(h.ctx, task.id, { agentSettings: { executorProvider: null, executorModel: null } });
    expect(taskDetailView(h.db, task.id, { staleAfterMinutes: 15 })).toMatchObject({
      agentSettings: null, providerOverride: null, modelOverride: null, pendingAgentReset: ['provider', 'model'],
    });
    await patchBoard(h.ctx, h.board.id, { defaultModel: 'gpt-5.5-mini' });
    expect(calls('configure')).toHaveLength(0);
    await runAction(h.ctx, task.id, 'request-changes', { text: 'switch to board' });
    expect(calls('configure')).toMatchObject([{ provider: 'codex', model: 'gpt-5.5-mini', threadId: original.threadId }]);
    expect(h.task(task.id)).toMatchObject({ threadId: original.threadId, agentSettings: null, branch: original.branch });
    await h.finish(task.id, implDone());
    const thread = h.fake.get(original.threadId!);
    thread.detail.model = 'gpt-5.5';
    await runAction(h.ctx, task.id, 'send-message', { text: 'keep manual' });
    expect(thread.detail.model).toBe('gpt-5.5');
    expect(calls('configure')).toHaveLength(1);
  });

  it.each([true, false])('retains the reset when settings were saved several times before sending (first reset %s)', async (clearFirst) => {
    h = await setup({ board: { aiReview: false, defaultProvider: 'codex', defaultModel: 'gpt-5.5' } });
    const task = h.newTask({ title, providerOverride: 'codex-work', modelOverride: 'gpt-5.5' });
    await runAction(h.ctx, task.id, 'start', {});
    await h.finish(task.id, implDone());
    h.db.update(runs).set({ agentRun: null }).where(eq(runs.taskId, task.id)).run();
    if (clearFirst) patchTask(h.ctx, task.id, { agentSettings: { executorProvider: null } });
    patchTask(h.ctx, task.id, { agentSettings: { executorProvider: 'codex' } });
    patchTask(h.ctx, task.id, { agentSettings: { executorProvider: null } });
    expect(taskDetailView(h.db, task.id, { staleAfterMinutes: 15 })!.pendingAgentReset).toEqual(['provider']);
    await runAction(h.ctx, task.id, 'request-changes', { text: 'apply latest' });
    expect(calls('configure')).toMatchObject([{ provider: 'codex', model: 'gpt-5.5' }]);
    expect(h.task(task.id).agentSettings).toBeNull();
  });

  it.each(['account', 'model'])('blocks an effort-only edit on an unexpected manual %s', async (field) => {
    const t = await humanReview();
    const thread = h.fake.get(t.threadId!);
    if (field === 'account') thread.detail.providerInstanceId = 'codex-work';
    else thread.detail.model = 'gpt-5.5-mini';
    patchTask(h.ctx, t.id, { agentSettings: { executorEffort: 'medium' } });
    await runAction(h.ctx, t.id, 'request-changes', { text: 'do not deliver' });
    expect(h.task(t.id).lastMessage).toContain('different account or model');
    expect(calls('configure')).toHaveLength(0);
    expect(calls('send')).toHaveLength(0);
  });

  it('requests background work for the entire review loop and can return to normal in the same thread', async () => {
    h = await setup({ board: { autoRun: true } });
    const catalog = vi.spyOn(h.fake, 'agentCatalog');
    const t = h.newTask({ title, agentSettings: { backgroundMode: true } });
    await runAction(h.ctx, t.id, 'move-to-ready', {});
    await h.engine.scheduler.run();
    const thread = h.task(t.id).threadId;
    await h.finish(t.id, implDone());
    await h.finish(t.id, reviewChanges());
    await h.finish(t.id, implDone());
    await h.finish(t.id, reviewPass());
    const history = taskDetailView(h.db, t.id, { staleAfterMinutes: 15 })!.runs;
    expect(history.map((run) => run.kind)).toEqual(['implement', 'review', 'fix', 'review']);
    const starts = calls('start');
    const delivered = [starts[0], starts[1], calls('send')[0], starts[2]];
    for (const [i, run] of history.entries()) {
      expect(run.agentRun).toMatchObject({ backgroundMode: true, status: 'sent' });
      expect(delivered[i]?.message).toBe(run.promptText);
      expect(run.promptText.match(/Background mode \(this turn only\)/g)).toHaveLength(1);
      for (const part of ['builds, tests, checks and reviews', 'Never take focus or control', 'headless', 'every subagent or T3 delegation prompt', 'skip it and explain why']) {
        expect(run.promptText).toContain(part);
      }
      expect(run.promptText).not.toContain('Subagents (advisory)');
    }
    patchTask(h.ctx, t.id, { agentSettings: { backgroundMode: null } });
    await runAction(h.ctx, t.id, 'request-changes', { text: 'Ordinary follow-up' });
    expect(calls('send')[1]!.message).not.toContain('Background mode');
    expect(calls('send')[1]!.message).toContain('Ordinary follow-up');
    expect(h.task(t.id).threadId).toBe(thread);
    expect(h.runsOf(t.id)[0]!.agentRun?.backgroundMode).toBe(true);
    expect(h.openRun(t.id)?.agentRun).not.toHaveProperty('backgroundMode');
    // A change during implementation applies to the next review, never to a turn already sent.
    patchTask(h.ctx, t.id, { agentSettings: { backgroundMode: true } });
    expect(h.openRun(t.id)?.promptText).not.toContain('Background mode');
    await h.finish(t.id, implDone());
    expect(calls('start')[3]!.message).toContain('Background mode');
    await h.finish(t.id, reviewPass());
    patchTask(h.ctx, t.id, { agentSettings: { backgroundMode: false } });
    await runAction(h.ctx, t.id, 'rerun-review', {});
    expect(calls('start')[4]!.message).not.toContain('Background mode');
    expect(catalog).not.toHaveBeenCalled();
    expect(calls('configure')).toHaveLength(0);
  });

  it('saves overrides before Auto-run and freezes the request across board edits and duplicate launches', async () => {
    h = await setup({ board: { autoRun: true, agentSettings: { ...executor, ...advice } } });
    const task = h.newTask({ title, agentSettings: { executorProvider: 'codex-work', backgroundMode: true } });
    await runAction(h.ctx, task.id, 'move-to-ready', {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = h.fake.modelCatalog.bind(h.fake);
    vi.spyOn(h.fake, 'modelCatalog').mockImplementationOnce(async () => { await gate; return original(); });
    const running = h.engine.scheduler.run();
    const queued = h.openRun(task.id)!;
    patchTask(h.ctx, task.id, { agentSettings: { backgroundMode: null } });
    expect(queued.agentRun?.requested).toMatchObject({ provider: 'codex-work', effort: 'high', sources: { provider: 'task', effort: 'board' } });
    await launchRun(h.ctx, queued.id);
    await patchBoard(h.ctx, h.board.id, { agentSettings: { executorEffort: 'medium', maxSubagents: 4 } });
    release();
    await running;
    expect(calls('start')).toHaveLength(1);
    expect(calls('start')[0]).toMatchObject({ ...started, provider: 'codex-work' });
    expect(calls('start')[0]!.message).toContain('Background mode');
    expect(calls('send')).toEqual([]);
    const snapshot = taskDetailView(h.db, task.id, { staleAfterMinutes: 15 })!.runs[0]!.agentRun!;
    expect(snapshot).toMatchObject({
      status: 'sent', subagents: { maxSubagents: 2 },
      confirmed: { provider: 'codex-work', effort: 'high', effortKey: 'reasoningEffort' },
    });
    await launchRun(h.ctx, queued.id);
    expect(calls('start')).toHaveLength(1);
  });

  it('runs Review → Fix → Review on distinct accounts and respects edits while running', async () => {
    h = await setup({ board: { agentSettings: { ...executor, ...reviewer, ...advice }, defaultProvider: 'planner-account', plannerModel: 'plan' } });
    const t = h.newTask({ title });
    expect(modelFor(h.board, t, 'plan')).toEqual({ provider: 'planner-account', model: 'plan' });
    await runAction(h.ctx, t.id, 'start', {});
    const taskThread = h.task(t.id).threadId;
    patchTask(h.ctx, t.id, { agentSettings: { executorEffort: 'medium' } });
    expect(calls('configure')).toEqual([]);
    await h.finish(t.id, implDone());
    expect(calls('start')[0]).toMatchObject(started);
    const review = { provider: 'claudeAgent', model: 'claude-opus-5-5', effort: { id: 'effort', value: 'medium' } };
    expect(calls('start')[1]).toMatchObject(review);
    await h.finish(t.id, reviewChanges());
    expect(calls('configure')).toMatchObject([{ threadId: taskThread, provider: 'codex', options: [{ id: 'reasoningEffort', value: 'medium' }] }]);
    expect(calls('send')[0]!.message.match(/Subagents \(advisory\)/g)).toHaveLength(1);
    await h.finish(t.id, implDone());
    expect(calls('start')[2]).toMatchObject(review);
    for (const r of calls('start').slice(1)) expect(r.message).not.toContain('Subagents (advisory)');
    await h.finish(t.id, reviewPass());
    patchTask(h.ctx, t.id, { agentSettings: { reviewerEffort: 'high' } });
    await runAction(h.ctx, t.id, 'rerun-review', {});
    expect(calls('start')[3]).toMatchObject({ ...review, effort: { id: 'effort', value: 'high' } });
    expect(h.task(t.id).threadId).toBe(taskThread);
  });

  it('routes workers only to execution and fixes, and read-only subagents only to AI review', async () => {
    const workers = [
      { provider: 'codex', model: 'gpt-5.5-mini', effort: 'low' },
      { provider: 'codex', model: 'gpt-5.5', effort: 'high' },
      { provider: 'codex-work', model: AUTO_MODEL },
    ];
    const reviewers = [{ provider: 'claudeAgent', model: 'claude-opus-5-5', effort: 'medium' }];
    h = await setup({ board: { autoRun: true, agentSettings: {
      subagentMode: 'instruction', subagentTargets: workers, maxSubagents: 2, subagentRoles: 'Build tests',
      reviewerSubagentMode: 'instruction', reviewerSubagentTargets: reviewers, maxReviewerSubagents: 1, reviewerSubagentRoles: 'Read diffs',
    } } });
    const read = vi.spyOn(h.fake, 'agentCatalog');
    const t = h.newTask({ title, agentSettings: { backgroundMode: true } });
    await runAction(h.ctx, t.id, 'move-to-ready', {});
    await h.engine.scheduler.run();
    const first = calls('start')[0]!;
    expect(first.message).toContain('only worker subtasks');
    expect(first.message).toContain('at most 2');
    expect(first.message).toContain('Build tests');
    expect(first.message).toContain('providerInstanceId "codex", model "gpt-5.5-mini", reasoning effort "low"');
    expect(first.message).toContain('providerInstanceId "codex", model "gpt-5.5", reasoning effort "high"');
    expect(first.message).toContain('providerInstanceId "codex-work", Auto');
    expect(first.message).not.toContain('claudeAgent');
    expect(first.message).not.toContain('Read diffs');
    expect(first.message).not.toContain(AUTO_MODEL);
    expect(read).toHaveBeenCalledWith(true, ['gpt-5.5-mini', 'gpt-5.5']);
    expect(first.provider).toBeNull();
    expect(first.model).toBeNull();
    await h.finish(t.id, implDone());
    const review = calls('start')[1]!.message;
    expect(review).toContain('read-only review checks');
    expect(review).toContain('Never ask them to edit files');
    expect(review).toContain('at most 1');
    expect(review).toContain('Read diffs');
    expect(review).toContain('providerInstanceId "claudeAgent", model "claude-opus-5-5", reasoning effort "medium"');
    expect(review).not.toContain('codex');
    expect(review).not.toContain('Build tests');
    expect(h.openRun(t.id)?.agentRun?.reviewTarget?.threadId).toBe(h.task(t.id).threadId);
    patchTask(h.ctx, t.id, { agentSettings: { reviewerSubagentMode: 'ask-off' } });
    await h.finish(t.id, reviewChanges());
    const fix = calls('send')[0]!.message;
    expect(fix).toContain('only worker subtasks');
    expect(fix).not.toContain('claudeAgent');
    await h.finish(t.id, implDone());
    const rereview = calls('start')[2]!.message;
    expect(rereview).toContain('work alone');
    expect(rereview).not.toContain('providerInstanceId');
    await h.finish(t.id, reviewPass());
    const history = taskDetailView(h.db, t.id, { staleAfterMinutes: 15 })!.runs;
    expect(history.map((r) => r.agentRun?.subagents?.targets)).toEqual([workers, reviewers, workers, reviewers]);
    expect(history.map((r) => r.agentRun?.subagents?.mode)).toEqual(['instruction', 'instruction', 'instruction', 'ask-off']);
    for (const prompt of [first.message, review, fix, rereview]) {
      expect(prompt.match(/Subagents \(advisory\)/g)).toHaveLength(1);
      expect(prompt.match(/Background mode \(this turn only\)/g)).toHaveLength(1);
    }
    expect(calls('configure')).toHaveLength(0);
  });

  it('uses exact variant instructions only for the chosen model and stops if they disappear before a follow-up', async () => {
    h = await setup({ board: { aiReview: false } });
    const catalog = await h.fake.agentCatalog();
    const entry = { slug: 'vendor/test', name: 'Test', isDefault: false, hidden: false, variants: ['high', 'fast'] };
    catalog.providers.push({ id: 'oc', name: 'OpenCode', status: 'ready', models: [entry] });
    vi.spyOn(h.fake, 'agentCatalog').mockResolvedValue(catalog);
    const t = h.newTask({ title, agentSettings: {
      subagentMode: 'instruction', subagentTargets: [{ provider: 'oc', model: 'vendor/test', variant: 'high' }],
    } });
    await runAction(h.ctx, t.id, 'start', {});
    expect(calls('start')[0]!.message).toContain('model "vendor/test", target.options.variant = "high"');
    expect(calls('start')[0]!.effort).toBeUndefined();
    await h.finish(t.id, implDone());
    entry.variants = ['fast'];
    await runAction(h.ctx, t.id, 'request-changes', { text: 'fix problem' });
    expect(calls('send')).toHaveLength(0);
    expect(h.task(t.id).lastMessage).toContain('Variant “high” is unavailable');
    patchTask(h.ctx, t.id, { agentSettings: { subagentTargets: [{ provider: 'oc', model: AUTO_MODEL }] } });
    await runAction(h.ctx, t.id, 'resume', {});
    const message = calls('send')[0]!.message;
    expect(message).toContain('fix problem');
    expect(message).toContain('providerInstanceId "oc", Auto');
    expect(message).not.toContain('target.options.variant');
    expect(message.match(/Subagents \(advisory\)/g)).toHaveLength(1);
  });

  it('does not check reviewer choices on a worker turn, and blocks a stale Auto account before review', async () => {
    h = await setup({ board: { agentSettings: {
      reviewerSubagentMode: 'instruction', reviewerSubagentTargets: [{ provider: 'codex-work', model: AUTO_MODEL }],
    } } });
    const catalog = await h.fake.agentCatalog();
    catalog.providers = catalog.providers.filter((p) => p.id !== 'codex-work');
    const read = vi.spyOn(h.fake, 'agentCatalog').mockResolvedValue(catalog);
    const t = h.newTask({ title });
    await runAction(h.ctx, t.id, 'start', {});
    expect(read).not.toHaveBeenCalled();
    expect(calls('start')[0]!.message).not.toContain('Subagents');
    await h.finish(t.id, implDone());
    expect(read).toHaveBeenCalledWith(true, []);
    expect(calls('start')).toHaveLength(1);
    expect(h.task(t.id)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed' });
    expect(h.runsOf(t.id).at(-1)?.agentRun).toMatchObject({ status: 'blocked', reason: expect.stringContaining('codex-work') });
    patchTask(h.ctx, t.id, { agentSettings: { reviewerSubagentMode: 'ask-off' } });
    await runAction(h.ctx, t.id, 'rerun-review', {});
    expect(calls('start')[1]!.message).toContain('work alone');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('resumes an unsent fix with the saved findings, one fresh instruction and the original round', async () => {
    h = await setup({ board: { maxFixRounds: 1, agentSettings: { ...executor, ...reviewer, ...advice } } });
    const task = h.newTask({ title });
    await runAction(h.ctx, task.id, 'start', {});
    const threadId = h.task(task.id).threadId;
    await h.finish(task.id, implDone());
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: 'medium' } });
    h.fake.failNextConfigure = true;
    await h.finish(task.id, reviewChanges());
    expect(calls('send')).toHaveLength(0);
    expect(h.task(task.id)).toMatchObject({ stage: 'failed', fixRound: 1, lastMessage: expect.stringContaining('Resume will send') });
    patchTask(h.ctx, task.id, { agentSettings: { subagentMode: 'ask-off', executorEffort: 'low' } });
    await runAction(h.ctx, task.id, 'resume', {});
    expect(h.openRun(task.id)).toMatchObject({ kind: 'fix', round: 1, threadId, agentRun: { confirmed: { effort: 'low' } } });
    const fix = calls('send')[0]!.message;
    expect(fix).toContain('broken');
    expect(fix).toContain('work alone');
    expect(fix).not.toContain('at most 2');
    expect(fix.match(/Subagents \(advisory\)/g)).toHaveLength(1);
    await h.finish(task.id, implDone());
    expect(calls('start').at(-1)!.message).toContain('broken');
    await h.finish(task.id, reviewChanges());
    expect(h.task(task.id)).toMatchObject({ stage: 'human_review', fixRound: 1 });
    expect(calls('send')).toHaveLength(1);
  });

  it('removes obsolete background instructions from a blocked message while preserving the original user text', async () => {
    const task = await humanReview();
    patchTask(h.ctx, task.id, { agentSettings: { backgroundMode: true, subagentMode: 'ask-off', executorEffort: 'low' } });
    h.fake.failNextConfigure = true;
    const text = 'Keep this exact feedback';
    await runAction(h.ctx, task.id, 'send-message', { text });
    expect(h.runsOf(task.id).at(-1)!.promptText).toContain('Background mode');
    expect(calls('send')).toHaveLength(0);
    patchTask(h.ctx, task.id, { agentSettings: { backgroundMode: null } });
    await runAction(h.ctx, task.id, 'resume', { note: text });
    const prompt = calls('send')[0]!.message;
    expect(prompt).not.toContain('Background mode');
    expect(prompt.match(/Subagents \(advisory\)/g)).toHaveLength(1);
    expect(prompt.split(text)).toHaveLength(2);
  });

  it.each(['send-message', 'request-changes'] as const)('resumes the original blocked %s and preserves additional feedback', async (action) => {
    const task = await humanReview();
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: 'medium' } });
    h.fake.failNextConfigure = true;
    const text = 'Не забудь проверить анимацию';
    await runAction(h.ctx, task.id, action, { text });
    const original = h.runsOf(task.id).at(-1)!.promptText;
    expect(original).toContain(text);
    expect(calls('send')).toHaveLength(0);
    const note = action === 'request-changes' ? text : 'И посмотреть тесты';
    await runAction(h.ctx, task.id, 'resume', { note });
    const resumed = calls('send')[0]!.message;
    expect(resumed).toContain(original);
    expect(resumed).toContain(note);
    expect(resumed.split(text)).toHaveLength(2);
    expect(calls('send')).toHaveLength(1);
  });

  it.each(['send-message', 'request-changes'] as const)('preserves a Resume correction contained in the previous %s', async (action) => {
    const task = await humanReview({ ...executor, ...advice });
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: 'medium' } });
    h.fake.failNextConfigure = true;
    await runAction(h.ctx, task.id, action, { text: 'не удаляй лог' });
    h.fake.failNextConfigure = true;
    await runAction(h.ctx, task.id, 'resume', { note: 'удаляй лог' });
    expect(calls('send')).toHaveLength(0);
    await runAction(h.ctx, task.id, 'resume', { note: 'удаляй лог' });
    const message = calls('send')[0]!.message;
    expect(message).toContain('Latest user note (takes precedence): удаляй лог\n\n');
    expect(message.match(/Latest user note/g)).toHaveLength(1);
    expect(message).toContain('не удаляй лог');
    expect(message.match(/Subagents \(advisory\)/g)).toHaveLength(1);
  });

  it('never replays an uncertain message even after an explicit Resume', async () => {
    const task = await humanReview();
    h.fake.failNextSend = { afterSend: true };
    await runAction(h.ctx, task.id, 'request-changes', { text: 'possible duplicate' });
    expect(h.runsOf(task.id).at(-1)?.agentRun?.status).toBe('uncertain');
    h.fake.finishRun(task.threadId!, implDone());
    await runAction(h.ctx, task.id, 'resume', {});
    expect(h.openRun(task.id)?.kind).toBe('resume');
    expect(calls('send')[1]!.message).not.toContain('possible duplicate');
  });

  it('keeps branch, thread and worktree, preserving non-reasoning options and verifying an explicit reset', async () => {
    const t = await humanReview();
    const saved = h.fake.get(t.threadId!);
    saved.options!.push({ id: 'serviceTier', value: 'default' });
    patchTask(h.ctx, t.id, { agentSettings: { executorEffort: PROVIDER_DEFAULT } });
    expect(calls('configure')).toHaveLength(0);
    await runAction(h.ctx, t.id, 'request-changes', { text: 'Перепроверить' });
    expect(h.task(t.id)).toMatchObject({ threadId: t.threadId, worktreePath: t.worktreePath, branch: t.branch });
    const ops = h.fake.calls.filter((c) => ['start', 'configure', 'send'].includes(c.op));
    expect(ops.map((c) => c.op)).toEqual(['start', 'configure', 'send']);
    expect(saved.options).toEqual([{ id: 'serviceTier', value: 'default' }]);
    expect(h.openRun(t.id)!.agentRun).toMatchObject({ action: 'configure', status: 'sent', confirmed: { effort: null } });
    expect(JSON.stringify(h.openRun(t.id)!.agentRun)).not.toContain('serviceTier');
    await h.finish(t.id, implDone());
    saved.detail.model = 'gpt-5.5-mini';
    saved.options!.push({ id: 'reasoningEffort', value: 'low' });
    await runAction(h.ctx, t.id, 'send-message', { text: 'more' });
    expect(saved.detail.model).toBe('gpt-5.5-mini');
    expect(calls('configure')).toHaveLength(1);
    expect(h.openRun(t.id)!.agentRun).toMatchObject({ action: 'continue', confirmed: { model: 'gpt-5.5-mini', effort: 'low' } });
  });

  it('can switch account before Request changes and send Resume and Retry fresh to the executor', async () => {
    const t = await humanReview({ ...executor, ...reviewer });
    patchTask(h.ctx, t.id, { agentSettings: { executorProvider: 'codex-work', executorEffort: 'medium' } });
    await runAction(h.ctx, t.id, 'request-changes', { text: 'edit' });
    expect(calls('configure')[0]).toMatchObject({ provider: 'codex-work', threadId: t.threadId });
    await h.finish(t.id, 'pause', 'interrupted');
    patchTask(h.ctx, t.id, { agentSettings: { executorEffort: 'high' } });
    await runAction(h.ctx, t.id, 'resume', {});
    expect(h.openRun(t.id)!.agentRun?.confirmed).toMatchObject({ effort: 'high', provider: 'codex-work' });
    await h.finish(t.id, 'error', 'failed');
    patchTask(h.ctx, t.id, { agentSettings: { executorProvider: null } });
    await runAction(h.ctx, t.id, 'retry-fresh', {});
    expect(calls('start')[1]).toMatchObject(started);
    expect(h.task(t.id).threadId).not.toBe(t.threadId);
    expect(h.task(t.id).branch).not.toBe(t.branch);
  });

  it('prepends one advisory block to override templates, and never delegates by default or on unsupported modes', async () => {
    h = await setup({ board: { agentSettings: { ...executor, ...advice } } });
    fs.mkdirSync(h.ctx.config.promptsOverrideDir, { recursive: true });
    fs.writeFileSync(path.join(h.ctx.config.promptsOverrideDir, 'implement.md'), 'Custom: {{description}}\nKeep this final format');
    const t = h.newTask({ title, description: 'Текст пользователя', agentSettings: { backgroundMode: true } });
    await runAction(h.ctx, t.id, 'start', {});
    const prompt = calls('start')[0]!.message;
    for (const expected of ['at most 2', 'codex', 'gpt-5.5-mini', 'low', 'Review tests', 'Do not delegate recursively']) {
      expect(prompt).toContain(expected);
    }
    expect(prompt.match(/Subagents \(advisory\)/g)).toHaveLength(1);
    expect(prompt.match(/Background mode/g)).toHaveLength(1);
    expect(prompt.endsWith('Custom: Текст пользователя\nKeep this final format\n')).toBe(true);
    for (const subagentMode of ['default', 'ask-off', 'off', 'managed'] as const) {
      const other = h.newTask({ title, agentSettings: { subagentMode } });
      await runAction(h.ctx, other.id, 'start', {});
      const run = h.runsOf(other.id)[0]!;
      if (subagentMode === 'off' || subagentMode === 'managed') expect(run.agentRun?.status).toBe('blocked');
      if (subagentMode === 'ask-off') expect(run.promptText).toContain('work alone');
      if (subagentMode === 'default') expect(run.promptText).not.toContain('Subagents');
    }
    expect(calls('start')).toHaveLength(3);
    expect(calls('send')).toEqual([]);
  });
});

describe('failures and recovery', () => {
  it('blocks a missing account exactly once during Auto-run without changing the saved choice', async () => {
    h = await setup({ board: { autoRun: true } });
    const task = h.newTask({ title, agentSettings: { ...executor, executorProvider: 'codex-work' } });
    const catalog = await h.fake.modelCatalog();
    vi.spyOn(h.fake, 'modelCatalog').mockResolvedValue({ ...catalog, providers: catalog.providers.filter((p) => p.id !== 'codex-work') });
    await runAction(h.ctx, task.id, 'move-to-ready', {});
    await h.engine.scheduler.run();
    await h.tick();
    await h.engine.scheduler.run();
    expect(calls('start')).toHaveLength(0);
    expect(h.runsOf(task.id)).toHaveLength(1);
    expect(h.task(task.id)).toMatchObject({ stage: 'failed', agentSettings: { executorProvider: 'codex-work' } });
    expect(h.runsOf(task.id)[0]?.agentRun).toMatchObject({ status: 'blocked', reason: expect.stringContaining('codex-work') });
  });

  it('refuses an incomplete catalog, incompatible effort or an old CLI without silently downgrading', async () => {
    h = await setup();
    const catalog = await h.fake.modelCatalog();
    const read = vi.spyOn(h.fake, 'modelCatalog');
    for (const settings of [executor, executor, { ...executor, executorModel: 'gpt-5.5-mini' },
      { executorProvider: 'claudeAgent', executorModel: 'claude-haiku-5-5', executorEffort: 'medium' }]) {
      const index = h.fake.threads.size;
      const t = h.newTask({ title, agentSettings: settings });
      if (t.number === 1) read.mockResolvedValueOnce({ providers: [], defaultProvider: null });
      if (t.number === 2) read.mockResolvedValueOnce({ ...catalog, capabilities: { startSelection: true, startOptions: false, configure: false, configureOptions: false } });
      await runAction(h.ctx, t.id, 'start', {});
      expect(h.runsOf(t.id)[0]!.agentRun?.status).toBe('blocked');
      expect(h.fake.threads.size).toBe(index);
    }
    expect(calls('start')).toEqual([]);
  });

  it('never sends after a failed configure or unavailable flag, and Resume rechecks the settings', async () => {
    const task = await humanReview();
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: 'low' } });
    h.fake.failNextConfigure = true;
    await runAction(h.ctx, task.id, 'request-changes', { text: 'feedback' });
    expect(h.task(task.id)).toMatchObject({ stage: 'failed', threadId: task.threadId, worktreePath: task.worktreePath });
    expect(h.runsOf(task.id).at(-1)?.agentRun?.status).toBe('blocked');
    const catalog = await h.fake.modelCatalog();
    vi.spyOn(h.fake, 'modelCatalog').mockResolvedValueOnce({ ...catalog, capabilities: { startSelection: true, startOptions: true, configure: false, configureOptions: false } });
    await runAction(h.ctx, task.id, 'resume', {});
    expect(calls('configure')).toHaveLength(1);
    expect(calls('send')).toHaveLength(0);
    await runAction(h.ctx, task.id, 'resume', {});
    expect(calls('configure')).toHaveLength(2);
    expect(calls('send')).toHaveLength(1);
    expect(h.openRun(task.id)!.agentRun?.confirmed?.effort).toBe('low');
  });

  it.each(['send failed', 'configure timed out'])('reconciles an account switch even when %s', async (failure) => {
    const task = await humanReview();
    patchTask(h.ctx, task.id, { agentSettings: { executorProvider: 'codex-work' } });
    if (failure === 'send failed') {
      h.fake.failNextSend = { afterSend: false };
    } else {
      const configure = h.fake.configureThread.bind(h.fake);
      vi.spyOn(h.fake, 'configureThread').mockImplementationOnce(async (id, target) => {
        await configure(id, target);
        throw new T3CliError({ message: 'timed out', timedOut: true, code: 'ETIMEDOUT' });
      });
    }
    await runAction(h.ctx, task.id, 'request-changes', { text: 'more' });
    expect(h.task(task.id).stage).toBe('failed');
    expect(h.fake.get(task.threadId!).detail.providerInstanceId).toBe('codex-work');
    patchTask(h.ctx, task.id, { agentSettings: { executorProvider: null } });
    await runAction(h.ctx, task.id, 'resume', {});
    expect(calls('configure').map((c) => c.provider)).toEqual(['codex-work', 'codex']);
    expect(h.openRun(task.id)?.agentRun?.confirmed).toMatchObject({ provider: 'codex', effort: 'high' });
    expect(h.fake.get(task.threadId!).detail.providerInstanceId).toBe('codex');
  });

  it('blocks busy threads and races after configure without adopting an unrelated turn', async () => {
    const task = await humanReview();
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: 'low' } });
    h.fake.externalRun(task.threadId!);
    await runAction(h.ctx, task.id, 'send-message', { text: 'first' });
    expect(calls('configure')).toEqual([]);
    h.fake.finishRun(task.threadId!, 'finished');
    const configure = h.fake.configureThread.bind(h.fake);
    vi.spyOn(h.fake, 'configureThread').mockImplementationOnce(async (id, target) => {
      const result = await configure(id, target);
      h.fake.externalRun(id);
      return result;
    });
    await runAction(h.ctx, task.id, 'resume', {});
    expect(calls('send')).toEqual([]);
    expect(h.task(task.id).stage).toBe('failed');
    expect(h.runsOf(task.id).at(-1)?.agentRun?.status).toBe('blocked');
  });

  it('does not configure if another run appeared while reading the current options', async () => {
    const task = await humanReview();
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: 'medium' } });
    const read = h.fake.threadSelection.bind(h.fake);
    vi.spyOn(h.fake, 'threadSelection').mockImplementationOnce(async (id) => {
      const selection = await read(id);
      h.fake.externalRun(id);
      return selection;
    });
    await runAction(h.ctx, task.id, 'request-changes', { text: 'review' });
    expect(calls('configure')).toHaveLength(0);
    expect(calls('send')).toHaveLength(0);
    expect(h.task(task.id).lastMessage).toContain('busy');
  });

  it('does not overwrite a manual account change between the selection read and configure', async () => {
    const task = await humanReview();
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: 'medium' } });
    const read = h.fake.threadSelection.bind(h.fake);
    vi.spyOn(h.fake, 'threadSelection').mockImplementationOnce(async (id) => {
      const selection = await read(id);
      h.fake.get(id).detail.providerInstanceId = 'codex-work';
      return selection;
    });
    await runAction(h.ctx, task.id, 'request-changes', { text: 'review' });
    expect(calls('configure')).toHaveLength(0);
    expect(calls('send')).toHaveLength(0);
    expect(h.fake.get(task.threadId!).detail.providerInstanceId).toBe('codex-work');
    expect(h.task(task.id).lastMessage).toContain('selection changed');
  });

  it('admits one of two concurrent sends and never duplicates configuration', async () => {
    const task = await humanReview();
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: 'low' } });
    const turns = await Promise.allSettled(['one', 'two'].map((text) => runAction(h.ctx, task.id, 'send-message', { text })));
    expect(turns.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(calls('configure')).toHaveLength(1);
    expect(calls('send')).toHaveLength(1);
    expect(h.runsOf(task.id)).toHaveLength(2);
  });

  it('falls back to a partial read on an unchanged thread and refuses a busy advisory-only turn', async () => {
    const task = await humanReview();
    vi.spyOn(h.fake, 'threadSelection').mockRejectedValueOnce(new Error('read unavailable'));
    await runAction(h.ctx, task.id, 'send-message', { text: 'go' });
    expect(h.openRun(task.id)!.agentRun?.confirmed).toEqual({ provider: 'codex', model: 'gpt-5.5' });
    expect(calls('configure')).toHaveLength(0);
    expect(calls('send')).toHaveLength(1);
    await patchBoard(h.ctx, h.board.id, { agentSettings: null });
    for (const agentSettings of [{ subagentMode: 'ask-off' }, { backgroundMode: true }] as const) {
      const advisory = h.newTask({ title, agentSettings });
      await runAction(h.ctx, advisory.id, 'start', {});
      await h.finish(advisory.id, implDone());
      h.fake.externalRun(h.task(advisory.id).threadId!);
      await runAction(h.ctx, advisory.id, 'request-changes', { text: 'again' });
      expect(h.task(advisory.id).lastMessage).toContain('busy');
      expect(calls('send')).toHaveLength(1);
    }
  });

  it('rejects a failed effort reset and incompatible cross-model changes with extra options', async () => {
    const task = await humanReview();
    const current = await h.fake.threadSelection(task.threadId!);
    vi.spyOn(h.fake, 'configureThread').mockResolvedValueOnce(current);
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: PROVIDER_DEFAULT } });
    await runAction(h.ctx, task.id, 'request-changes', { text: 'first' });
    expect(h.task(task.id).lastMessage).toContain('did not confirm');
    h.fake.get(task.threadId!).options!.push({ id: 'serviceTier', value: 'priority' });
    patchTask(h.ctx, task.id, { agentSettings: { executorModel: 'gpt-5.5-mini' } });
    await runAction(h.ctx, task.id, 'resume', {});
    expect(h.task(task.id).lastMessage).toContain('Other thread options');
    expect(calls('send')).toEqual([]);
  });

  it('does not claim to reset a custom effort key that disappeared from the catalog', async () => {
    h = await setup({ board: { aiReview: false, agentSettings: executor } });
    const original = await h.fake.modelCatalog();
    const model = original.providers.find((p) => p.id === 'codex')!.models[0]!;
    model.effort = { id: 'custom_reasoning', values: ['high'] };
    vi.spyOn(h.fake, 'modelCatalog').mockResolvedValue(original);
    const task = h.newTask({ title });
    await runAction(h.ctx, task.id, 'start', {});
    await h.finish(task.id, implDone());
    delete model.effort;
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: PROVIDER_DEFAULT } });
    await runAction(h.ctx, task.id, 'request-changes', { text: 'try to clear' });
    expect(h.task(task.id).lastMessage).toContain('catalog changed');
    expect(calls('configure')).toHaveLength(0);
    expect(calls('send')).toHaveLength(0);
  });

  it('will not auto-approve a reviewer whose account vanished or whose reported selection differs', async () => {
    h = await setup({ board: { agentSettings: { ...executor, ...reviewer }, autoApproveBelow: 5, mergeStrategy: 'manual' } });
    const task = h.newTask({ title });
    await runAction(h.ctx, task.id, 'start', {});
    const catalog = await h.fake.modelCatalog();
    vi.spyOn(h.fake, 'modelCatalog').mockResolvedValueOnce({ ...catalog, providers: [] });
    await h.finish(task.id, implDone());
    expect(h.task(task.id)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed', reviewScore: null });
    expect(calls('start')).toHaveLength(1);
    vi.spyOn(h.fake, 'threadSelection').mockResolvedValueOnce({ provider: 'wrong', model: 'unknown', options: [] });
    await runAction(h.ctx, task.id, 'rerun-review', {});
    await h.finish(task.id, reviewPass(1));
    expect(h.task(task.id)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed', reviewScore: null });
    expect(h.runsOf(task.id).at(-1)).toMatchObject({ status: 'failed', agentRun: { mismatch: true } });
    patchTask(h.ctx, task.id, { agentSettings: { skipAiReview: true } });
    await expect(runAction(h.ctx, task.id, 'rerun-review', {})).rejects.toMatchObject({ status: 409 });
    await patchBoard(h.ctx, h.board.id, { aiReview: false });
    patchTask(h.ctx, task.id, { agentSettings: { skipAiReview: false } });
    await expect(runAction(h.ctx, task.id, 'rerun-review', {})).rejects.toMatchObject({ status: 409 });
    expect(calls('start')).toHaveLength(2);
  });

  it('retains a conflicting first observation even when a later selection read matches', async () => {
    h = await setup({ board: { agentSettings: reviewer, autoApproveBelow: 5, mergeStrategy: 'manual' } });
    const task = h.newTask({ title });
    await runAction(h.ctx, task.id, 'start', {});
    const show = h.fake.show.bind(h.fake);
    let reported = false;
    vi.spyOn(h.fake, 'show').mockImplementation(async (id, opts) => {
      const data = await show(id, opts);
      if (!reported && id !== h.task(task.id).threadId) {
        reported = true;
        data.thread = { ...data.thread, providerInstanceId: 'wrong' };
      }
      return data;
    });
    await h.finish(task.id, implDone());
    await h.finish(task.id, reviewPass(1));
    expect(reported).toBe(true);
    expect(h.task(task.id)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed', reviewScore: null });
    expect(h.runsOf(task.id).at(-1)?.agentRun).toMatchObject({ mismatch: true, confirmed: { provider: 'wrong' } });
  });

  it.each(['pass', 'fix'])('rejects a stale %s if the executor has moved on during AI review', async (outcome) => {
    const settings = outcome === 'pass' ? reviewer : executor;
    h = await setup({ board: { agentSettings: settings, autoApproveBelow: 5, mergeStrategy: 'manual' } });
    const task = h.newTask({ title });
    await runAction(h.ctx, task.id, 'start', {});
    await h.finish(task.id, implDone());
    const executorId = h.task(task.id).threadId!;
    h.fake.externalRun(executorId);
    h.fake.finishRun(executorId, implDone('later work'));
    await h.finish(task.id, outcome === 'pass' ? reviewPass(1) : reviewChanges());
    expect(h.task(task.id)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed', reviewScore: null });
    expect(h.runsOf(task.id).at(-1)?.agentRun).toMatchObject({ interleaved: true, reason: expect.stringContaining('executor') });
    expect(calls('send')).toHaveLength(0);
    await h.tick();
    await runAction(h.ctx, task.id, 'rerun-review', {});
    await h.finish(task.id, reviewPass(1));
    expect(h.task(task.id).stage).toBe('done');
  });

  it('blocks a re-review while the recorded external executor turn is still running', async () => {
    h = await setup({ board: { agentSettings: reviewer, autoApproveBelow: 5, mergeStrategy: 'manual' } });
    const task = h.newTask({ title });
    await runAction(h.ctx, task.id, 'start', {});
    await h.finish(task.id, implDone());
    await h.finish(task.id, reviewPass(7));
    const id = h.task(task.id).threadId!;
    const external = h.fake.externalRun(id);
    await h.tick();
    expect(h.task(task.id).lastT3RunId).toBe(external);
    await runAction(h.ctx, task.id, 'rerun-review', {});
    expect(calls('start')).toHaveLength(2);
    expect(h.task(task.id)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed', reviewScore: null });
    expect(h.runsOf(task.id).at(-1)?.agentRun).toMatchObject({ status: 'blocked', reason: expect.stringContaining('executor') });
    h.fake.finishRun(id, implDone('late change'));
    await h.tick();
    expect(h.task(task.id).stage).toBe('human_review');
    await runAction(h.ctx, task.id, 'rerun-review', {});
    await h.finish(task.id, reviewPass(1));
    expect(h.task(task.id).stage).toBe('done');
  });

  it('never links a late advanced thread to a legacy Retry fresh that did not reach T3', async () => {
    h = await setup({ board: { aiReview: false, agentSettings: executor } });
    const task = h.newTask({ title });
    h.fake.failNextStart = { afterCreate: true };
    vi.spyOn(h.fake, 'list').mockResolvedValueOnce([]);
    await runAction(h.ctx, task.id, 'start', {});
    expect(h.task(task.id)).toMatchObject({ stage: 'failed', threadId: null });
    await patchBoard(h.ctx, h.board.id, { agentSettings: null });
    h.fake.failNextStart = { afterCreate: false };
    await runAction(h.ctx, task.id, 'retry-fresh', {});
    const attempts = h.runsOf(task.id);
    expect(attempts[0]!.marker).not.toBe(attempts[1]!.marker);
    expect(h.task(task.id)).toMatchObject({ stage: 'failed', threadId: null });
    expect(calls('start')).toHaveLength(2);
  });

  it('recovers long multiline executor and review titles clipped to the first 80 characters', async () => {
    h = await setup({ board: { agentSettings: { ...executor, ...reviewer } } });
    const task = h.newTask({ title: 'Длинная строка\n' + 'Поворот 🐍 '.repeat(9) });
    const list = h.fake.list.bind(h.fake);
    vi.spyOn(h.fake, 'list').mockImplementation(async (project) =>
      (await list(project)).map((t) => ({ ...t, title: t.title.split('\n')[0]!.slice(0, 80) })));
    h.fake.failNextStart = { afterCreate: true };
    await runAction(h.ctx, task.id, 'start', {});
    h.fake.failNextStart = { afterCreate: true };
    await h.finish(task.id, implDone());
    expect(h.openRun(task.id)?.threadRole).toBe('review');
    await h.finish(task.id, reviewPass());
    expect(calls('start')).toHaveLength(2);
    for (const r of h.runsOf(task.id)) {
      expect(r.launch?.title).toContain(r.marker);
      expect(r.launch?.title.length).toBeLessThan(80);
      expect(r.launch?.title).not.toContain('\n');
    }
  });

  it('recovers a timed-out first launch but never assumes a timed-out send was received', async () => {
    h = await setup({ board: { aiReview: false, agentSettings: executor } });
    const task = h.newTask({ title });
    h.fake.failNextStart = { afterCreate: true };
    await runAction(h.ctx, task.id, 'start', {});
    await h.finish(task.id, implDone());
    h.fake.failNextSend = { afterSend: true };
    await runAction(h.ctx, task.id, 'send-message', { text: 'more' });
    expect(h.runsOf(task.id).at(-1)?.agentRun?.status).toBe('uncertain');
    h.fake.finishRun(h.task(task.id).threadId!, implDone());
    await h.tick();
    expect(h.task(task.id).stage).toBe('failed');
    expect(calls('start')).toHaveLength(1);
    expect(calls('send')).toHaveLength(1);
  });

  it('does not adopt another client’s identical message after a timeout without a run ID', async () => {
    const task = await humanReview();
    vi.spyOn(h.fake, 'send').mockImplementationOnce(async (threadId, text) => {
      h.fake.externalRun(threadId, text);
      throw new T3CliError({ code: 'ETIMEDOUT', timedOut: true, message: 'timed out' });
    });
    await runAction(h.ctx, task.id, 'send-message', { text: 'unknown delivery' });
    await h.tick();
    expect(h.task(task.id).stage).toBe('failed');
    expect(h.runsOf(task.id).at(-1)?.agentRun?.status).toBe('uncertain');
    expect(calls('start')).toHaveLength(1);
    expect(calls('send')).toHaveLength(0);
  });

  it('recovers a crash during configuration without sending or claiming a manual turn', async () => {
    const task = await humanReview();
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: 'low' } });
    applyTransition(h.db, task.id, { type: 'user.request_changes' }, {
      also: (tx) => insertRun(tx, {
        boardId: h.board.id, taskId: task.id, kind: 'changes', threadRole: 'task',
        threadId: task.threadId!, baselineRunId: task.lastT3RunId, promptText: 'changes',
      }),
    });
    const run = h.openRun(task.id)!;
    h.db.update(runs).set({ agentRun: { ...run.agentRun!, status: 'prepared' } }).where(eq(runs.id, run.id)).run();
    h.fake.externalRun(task.threadId!);
    await h.tick();
    await h.tick();
    expect(calls('send')).toHaveLength(0);
    expect(h.task(task.id).stage).toBe('failed');
    expect(h.runsOf(task.id).at(-1)?.agentRun).toMatchObject({ status: 'blocked', requested: { effort: 'low' } });
  });

  it('does not adopt the other turn if send unexpectedly queues after the idle check', async () => {
    const task = await humanReview();
    const send = h.fake.send.bind(h.fake);
    vi.spyOn(h.fake, 'send').mockImplementationOnce(async (id, message) => {
      h.fake.externalRun(id);
      return send(id, message);
    });
    await runAction(h.ctx, task.id, 'request-changes', { text: 'our changes' });
    await h.tick();
    expect(h.openRun(task.id)).toMatchObject({ status: 'starting', agentRun: { delivery: 'queued' } });
    h.fake.finishRun(task.threadId!, implDone('external result'));
    await h.tick();
    expect(h.openRun(task.id)?.t3RunId).toBe(h.fake.get(task.threadId!).detail.latestRunId);
    await h.finish(task.id, implDone('our changes done'));
    expect(h.task(task.id).lastSummary).toBe('our changes done');
    expect(calls('send')).toHaveLength(1);
  });

  it.each(['account', 'effort', 'conflicting reads', 'unchanged'])('tracks a queued ID across restart even with identical messages and checks %s on dequeue', async (change) => {
    const task = await humanReview();
    const id = task.threadId!;
    const send = h.fake.send.bind(h.fake);
    vi.spyOn(h.fake, 'send').mockImplementationOnce(async (threadId, text) => {
      h.fake.externalRun(threadId, text);
      return send(threadId, text);
    });
    await runAction(h.ctx, task.id, 'request-changes', { text: 'exactly the same prompt' });
    const queued = h.openRun(task.id)!;
    expect(queued.status).toBe('starting');
    expect(queued.t3RunId).toMatch(/:ordinal:3$/);
    h.db.update(runs).set({ startedAt: new Date(Date.now() - 600_000).toISOString() }).where(eq(runs.id, queued.id)).run();
    await recoverStartingRun(h.ctx, queued);
    expect(h.openRun(task.id)?.status).toBe('starting');
    const thread = h.fake.get(id);
    if (change === 'account') thread.detail.providerInstanceId = 'codex-work';
    if (change === 'conflicting reads') {
      vi.spyOn(h.fake, 'threadSelection').mockResolvedValueOnce(await h.fake.threadSelection(id));
      thread.detail.model = 'another-model';
    }
    if (change === 'effort') thread.options = [{ id: 'reasoningEffort', value: 'low' }];
    h.fake.finishRun(id, implDone('result of the other turn'));
    await recoverStartingRun(h.ctx, queued);
    expect(h.openRun(task.id)).toMatchObject({ status: 'active', t3RunId: thread.detail.latestRunId });
    await h.finish(task.id, implDone('our result'));
    if (change === 'unchanged') expect(h.task(task.id)).toMatchObject({ stage: 'human_review', lastSummary: 'our result' });
    else {
      expect(h.task(task.id)).toMatchObject({ stage: 'failed', lastMessage: expect.stringContaining('selection changed') });
      expect(h.runsOf(task.id).find((r) => r.id === queued.id)?.agentRun?.mismatch).toBe(true);
    }
    expect(calls('send')).toHaveLength(1);
  });

  it('reapplies a requested default on Resume when the queued turn reported an explicit level', async () => {
    const task = await humanReview();
    const id = task.threadId!;
    patchTask(h.ctx, task.id, { agentSettings: { executorEffort: PROVIDER_DEFAULT } });
    const send = h.fake.send.bind(h.fake);
    vi.spyOn(h.fake, 'send').mockImplementationOnce(async (threadId, text) => {
      h.fake.externalRun(threadId);
      return send(threadId, text);
    });
    await runAction(h.ctx, task.id, 'request-changes', { text: 'remove high' });
    h.fake.get(id).options = [{ id: 'reasoningEffort', value: 'high' }];
    h.fake.finishRun(id, implDone());
    await h.tick();
    await h.finish(task.id, implDone());
    expect(h.task(task.id).stage).toBe('failed');
    await runAction(h.ctx, task.id, 'resume', {});
    expect(calls('configure')).toHaveLength(2);
    expect(h.fake.get(id).options).toEqual([]);
    expect(h.openRun(task.id)?.agentRun?.confirmed?.effort).toBeNull();
  });

  it('rejects a later manual pass without consuming it as the reviewer result', async () => {
    h = await setup({ board: { agentSettings: reviewer, autoApproveBelow: 5, mergeStrategy: 'manual' } });
    const task = h.newTask({ title });
    await runAction(h.ctx, task.id, 'start', {});
    await h.finish(task.id, implDone());
    const thread = h.openRun(task.id)!.threadId!;
    h.fake.finishRun(thread, reviewChanges());
    h.fake.externalRun(thread);
    h.fake.finishRun(thread, reviewPass(1));
    await h.tick();
    expect(h.task(task.id)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed', reviewScore: null });
    expect(h.runsOf(task.id).at(-1)?.agentRun?.interleaved).toBe(true);
  });

  it.each(['lost-start', 'no-id', 'no-id-or-show'])('cannot take a later pass for a recovered review (%s)', async (failure) => {
    h = await setup({ board: { agentSettings: reviewer, autoApproveBelow: 5, mergeStrategy: 'manual' } });
    const task = h.newTask({ title });
    await runAction(h.ctx, task.id, 'start', {});
    const start = h.fake.startThread.bind(h.fake);
    vi.spyOn(h.fake, 'startThread').mockImplementationOnce(async (args) => {
      const { threadId } = await start(args);
      h.fake.finishRun(threadId, reviewChanges());
      h.fake.externalRun(threadId, 'other request');
      h.fake.finishRun(threadId, reviewPass(1));
      if (failure === 'lost-start') throw new T3CliError({ code: 'ETIMEDOUT', timedOut: true, message: 'timeout' });
      if (failure === 'no-id-or-show') vi.spyOn(h.fake, 'show').mockRejectedValueOnce(new Error('show unavailable'));
      return { threadId };
    });
    await h.finish(task.id, implDone());
    await h.tick();
    const review = h.runsOf(task.id).find((r) => r.threadRole === 'review')!;
    expect(review.t3RunId ?? '').not.toMatch(/:ordinal:2$/);
    expect(review.agentRun?.interleaved).toBe(true);
    expect(h.task(task.id)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed', reviewScore: null });
    expect(calls('start')).toHaveLength(2);
  });

  it('can recover the original review after losing the start ID and initial thread read', async () => {
    h = await setup({ board: { agentSettings: reviewer } });
    const task = h.newTask({ title });
    await runAction(h.ctx, task.id, 'start', {});
    const start = h.fake.startThread.bind(h.fake);
    vi.spyOn(h.fake, 'startThread').mockImplementationOnce(async (args) => {
      const { threadId } = await start(args);
      vi.spyOn(h.fake, 'show').mockRejectedValueOnce(new Error('show unavailable'));
      return { threadId };
    });
    await h.finish(task.id, implDone());
    await h.finish(task.id, reviewPass(3));
    expect(h.task(task.id)).toMatchObject({ stage: 'human_review', reviewScore: 3 });
  });

  it('keeps a background wake that has no new user prompt in the same review', async () => {
    h = await setup({ board: { agentSettings: reviewer } });
    const task = h.newTask({ title });
    await runAction(h.ctx, task.id, 'start', {});
    await h.finish(task.id, implDone());
    const thread = h.openRun(task.id)!.threadId!;
    h.fake.finishRun(thread, 'Waiting for background checks');
    h.fake.agentContinues(thread);
    h.fake.finishRun(thread, reviewPass(2));
    await h.tick();
    expect(h.task(task.id)).toMatchObject({ stage: 'human_review', reviewScore: 2 });
  });

  it('does not claim an earlier attempt by title if a crash preceded dispatch', async () => {
    h = await setup({ board: { agentSettings: executor } });
    const task = h.newTask({ title });
    applyTransition(h.db, task.id, { type: 'user.start' }, {
      also: (tx) => insertRun(tx, {
        boardId: h.board.id, taskId: task.id, kind: 'implement', threadRole: 'task',
        marker: 'marker', promptText: 'test', launch: { project: h.repo, title: 'previous marker', provider: null, model: null },
      }),
    });
    await h.fake.startThread({ title: h.openRun(task.id)!.launch!.title, project: h.repo, message: 'unrelated' });
    await h.tick();
    expect(h.task(task.id)).toMatchObject({ stage: 'failed', threadId: null });
    expect(h.runsOf(task.id)[0]!.agentRun?.status).toBe('blocked');
  });

  it('persists the acknowledged ID before readback and recovers by ID even after a rename', async () => {
    h = await setup({ board: { aiReview: false, agentSettings: executor } });
    const task = h.newTask({ title });
    let release!: () => void;
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = h.fake.show.bind(h.fake);
    vi.spyOn(h.fake, 'show').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return read(...args);
    });
    const start = runAction(h.ctx, task.id, 'start', {});
    await reading;
    const pending = h.openRun(task.id)!;
    release();
    await start;
    expect(pending.status).toBe('starting');
    expect(pending.threadId).toBe(h.task(task.id).threadId);
    expect(pending.agentRun?.status).toBe('sending');
    const id = pending.threadId!;
    h.fake.get(id).detail.title = 'Renamed by hand';
    // Recreate the two rows as they were before the read returned, then replay a stale lookup.
    h.db.update(runs).set(pending).where(eq(runs.id, pending.id)).run();
    h.db.update(tasks).set({ threadId: null, threadLink: null, worktreePath: null }).where(eq(tasks.id, task.id)).run();
    await patchBoard(h.ctx, h.board.id, { agentSettings: { executorEffort: 'low' } });
    await h.tick();
    await recoverStartingRun(h.ctx, pending);
    expect(h.task(task.id)).toMatchObject({ threadId: id, worktreePath: h.fake.get(id).detail.worktreePath });
    expect(h.openRun(task.id)!.agentRun).toMatchObject({ status: 'sent', confirmed: { effort: 'high' } });
    expect(calls('start')).toHaveLength(1);
    expect(calls('selection')).toHaveLength(2);
    expect(calls('send')).toHaveLength(0);
  });
});
