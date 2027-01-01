import fs from 'node:fs';
import path from 'node:path';
import { execa } from 'execa';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUTO_MODEL, STRICT_MODEL, type AgentSettings, type T3ModelCatalogView, type TaskView } from '@t3-orchestra/shared';
import { runAction } from '../src/engine/actions.ts';
import { deferFinding } from '../src/engine/findings.ts';
import { taskDetailView } from '../src/db/views.ts';
import { patchTask } from '../src/engine/tasks.ts';
import { createApp } from '../src/http/app.ts';
import { adapterCommand, catalogWithBindings, type StrictConfig } from '../src/strict/accounts.ts';
import * as cli from '../src/strict/cli.ts';
import { submitStrictTurn } from '../src/strict/transport.ts';
import { implDone, reviewChanges, reviewPass, setup, type Harness } from './harness.ts';

const selections: AgentSettings = {
  executorProvider: 'codex', executorModel: 'gpt-5.5', executorEffort: 'high',
  reviewerProvider: 'claudeAgent', reviewerModel: 'claude-opus-5-5', reviewerEffort: 'medium',
  subagentMode: 'managed', maxSubagents: 2,
  subagentTargets: [
    { provider: 'codex', model: 'gpt-5.5-mini', effort: 'low' },
    { provider: 'codex-work', model: AUTO_MODEL },
    { provider: 'claudeAgent', model: 'claude-sonnet-5-5' },
  ],
  reviewerSubagentMode: 'managed', reviewerSubagentTargets: [{ provider: 'claudeAgent', model: 'claude-haiku-5-5' }],
};
const finish = (result: unknown) => ({ action: 'finish', result });
const done = finish({ status: 'done', summary: 'Change ready.' });
const pass = finish({ verdict: 'pass', summary: 'OK' });
const delegate = (choice: number) => ({ action: 'delegate', choice, task: 'Check docs' });
let h: Harness;
let taskId: string;
let root: string;
let config: StrictConfig;
let replies: unknown[];
let requests: Array<{ account: string; model: string; effort?: string; prompt: string }>;

afterEach(() => {
  vi.restoreAllMocks();
  h?.cleanup();
});

async function prepare(settings: AgentSettings = selections, aiReview = false) {
  h = await setup({ board: { aiReview } });
  h.ctx.config.fakeT3 = false;
  const catalog = await h.fake.agentCatalog();
  for (const p of catalog.providers) p.driverKind = p.id === 'claudeAgent' ? 'claudeAgent' : 'codex';
  config = {
    provider: 'orchestra:local',
    accounts: catalog.providers.map((p) => ({
      provider: p.id, driver: p.driverKind as 'codex' | 'claudeAgent', binary: process.execPath, home: h.tmp,
      email: p.id + '@example.com', models: p.models.map((m) => m.slug),
    })),
  };
  fs.writeFileSync(path.join(h.tmp, 'strict-agents.json'), JSON.stringify(config));
  h.ctx.t3.strictProfiles = async () => ({
    adapters: [{ provider: config.provider, ...adapterCommand() }],
    accounts: config.accounts.map(({ driver, provider, email, models }) => ({ driver, provider, email: email!, models })),
  });
  catalog.providers.push({ id: config.provider, driverKind: 'acpRegistry', name: 'Strict', status: 'ready',
    models: [{ slug: STRICT_MODEL, name: 'Orchestra', isDefault: false, hidden: false }] });
  vi.spyOn(h.fake, 'agentCatalog').mockResolvedValue(catalog);
  vi.spyOn(cli, 'checkCli').mockResolvedValue();
  requests = [];
  replies = [];
  vi.spyOn(cli, 'runCli').mockImplementation(async (account, { model, effort, prompt }) => {
    requests.push({ account: account.email.split('@')[0]!, model, effort, prompt });
    const next = replies.shift();
    if (!next) throw new Error('No scripted reply.');
    return JSON.stringify(next);
  });
  taskId = h.newTask({ title: 'Strict dispatch', agentSettings: settings }).id;
  root = path.join(h.tmp, 'checkout');
}

async function start() {
  await runAction(h.ctx, taskId, 'start', {});
  const task = h.task(taskId);
  expect(task.stage, task.lastMessage ?? '').toBe('implementing');
  const git = (...args: string[]) => execa('git', ['-C', h.repo, ...args]);
  await git('config', 'user.name', 'Test');
  await git('config', 'user.email', 'test@example.test');
  await git('worktree', 'add', '-b', task.branch!, root, 'main');
  h.fake.setStatus(task.threadId!, 'running', { worktreePath: root });
  await h.tick();
}

function turn() {
  const run = h.openRun(taskId)!;
  const thread = h.fake.get(run.threadId!);
  const prompt = thread.messages.at(-1)!.text;
  expect(thread.detail).toMatchObject({ model: STRICT_MODEL, providerInstanceId: config.provider });
  expect(prompt).toMatch(/^\[\[orchestra-strict-v1:[a-f0-9]{64}\]\]$/);
  expect(JSON.stringify(run)).not.toContain(prompt);
  const controller = new AbortController();
  const submit = (cwd = run.threadRole === 'review' ? h.repo : root) =>
    submitStrictTurn({ cwd, prompt: 'Extra T3 instructions\n' + prompt, signal: controller.signal });
  return { submit, controller, thread };
}

async function complete(...script: unknown[]) {
  const { submit } = turn();
  replies.push(...script);
  const text = await submit();
  await expect(submit()).rejects.toThrow();
  expect(replies).toHaveLength(0);
  await h.finish(taskId, text);
}

describe('strict card to ACP dispatch', () => {
  it('round-trips strict settings through the card API and rejects out-of-policy edits', async () => {
    await prepare();
    const port = 48472;
    const app = createApp({ engine: h.engine, port });
    const headers = { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'x-t3orchestra': '1' };
    const read = async () => (await app.request('/api/t3/agent-models', { headers })).json() as Promise<T3ModelCatalogView>;
    const request = (url: string, method: string, body: unknown) =>
      app.request(url, { method, headers, body: JSON.stringify(body) });
    const catalog = await read();
    expect(catalog.strict?.accounts).toHaveLength(3);
    expect(JSON.stringify(catalog.strict)).not.toMatch(/@example.com|binary|home|email/);
    const created = await request(`/api/boards/${h.board.id}/tasks`, 'POST', { title: 'Scoped', agentSettings: selections });
    expect(created.status).toBe(201);
    const task = await created.json() as TaskView;
    expect(task.agentSettings).toEqual(selections);
    const update = (agentSettings: AgentSettings) => request(`/api/tasks/${task.id}`, 'PATCH', { agentSettings });
    for (const invalid of [
      { subagentTargets: [{ provider: config.provider, model: STRICT_MODEL }] },
      { reviewerSubagentTargets: [{ provider: 'missing', model: AUTO_MODEL }] },
      { executorProvider: 'codex-work', executorEffort: 'low' },
      { reviewerModel: '$default' },
    ]) expect((await update(invalid)).status).toBe(400);
    expect(h.view(task.id).agentSettings).toEqual(selections);
    expect((await update({ subagentMode: 'off' })).status).toBe(200);
    expect(h.view(task.id).agentSettings).toEqual({ ...selections, subagentMode: 'off' });
    h.ctx.t3.strictProfiles = vi.fn().mockRejectedValue(new Error('private login'));
    const disconnected = (await read()).strict!;
    expect(disconnected.setup).toMatchObject(adapterCommand());
    expect(disconnected.accounts).toEqual([]);
    expect(disconnected.error).not.toContain('private login');
    expect((await update({ subagentMode: 'managed' })).status).toBe(400);
    expect(cli.checkCli).not.toHaveBeenCalled();
  });

  it('runs implementation, reviewer, fixes and re-review in the correct account and isolated worktree', async () => {
    await prepare(selections, true);
    let updatedDetails = false;
    h.ctx.bus.subscribe((m) => {
      if (m.event === 'task' && m.data.id === taskId && m.data.refresh === 'detail') updatedDetails = true;
    });
    await start();
    // A card edit after acceptance must not alter the current turn.
    patchTask(h.ctx, taskId, { agentSettings: { subagentTargets: [{ provider: 'claudeAgent', model: 'claude-sonnet-5-5' }] } });
    await complete(
      delegate(1), { action: 'create', path: 'feature.ts', content: 'export const x = 1;\n' }, finish('Added file.'),
      { ...delegate(2), effort: 'medium' }, { action: 'read', path: 'feature.ts' }, finish('Checked.'), done,
    );
    expect(h.task(taskId).stage).toBe('ai_review');
    expect(fs.existsSync(path.join(h.repo, 'feature.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'feature.ts'), 'utf8')).toContain('x = 1');
    await complete(
      delegate(1), { action: 'diff' }, finish('Needs a change.'),
      finish({ verdict: 'changes_requested', summary: 'Fix it', findings: [{ severity: 'major', title: 'Use 2' }] }),
    );
    expect(h.task(taskId).stage).toBe('implementing');
    await complete(delegate(1), { action: 'files', operations: [
      { action: 'read', path: 'feature.ts' }, { action: 'replace', path: 'feature.ts', before: 'x = 1', after: 'x = 2' },
    ] }, finish('Fixed.'), done);
    expect(h.task(taskId).stage).toBe('ai_review');
    await complete(delegate(1), finish('Rechecked.'), pass);
    expect(h.task(taskId).stage).toBe('human_review');
    expect(fs.readFileSync(path.join(root, 'feature.ts'), 'utf8')).toContain('x = 2');
    expect((await execa('git', ['-C', root, 'status', '--porcelain'])).stdout).toBe('');
    expect(updatedDetails).toBe(true);
    const history = h.runsOf(taskId).map((r) => r.agentRun!.strict!);
    expect(history.every((r) => r.status === 'completed' && r.calls.every((c) => c.status === 'completed'))).toBe(true);
    expect(history.map((r) => r.calls.map((c) => [c.role, c.provider, c.model, c.effort]))).toEqual([
      [['executor', 'codex', 'gpt-5.5', 'high'], ['worker', 'codex', 'gpt-5.5-mini', 'low'], ['worker', 'codex-work', 'gpt-5.5', 'medium']],
      [['reviewer', 'claudeAgent', 'claude-opus-5-5', 'medium'], ['review-helper', 'claudeAgent', 'claude-haiku-5-5', undefined]],
      [['executor', 'codex', 'gpt-5.5', 'high'], ['worker', 'claudeAgent', 'claude-sonnet-5-5', undefined]],
      [['reviewer', 'claudeAgent', 'claude-opus-5-5', 'medium'], ['review-helper', 'claudeAgent', 'claude-haiku-5-5', undefined]],
    ]);
    expect(requests.some((r) => r.account === 'codex-work' && r.prompt.includes('x = 1'))).toBe(true);
    expect(requests.every((r) => !/Extra T3 instructions|@example.com|orchestra-strict-v1/.test(r.prompt))).toBe(true);
    expect(requests.filter((r) => r.model === 'claude-opus-5-5').every((r) => !r.prompt.includes('gpt-5.5-mini'))).toBe(true);
  }, 30_000);

  it.each([false, true])('checks deferred findings read-only in Strict mode, including helpers (attempted write=%s)', async (write) => {
    await prepare(selections, true);
    const source = h.newTask({ title: 'Source task' });
    await runAction(h.ctx, source.id, 'start', {});
    await h.finish(source.id, implDone());
    await h.finish(source.id, reviewChanges('minor'));
    const f = taskDetailView(h.db, source.id, { staleAfterMinutes: 15 })!.findingsList[0]!;
    deferFinding(h.ctx, source.id, f.id, { action: 'link', taskId });
    await start();
    expect(h.openRun(taskId)?.kind).toBe('validate');
    if (write) {
      replies.push(delegate(1), { action: 'create', path: 'premature.txt', content: 'must not write' });
      await expect(turn().submit()).rejects.toThrow();
      expect(fs.existsSync(path.join(root, 'premature.txt'))).toBe(false);
      expect(requests[1]?.prompt).toContain('Read-only relevance check');
      return;
    }
    await complete(finish({ summary: 'Verified', checks: [{ findingId: f.id, status: 'confirmed', evidence: 'Read source' }] }));
    expect(h.openRun(taskId)?.kind).toBe('implement');
    expect(requests[0]?.prompt).toContain(f.id);
    await complete({ action: 'create', path: 'fix.txt', content: 'checked' }, done);
    expect(fs.readFileSync(path.join(root, 'fix.txt'), 'utf8')).toBe('checked');
    await complete(pass);
    expect(requests.at(-1)?.prompt).toContain('Read source');
    expect(h.task(taskId).stageReason).toBe('ai_passed');
  }, 30_000);

  it('applies live task and review edits inside their original ACP turns', async () => {
    await prepare(selections, true);
    await start();
    const description = 'Keep data across restarts';
    const initialReview = 'Check the persistence layer';
    const changedReview = 'Verify the migration from version two';
    patchTask(h.ctx, taskId, { description, reviewInstructions: initialReview });
    await complete(done);
    expect(h.task(taskId).stage).toBe('ai_review');
    expect(requests[0]!.prompt).toContain(description);
    expect(requests[0]!.prompt).not.toContain(initialReview);
    const firstReview = h.openRun(taskId)!;
    expect(firstReview.promptText).toContain(initialReview);

    vi.mocked(cli.runCli).mockImplementationOnce(async () => {
      patchTask(h.ctx, taskId, { reviewInstructions: changedReview });
      return JSON.stringify(finish({ verdict: 'changes_requested', summary: 'Stale', findings: [{ severity: 'major', title: 'Old issue' }] }));
    });
    await complete(pass);
    expect(requests.at(-1)!.prompt).toContain(changedReview);
    expect(h.task(taskId)).toMatchObject({ stage: 'human_review', stageReason: 'ai_passed', fixRound: 0 });
    const history = h.runsOf(taskId);
    expect(history).toHaveLength(2);
    expect(history.at(-1)!.id).toBe(firstReview.id);
    expect(h.fake.calls.filter((c) => c.op === 'send')).toHaveLength(0);
    for (const run of history) {
      const change = run.instructionUpdates!.at(-1)!;
      expect(change.state).toBe('sent');
      expect(JSON.parse(run.resultRaw!).appliedUpdate).toBe(change.id);
      expect(run.agentRun?.strict?.status).toBe('completed');
    }
  });

  it('leaves a task edit during review for the executor without acknowledging it as reviewer input', async () => {
    await prepare(selections, true);
    await start();
    await complete(done);
    const taskEdit = 'Switch the implementation to the new storage format';
    patchTask(h.ctx, taskId, { taskInstructions: taskEdit });
    const review = h.openRun(taskId)!;
    expect(review.instructionUpdates!.at(-1)?.target).toBe('task');
    replies.push(pass);
    const text = await turn().submit();
    expect(text).not.toContain('appliedUpdate');
    expect(requests.at(-1)!.prompt).not.toContain(taskEdit);
    expect(h.openRun(taskId)!.instructionUpdates!.at(-1)?.state).not.toBe('sent');
    await h.finish(taskId, text);
    expect(h.task(taskId).stage).toBe('implementing');
    await complete(done);
    expect(requests.at(-1)!.prompt).toContain(taskEdit);
    await complete(pass);
    expect(h.task(taskId).stage).toBe('human_review');
  }, 30_000);

  it('continues on the same task thread when an edit arrives after Strict returns its result', async () => {
    await prepare();
    await start();
    const threadId = h.task(taskId).threadId;
    patchTask(h.ctx, taskId, { description: 'Support both API clients', taskInstructions: 'Keep the legacy format' });
    const first = h.openRun(taskId)!.instructionUpdates!.at(-1)!;
    replies.push(done);
    const text = await turn().submit();
    expect(text).toContain('"appliedUpdate":"' + first.id + '"');
    patchTask(h.ctx, taskId, { taskInstructions: 'Replace the legacy format' });
    await h.finish(taskId, text);
    expect(h.task(taskId)).toMatchObject({ stage: 'implementing', threadId });
    await complete(done);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain('Replace the legacy format');
    expect(requests[1]!.prompt.split('Support both API clients')).toHaveLength(2);
    expect(h.task(taskId).stage).toBe('human_review');
  });

  it('accepts a correction delivered after the reconciler read the active run in the same poll', async () => {
    await prepare();
    await start();
    const { thread, submit } = turn();
    const list = h.fake.list.bind(h.fake);
    vi.spyOn(h.fake, 'list').mockImplementationOnce(async (project) => {
      // The tracked run was read before this edit. Both the edit and its receipt arrive before list returns.
      patchTask(h.ctx, taskId, { taskInstructions: 'Include a fallback for older clients' });
      replies.push(done);
      h.fake.finishRun(thread.detail.threadId, await submit());
      return list(project);
    });
    await h.tick();
    expect(requests[0]!.prompt).toContain('Include a fallback for older clients');
    expect(h.runsOf(taskId)).toHaveLength(1);
    expect(h.task(taskId).stage).toBe('human_review');
  });

  it('can enter and leave strict mode on a continuing thread without leaking an ordinary prompt to the adapter', async () => {
    await prepare({ ...selections, subagentMode: 'default' });
    await start();
    await h.finish(taskId, implDone());
    patchTask(h.ctx, taskId, { agentSettings: { subagentMode: 'off' } });
    await runAction(h.ctx, taskId, 'request-changes', { text: 'Use strict' });
    await complete(done);
    expect(requests[0]?.prompt).toContain('Delegation is disabled.');
    patchTask(h.ctx, taskId, { agentSettings: { subagentMode: 'ask-off' } });
    await runAction(h.ctx, taskId, 'request-changes', { text: 'Normal mode' });
    const thread = h.fake.get(h.task(taskId).threadId!);
    expect(thread.detail).toMatchObject({ providerInstanceId: 'codex', model: 'gpt-5.5' });
    expect(thread.messages.at(-1)?.text).toContain('Normal mode');
  });

  it('switches the main subscription inside the original ACP thread and checks manual selection changes', async () => {
    await prepare({ ...selections, subagentMode: 'off' });
    await start();
    await complete(done);
    const id = h.task(taskId).threadId!;
    patchTask(h.ctx, taskId, { agentSettings: { executorProvider: 'codex-work', executorEffort: 'medium' } });
    await runAction(h.ctx, taskId, 'request-changes', { text: 'Next turn' });
    expect(h.openRun(taskId)?.agentRun?.action).toBe('continue');
    expect(h.fake.calls.some((c) => c.op === 'configure')).toBe(false);
    await complete(done);
    expect(requests.map((r) => [r.account, r.effort])).toEqual([['codex', 'high'], ['codex-work', 'medium']]);
    const thread = h.fake.get(id);
    const length = thread.messages.length;
    thread.detail.providerInstanceId = 'codex';
    thread.detail.model = 'gpt-5.5';
    await runAction(h.ctx, taskId, 'request-changes', { text: 'Must not be delivered' });
    expect(h.task(taskId).stage).toBe('failed');
    expect(thread.messages).toHaveLength(length);
    expect(requests).toHaveLength(2);
  });

  it('blocks a removed ACP transport before creating any T3 thread', async () => {
    await prepare();
    const catalog = await catalogWithBindings(h.ctx, true, []);
    expect(JSON.stringify(catalog)).not.toMatch(/@example.com|binary|workspace|\.exe/);
    (await h.fake.agentCatalog()).providers.find((p) => p.id === config.provider)!.driverKind = 'codex';
    await runAction(h.ctx, taskId, 'start', {});
    expect(h.task(taskId).stage).toBe('failed');
    expect(h.fake.calls.some((c) => c.op === 'start')).toBe(false);
    expect(cli.checkCli).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it('rejects a changed subscription before thread start without substituting another account', async () => {
    await prepare();
    const profiles = await h.ctx.t3.strictProfiles!();
    profiles.accounts.find((a) => a.provider === 'codex-work')!.email = 'another@example.invalid';
    h.ctx.t3.strictProfiles = vi.fn().mockResolvedValue(profiles);
    await runAction(h.ctx, taskId, 'start', {});
    expect(h.ctx.t3.strictProfiles).toHaveBeenCalledTimes(1);
    expect(h.task(taskId).stage).toBe('failed');
    expect(h.fake.calls.some((c) => c.op === 'start')).toBe(false);
    expect(cli.checkCli).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it('checks the primary model, rejects a failed helper login and never enters a T3 turn', async () => {
    await prepare();
    vi.mocked(cli.checkCli).mockImplementation(async (account) => {
      if (account.email.startsWith('codex-work@')) throw new Error('Subscription unavailable');
    });
    await runAction(h.ctx, taskId, 'start', {});
    expect(cli.checkCli).toHaveBeenCalledTimes(2);
    expect(vi.mocked(cli.checkCli).mock.calls[0]?.[1]).toMatchObject({ model: 'gpt-5.5', effort: 'high' });
    expect(h.task(taskId).stage).toBe('failed');
    expect(h.fake.calls.some((c) => c.op === 'start')).toBe(false);
    expect(requests).toEqual([]);
  });

  it('hides malformed binding content and keeps ordinary runs independent of strict settings', async () => {
    await prepare({ ...selections, subagentMode: 'instruction' });
    fs.writeFileSync(path.join(h.tmp, 'strict-agents.json'), '{ "provider": "private@example.invalid", broken }');
    h.ctx.t3.strictProfiles = vi.fn().mockRejectedValue(new Error('Login information'));
    const catalog = await catalogWithBindings(h.ctx, true, []);
    expect(catalog.strict?.error).toMatch(/invalid or unreadable/);
    expect(JSON.stringify(catalog)).not.toMatch(/private@example.invalid|Login information/);
    await runAction(h.ctx, taskId, 'start', {});
    expect(h.task(taskId).stage).toBe('implementing');
    expect(h.ctx.t3.strictProfiles).not.toHaveBeenCalled();
    expect(cli.checkCli).not.toHaveBeenCalled();
  });

  it('rejects a different working directory before making any model request', async () => {
    await prepare();
    await start();
    await expect(turn().submit(h.repo)).rejects.toThrow();
    expect(requests).toEqual([]);
    await h.finish(taskId, implDone());
    expect(h.task(taskId).stage).toBe('failed');
  });

  it('never accepts an unverified review or generates fixes from it', async () => {
    await prepare(selections, true);
    await start();
    await complete(done);
    await h.finish(taskId, reviewPass());
    expect(h.task(taskId)).toMatchObject({ stage: 'human_review', reviewScore: null });
    expect(h.runsOf(taskId).at(-1)?.status).toBe('failed');
  });

  it('refuses an edited answer even after a real dispatcher result', async () => {
    await prepare();
    await start();
    replies.push(done);
    await turn().submit();
    await h.finish(taskId, implDone('altered'));
    expect(h.task(taskId).stage).toBe('failed');
  });

  it('records rejected delegation and discards pending work on failure', async () => {
    await prepare();
    await start();
    replies.push({ action: 'create', path: 'pending.ts', content: 'not written' }, { ...delegate(1), provider: 'elsewhere' });
    await expect(turn().submit()).rejects.toThrow();
    expect(fs.existsSync(path.join(root, 'pending.ts'))).toBe(false);
    const audit = h.openRun(taskId)!.agentRun?.strict;
    expect(audit?.status).toBe('failed');
    expect(audit?.calls.at(-1)).toMatchObject({ role: 'worker', status: 'denied' });
    expect(requests.every((r) => r.account === 'codex')).toBe(true);
  });
});
