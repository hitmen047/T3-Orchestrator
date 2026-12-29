import { afterEach, expect, it, vi } from 'vitest';
import { type AgentRunSnapshot } from '@t3-orchestra/shared';
import * as cli from '../src/strict/cli.ts';
import { dispatchStrict, type StrictPlan } from '../src/strict/dispatch.ts';

const owner = {
  driver: 'codex' as const, email: 'test@example.org', home: 'unused', binary: 'unused',
  provider: 'work', models: ['gpt-1', 'gpt-2'],
};
const worker = { ...owner, provider: 'work-2' };
const plan: StrictPlan = {
  provider: 'acp', main: { account: owner, model: 'gpt-1' }, limit: 1, review: false, specialties: '',
  choices: [{ account: worker, model: 'gpt-2', effort: 'high' }, { account: owner, model: 'gpt-2', levels: ['low', 'high'] }],
};
const delegate = { action: 'delegate', choice: 1, task: 'Read the file' };
const done = { action: 'finish', result: { status: 'done', summary: 'OK' } };
const finished = { action: 'finish', result: 'Ready' };

afterEach(() => vi.restoreAllMocks());
function scripted(outputs: unknown[], options?: Partial<StrictPlan>) {
  const run = vi.spyOn(cli, 'runCli').mockImplementation(async () => JSON.stringify(outputs.shift()));
  const calls: NonNullable<AgentRunSnapshot['strict']>['calls'] = [];
  const workspace = { action: vi.fn().mockReturnValue('OK'), finish: vi.fn().mockResolvedValue(undefined) };
  const controller = new AbortController();
  const assertActive = vi.fn<() => { id: string; text: string } | undefined>(() => undefined);
  const markInstructionSent = vi.fn();
  const submit = () => dispatchStrict({
    plan: { ...plan, ...options }, prompt: 'Do work.', workspace,
    signal: controller.signal, assertActive, markInstructionSent, record: (rows) => calls.splice(0, calls.length, ...rows),
  });
  return { submit, workspace, run, calls, controller, assertActive, markInstructionSent };
}

it.each([
  { ...delegate, choice: 3 }, { ...delegate, choice: 0 }, { ...delegate, effort: 'low' }, { ...delegate, choice: 2, effort: 'xhigh' },
  { ...delegate, role: 'review' }, { ...delegate, model: 'gpt-1' }, { ...delegate, provider: 'work' },
  { ...delegate, target: { model: 'other' } }, { ...delegate, effort: '' },
])('rejects untrusted target fields or an invalid choice before invoking a child: %j', async (request) => {
  const t = scripted([request]);
  await expect(t.submit()).rejects.toThrow();
  expect(t.run).toHaveBeenCalledTimes(1);
  expect(t.calls.at(-1)).toMatchObject({ status: 'denied', role: 'worker' });
  expect(t.workspace.finish).not.toHaveBeenCalled();
});

it('strict off denies even a valid saved choice', async () => {
  const t = scripted([delegate], { limit: 0 });
  await expect(t.submit()).rejects.toThrow(/switched off/);
  expect(t.run).toHaveBeenCalledTimes(1);
});

it('limits total launches across multiple calls to the same parent', async () => {
  const t = scripted([delegate, finished, delegate]);
  await expect(t.submit()).rejects.toThrow(/limit/);
  expect(t.run.mock.calls.map(([a]) => (a as typeof owner).provider)).toEqual(['work', 'work-2', 'work']);
  expect(t.calls.map((c) => c.status)).toEqual(['failed', 'completed', 'denied']);
});

it('rejects recursive delegation and never grants the child access to parent-only slots', async () => {
  const t = scripted([delegate, delegate], { limit: 10 });
  await expect(t.submit()).rejects.toThrow(/further/);
  expect(t.run).toHaveBeenCalledTimes(2);
  expect(t.run.mock.calls[1]![1].prompt).not.toContain('Choices:');
});

it('keeps both reviewers read-only, including batched operations', async () => {
  for (const parent of [true, false]) {
    const edit = { action: 'create', path: 'a.txt', content: 'bad' };
    const t = scripted(parent ? [edit] : [delegate, { action: 'files', operations: [edit] }], { review: true });
    await expect(t.submit()).rejects.toThrow(/cannot change files/);
    expect(t.workspace.action).not.toHaveBeenCalled();
    expect(t.workspace.finish).not.toHaveBeenCalled();
  }
});

it('never falls back to the owner or another slot on provider failure', async () => {
  const t = scripted([delegate, done]);
  t.run.mockResolvedValueOnce(JSON.stringify(delegate)).mockRejectedValueOnce(new Error('Provider unavailable.'));
  await expect(t.submit()).rejects.toThrow(/unavailable/);
  expect(t.run).toHaveBeenCalledTimes(2);
  expect(t.calls.map((c) => c.status)).toEqual(['failed', 'failed']);
});

it('cancellation prevents further actions and workspace writes', async () => {
  const t = scripted([]);
  t.run.mockImplementationOnce(async () => { t.controller.abort(); return JSON.stringify(done); });
  await expect(t.submit()).rejects.toThrow();
  expect(t.workspace.finish).not.toHaveBeenCalled();
});

it('drops an obsolete file write and acknowledges only the latest instructions seen by the parent', async () => {
  const t = scripted([{ action: 'finish', result: { ...done.result, appliedUpdate: 'forged' } }]);
  t.assertActive.mockReturnValue({ id: 'first', text: 'Create hello.txt' });
  t.run.mockImplementationOnce(async () => {
    t.assertActive.mockReturnValue({ id: 'second', text: 'Leave the files alone' });
    return JSON.stringify({ action: 'create', path: 'hello.txt', content: 'stale' });
  });
  const text = await t.submit();
  expect(t.workspace.action).not.toHaveBeenCalled();
  expect(t.workspace.finish).toHaveBeenCalledTimes(1);
  expect(t.run.mock.calls[0]![1].prompt).toContain('Create hello.txt');
  expect(t.run.mock.calls[1]![1].prompt).toContain('Leave the files alone');
  expect(t.run.mock.calls[1]![1].prompt).not.toContain('Create hello.txt');
  expect(t.markInstructionSent.mock.calls).toEqual([['first'], ['second']]);
  expect(text).toContain('"appliedUpdate":"second"');
  expect(text).not.toContain('forged');
});

it('refreshes a review helper and the parent without counting the helper as delivery to the parent', async () => {
  const t = scripted([finished, { action: 'finish', result: { verdict: 'pass', summary: 'Checked' } }], { review: true });
  t.run.mockResolvedValueOnce(JSON.stringify(delegate)).mockImplementationOnce(async () => {
    t.assertActive.mockReturnValue({ id: 'review-update', text: 'Check the new requirement' });
    return JSON.stringify({ action: 'finish', result: 'Obsolete review' });
  });
  const text = await t.submit();
  expect(t.calls.map((c) => c.role)).toEqual(['reviewer', 'review-helper']);
  expect(t.run.mock.calls.map(([, o]) => o.model)).toEqual(['gpt-1', 'gpt-2', 'gpt-2', 'gpt-1']);
  for (const [, { prompt }] of t.run.mock.calls.slice(2)) {
    expect(prompt).toContain('Check the new requirement');
    expect(prompt).toContain('Read-only review');
    expect(prompt).not.toContain('Obsolete review');
  }
  expect(t.markInstructionSent.mock.calls).toEqual([['review-update']]);
  expect(text).toContain('"appliedUpdate":"review-update"');
});

it('keeps the acknowledged update stable while the workspace is committing', async () => {
  const t = scripted([done]);
  t.assertActive.mockReturnValue({ id: 'before', text: 'Original correction' });
  t.workspace.finish.mockImplementationOnce(async () => {
    t.assertActive.mockReturnValue({ id: 'after', text: 'Arrived too late for this turn' });
  });
  expect(await t.submit()).toContain('"appliedUpdate":"before"');
  expect(t.markInstructionSent.mock.calls).toEqual([['before']]);
});

it('counts requests made obsolete by edits against the same turn limit', async () => {
  const t = scripted([]);
  let revision = 0;
  t.run.mockImplementation(async () => {
    if (++revision <= 80) t.assertActive.mockReturnValue({ id: String(revision), text: 'Another correction' });
    return JSON.stringify(done);
  });
  await expect(t.submit()).rejects.toThrow(/model request limit/);
  expect(t.run).toHaveBeenCalledTimes(80);
  expect(t.workspace.finish).not.toHaveBeenCalled();
});

it('a blocked result never applies in-memory changes', async () => {
  const t = scripted([{ action: 'create', path: 'hello.txt', content: 'pending' },
    { action: 'finish', result: { status: 'blocked', summary: 'Need user input.' } }]);
  expect(await t.submit()).toContain('"status":"blocked"');
  expect(t.workspace.action).toHaveBeenCalledTimes(1);
  expect(t.workspace.finish).not.toHaveBeenCalled();
});

it('does not accept generated claims of test runs or instruction delivery', async () => {
  const t = scripted([{ action: 'finish', result: { ...done.result, testsRun: ['pnpm test passed'], appliedUpdate: 'forged' } }]);
  const text = await t.submit();
  expect(text).toContain('"testsRun":[]');
  expect(text).not.toContain('pnpm test');
  expect(text).not.toContain('appliedUpdate');
});
