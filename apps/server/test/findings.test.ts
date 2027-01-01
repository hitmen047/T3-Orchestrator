import fs from 'node:fs';
import path from 'node:path';
import { execa } from 'execa';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FINDINGS_ASSISTANT, type CreateBoardBody, type FindingView, type ReviewFinding, type TaskAction, type TaskActionBody } from '@t3-orchestra/shared';
import { runs, taskLinks, tasks } from '../src/db/schema.ts';
import { boardView, taskDetailView } from '../src/db/views.ts';
import { runAction } from '../src/engine/actions.ts';
import { createBoard, exportBoard, patchBoard } from '../src/engine/boards.ts';
import { findingDraft } from '../src/engine/findingAssistant.ts';
import { deferFinding } from '../src/engine/findings.ts';
import { createTask, patchTask } from '../src/engine/tasks.ts';
import { createApp } from '../src/http/app.ts';
import { taskMarkdown } from '../src/mcp/report.ts';
import { fence, gitRepo, implDone, reviewPass, setup, type Harness } from './harness.ts';

let h: Harness;
afterEach(() => h?.cleanup());

const issue: ReviewFinding = { severity: 'major', file: 'a.ts', line: 42, title: 'Lost writes', detail: 'The old state overwrites a later update.', suggestion: 'Check the version.' };
const review = (...findings: ReviewFinding[]) => fence({ verdict: 'changes_requested', summary: 'Issue found', findings });
const check = (f: FindingView, status: string) => ({ findingId: f.id, status, evidence: 'Observed at a.ts:42 on main' });
const report = (...checks: ReturnType<typeof check>[]) => fence({ summary: 'Checked the base', checks });
const detail = (id: string) => taskDetailView(h.db, id, { staleAfterMinutes: 15 })!;
const action = (id: string, event: TaskAction, body: TaskActionBody = {}) => runAction(h.ctx, id, event, body);

async function reviewed(board: Partial<CreateBoardBody> = {}, findings = [issue]) {
  h = await setup({ board: { maxFixRounds: 0, aiReview: true, mergeStrategy: 'manual', ...board } });
  const source = h.newTask({ title: 'Save the document', description: 'Original brief', reviewInstructions: 'Private reviewer note' });
  await action(source.id, 'start');
  await h.finish(source.id, implDone());
  await h.finish(source.id, review(...findings));
  const rows = detail(source.id).findingsList;
  const f = rows[0]!;
  const draft = findingDraft(h.ctx, source.id, f.id).draft;
  return { source, f, draft, rows, create: () => deferFinding(h.ctx, source.id, f.id, { action: 'create', draft }) };
}

describe('AI finding transfers', () => {
  it('atomically creates one backlog task through HTTP, keeps evidence and protects ownership', async () => {
    const { source, f, draft } = await reviewed();
    const app = createApp({ engine: h.engine, port: 4417 });
    const url = '/api/tasks/' + source.id + '/findings/' + f.id;
    const headers = { host: '127.0.0.1:4417', 'content-type': 'application/json', 'x-t3orchestra': '1' };
    const post = (op: string, body: unknown) => app.request(url + '/' + op, { method: 'POST', headers, body: JSON.stringify(body) });
    expect((await app.request(url + '/draft', { headers })).status).toBe(200);
    expect((await post('analyze', {})).status).toBe(409);
    expect((await post('defer', { action: 'create', draft: { ...draft, title: '' } })).status).toBe(400);
    const send = () => post('defer', { action: 'create', draft: { ...draft, title: 'Edited title' }, dependsOnSource: true });
    const result = await Promise.all([send(), send()]);
    expect(result.map((r) => r.status).sort()).toEqual([201, 409]);
    const body = await result.find((r) => r.status === 201)!.json() as { target: { id: string } };
    const child = detail(body.target.id);
    expect(child).toMatchObject({ title: 'Edited title', stage: 'backlog', originNumbers: [source.number], deps: [{ id: source.id }] });
    expect(child.links[0]).toMatchObject({ kind: 'deferred_finding', source: { id: source.id }, snapshot: { finding: f } });
    expect(h.view(source.id).findings).toEqual({ open: {}, total: 1, deferred: 1 });
    expect(detail(source.id).links).toEqual(child.links);
    expect(h.db.select().from(tasks).all()).toHaveLength(2);
    await expect(action(source.id, 'dismiss-finding', { findingId: f.id })).rejects.toThrow(/changed/);
    await expect(action(child.id, 'dismiss-finding', { findingId: f.id })).rejects.toThrow(/not found/);
    patchTask(h.ctx, source.id, { description: 'Edited after transfer' });
    expect(detail(child.id).links[0]!.snapshot.description).toBe('Original brief');
    expect(JSON.stringify(exportBoard(h.ctx, h.board.id))).toContain('deferred_finding');
    const report = await taskMarkdown(h.ctx, boardView(h.db, h.board), child);
    expect(report).toContain('deferred_finding from #1');
    expect(report).toContain(f.id);
    expect(report).toContain(f.detail);
    expect(report).not.toContain('Private reviewer note');
  });

  it('rejects cross-board, self and invalid regression transfers without losing a finding or consuming a task number', async () => {
    const { source, f, draft, create } = await reviewed();
    const other = await createBoard(h.ctx, { name: 'Another project', projectPath: await gitRepo(path.join(h.tmp, 'another')) });
    const elsewhere = createTask(h.ctx, other.id, { ...draft, dependsOn: [], providerOverride: null, modelOverride: null, skipAiReview: false, milestoneId: null });
    for (const id of [source.id, elsewhere.id]) {
      expect(() => deferFinding(h.ctx, source.id, f.id, { action: 'link', taskId: id })).toThrow(/same board/);
      expect(() => patchTask(h.ctx, source.id, { contextLinks: [{ taskId: id, note: '' }] })).toThrow();
    }
    expect(() => deferFinding(h.ctx, source.id, f.id, { action: 'create', draft, regressionOf: source.id })).toThrow(/completed/);
    expect(detail(source.id).findingsList).toEqual([f]);
    expect(h.db.select().from(taskLinks).all()).toEqual([]);
    expect(create().number).toBe(source.number + 1);
  });

  it('restores only a discarded transfer and preserves the old link on a second transfer', async () => {
    const { source, f, create } = await reviewed();
    const target = create();
    await expect(action(source.id, 'restore-finding', { findingId: f.id })).rejects.toThrow(/discarded/);
    await action(target.id, 'discard');
    await action(source.id, 'restore-finding', { findingId: f.id });
    expect(h.view(source.id).findings.open.major).toBe(1);
    const next = create();
    expect(detail(source.id).links.filter((l) => !l.retiredAt).map((l) => l.target.id)).toEqual([next.id]);
    expect(detail(target.id).links[0]!.retiredAt).toBeTruthy();
    expect(h.view(target.id).originNumbers).toEqual([]);
  });

  it('keeps manual context optional and outside scheduling, with current links even in custom prompts and live edits', async () => {
    h = await setup();
    const related = h.newTask({ title: 'Related change', description: 'Useful background', reviewInstructions: 'Private' });
    const ordinary = h.newTask({ title: 'Independent task' });
    expect(detail(ordinary.id).links).toEqual([]);
    const t = h.newTask({ title: 'Manual', contextLinks: [{ taskId: related.id, note: 'Check migration' }] });
    expect(h.view(t.id)).toMatchObject({ deps: [], originNumbers: [] });
    fs.mkdirSync(path.join(h.tmp, 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(h.tmp, 'prompts', 'implement.md'), 'Custom implementation');
    fs.writeFileSync(path.join(h.tmp, 'prompts', 'review.md'), 'Custom review');
    await action(t.id, 'start');
    expect(h.openRun(t.id)).toMatchObject({ kind: 'implement' });
    expect(h.openRun(t.id)!.promptText).toContain('Check migration');
    expect(h.openRun(t.id)!.promptText).not.toContain('Private');
    await h.finish(t.id, implDone());
    expect(h.openRun(t.id)!.promptText).toContain('Useful background');
    patchTask(h.ctx, t.id, { contextLinks: [], expectedInstructionsVersion: 0 });
    expect(h.openRun(t.id)!.instructionUpdates?.at(-1)?.target).toBe('task');
    await h.finish(t.id, reviewPass());
    expect(h.openRun(t.id)?.kind).toBe('changes');
    expect(h.openRun(t.id)!.promptText).not.toContain('Check migration');
    expect(detail(related.id).links).toEqual([]);
  });
});

describe('relevance and review', () => {
  it('checks before editing, continues in the same thread, and gives both agents evidence without leaking reviewer notes', async () => {
    const { f, create } = await reviewed();
    const child = create();
    await action(child.id, 'start');
    const initial = h.openRun(child.id)!;
    expect(initial.kind).toBe('validate');
    expect(initial.promptText).toContain(f.id);
    expect(initial.promptText).not.toContain('Private reviewer note');
    await h.finish(child.id, report(check(f, 'confirmed')));
    const implementation = h.openRun(child.id)!;
    expect(implementation).toMatchObject({ kind: 'implement', threadId: initial.threadId });
    expect(implementation.promptText).toContain('Observed at a.ts');
    await h.finish(child.id, implDone());
    expect(h.openRun(child.id)!.promptText).toContain('Original brief');
    expect(h.openRun(child.id)!.promptText).toContain('Independently verify');
    await h.finish(child.id, reviewPass());
    expect(h.task(child.id).stageReason).toBe('ai_passed');
  });

  it('resumes the first unsent implementation after validation with the latest brief and evidence', async () => {
    const { f, create } = await reviewed({ agentSettings: {
      executorProvider: 'codex', executorModel: 'gpt-5.5', executorEffort: 'high',
    } });
    const child = create();
    await action(child.id, 'start');
    const { threadId } = h.openRun(child.id)!;
    patchTask(h.ctx, child.id, { agentSettings: { executorEffort: 'medium' } });
    h.fake.failNextConfigure = true;
    await h.finish(child.id, report(check(f, 'confirmed')));
    expect(h.task(child.id)).toMatchObject({ stage: 'failed', stageReason: 'start_failed', findingCheck: { outcome: 'implement' } });
    patchTask(h.ctx, child.id, { taskInstructions: 'Preserve the undo stack.' });
    await action(child.id, 'resume');
    const resumed = h.openRun(child.id)!;
    expect(resumed).toMatchObject({ kind: 'implement', threadId });
    expect(resumed.promptText).toContain('Observed at a.ts');
    expect(resumed.promptText).toContain('Preserve the undo stack.');
    expect(resumed.promptText).toContain(child.title);
  });

  it.each([true, false])('requires manual closure after an already-fixed report and independent review (confirmed=%s)', async (confirmed) => {
    const { f, create } = await reviewed({ autoApproveBelow: 8 });
    const child = create();
    await action(child.id, 'start');
    await h.finish(child.id, report(check(f, 'already_fixed')));
    expect(h.openRun(child.id)!.promptText).toContain('Resolution verification');
    await h.finish(child.id, fence({ verdict: 'pass', summary: 'Checked main', resolution: { confirmed, evidence: 'Checked test' }, humanReview: { score: 1 } }));
    expect(h.task(child.id)).toMatchObject({ stage: 'human_review', stageReason: confirmed ? 'already_resolved' : 'relevance_unclear',
      findingCheck: { review: { confirmed } } });
    for (const a of ['approve', 'open-pr', 'update-branch'] as const) await expect(action(child.id, a)).rejects.toThrow(/Check the deferred/);
    await action(child.id, 'mark-done');
    expect(h.runsOf(child.id).map((r) => r.kind)).toEqual(['validate', 'review']);
  });

  it('keeps unknown, unmerged, invalid and non-reproducible checks out of implementation and supports a recheck', async () => {
    const { f, create } = await reviewed();
    const child = create();
    await patchBoard(h.ctx, h.board.id, { aiReview: false });
    await action(child.id, 'start');
    for (const result of [implDone(), report(check(f, 'confirmed'), check(f, 'confirmed')),
      report(check(f, 'source_not_merged')), report(check(f, 'inconclusive')), report(check(f, 'not_reproducible'))]) {
      await h.finish(child.id, result);
      expect(h.task(child.id).stageReason).toBe('relevance_unclear');
      expect(h.openRun(child.id)).toBeUndefined();
      await action(child.id, 'request-changes', { text: 'Recheck on current base' });
      expect(h.openRun(child.id)?.kind).toBe('validate');
    }
    await h.finish(child.id, report(check(f, 'already_fixed')));
    expect(h.task(child.id).stageReason).toBe('already_resolved');
    expect(h.openRun(child.id)).toBeUndefined();
  });

  it('validates every finding on an existing task, including a transfer during implementation, and rechecks after Retry fresh', async () => {
    const { source, rows } = await reviewed({}, [issue, { ...issue, title: 'Second symptom' }]);
    const t = h.newTask({ title: 'Work in progress' });
    await action(t.id, 'start');
    for (const f of rows) deferFinding(h.ctx, source.id, f.id, { action: 'link', taskId: t.id });
    await h.finish(t.id, implDone());
    expect(h.openRun(t.id)!.kind).toBe('validate');
    await h.finish(t.id, report(check(rows[0]!, 'confirmed')));
    expect(h.task(t.id).stageReason).toBe('relevance_unclear');
    await action(t.id, 'request-changes', { text: 'Confirm both' });
    await h.finish(t.id, report(check(rows[0]!, 'confirmed'), check(rows[1]!, 'already_fixed')));
    expect(h.openRun(t.id)?.kind).toBe('implement');
    await h.finish(t.id, 'oops', 'failed');
    await action(t.id, 'retry-fresh');
    expect(h.openRun(t.id)?.kind).toBe('validate');
    expect(detail(t.id).links).toHaveLength(2);
  });

  it('can restart an unmerged check on a new base without losing the original worktree or the finding', async () => {
    const { source, f, create } = await reviewed();
    await expect(action(source.id, 'recheck-on-base')).rejects.toThrow(/deferred task/);
    const target = create();
    const first = await action(target.id, 'start');
    await h.finish(target.id, report(check(f, 'source_not_merged')));
    const next = await action(target.id, 'recheck-on-base');
    expect(next.attempt).toBe(first.attempt + 1);
    expect(next.branch).not.toBe(first.branch);
    expect(next.threadId).not.toBe(first.threadId);
    expect(h.openRun(target.id)?.kind).toBe('validate');
    expect(h.openRun(target.id)?.promptText).toContain(f.id);
    expect(detail(target.id).runs[0]?.threadId).toBe(first.threadId);
  });

  it('checks the real worktree for edits and base drift before authorizing any implementation turn', async () => {
    const { create, f } = await reviewed();
    const target = create();
    const initial = await action(target.id, 'start');
    const root = path.join(h.tmp, 'validation-tree');
    const git = (...args: string[]) => execa('git', ['-C', h.repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    await git('worktree', 'add', '-b', initial.branch!, root, 'main');
    h.fake.setStatus(initial.threadId!, 'running', { worktreePath: root });
    fs.writeFileSync(path.join(root, 'unexpected.txt'), 'Do not remove this file.');
    await h.finish(target.id, report(check(f, 'confirmed')));
    expect(h.task(target.id).findingCheck?.summary).toContain('uncommitted');
    expect(h.task(target.id).stageReason).toBe('relevance_unclear');
    expect(fs.readFileSync(path.join(root, 'unexpected.txt'), 'utf8')).toBe('Do not remove this file.');
    await git('commit', '--allow-empty', '-m', 'Intervening work');
    await action(target.id, 'request-changes', { text: 'Check again' });
    await h.finish(target.id, report(check(f, 'confirmed')));
    expect(h.task(target.id).findingCheck?.summary).toContain('latest base');
    const next = await action(target.id, 'recheck-on-base');
    const current = path.join(h.tmp, 'new-tree');
    await git('worktree', 'add', '-b', next.branch!, current, 'main');
    h.fake.setStatus(next.threadId!, 'running', { worktreePath: current });
    await h.finish(target.id, report(check(f, 'confirmed')));
    expect(h.openRun(target.id)?.kind).toBe('implement');
  }, 20_000);

  it('keeps a discarded blocker visible to later reviews without automatically accepting it', async () => {
    const { source, create } = await reviewed({ autoApproveBelow: 7 });
    const child = create();
    expect(h.task(source.id).stageReason).toBe('deferred_blockers');
    await action(child.id, 'discard');
    await action(source.id, 'rerun-review');
    await h.finish(source.id, reviewPass(1));
    expect(h.task(source.id).stageReason).toBe('deferred_blockers');
    await action(source.id, 'rerun-review');
    await h.finish(source.id, review(issue));
    expect(h.view(source.id).findings.open.major).toBe(1);
  });

  it('supersedes a passing in-flight review on the receiving card before auto-approval', async () => {
    const { source, f } = await reviewed({ autoApproveBelow: 7 });
    const existing = h.newTask({ title: 'Existing work', reviewInstructions: 'Do not forward this private note.' });
    await action(existing.id, 'start');
    await h.finish(existing.id, implDone());
    const reviewer = h.openRun(existing.id)!;
    expect(reviewer.kind).toBe('review');
    deferFinding(h.ctx, source.id, f.id, { action: 'link', taskId: existing.id });
    expect(h.openRun(existing.id)?.instructionUpdates?.at(-1)).toMatchObject({ target: 'task', readOnly: true, state: 'deferred' });
    await h.finish(existing.id, reviewPass(1));
    expect(h.openRun(existing.id)?.kind).toBe('validate');
    expect(h.openRun(existing.id)?.promptText).toContain(f.id);
    expect(h.openRun(existing.id)?.promptText).not.toContain('Do not forward');
    expect(h.task(existing.id).reviewScore).toBeNull();
  });

  it('sends an updated deferred list to a source reviewer and rejects a verdict from before that update', async () => {
    const { source, create, f } = await reviewed({ autoApproveBelow: 7 });
    await action(source.id, 'rerun-review');
    const old = h.openRun(source.id)!;
    create();
    expect(h.openRun(source.id)?.instructionUpdates?.at(-1)?.text).toContain(f.id);
    await h.finish(source.id, reviewPass(1));
    expect(h.openRun(source.id)).toMatchObject({ kind: 'review', round: old.round! + 1 });
    expect(h.openRun(source.id)?.promptText).toContain(f.id);
    await h.finish(source.id, reviewPass(1));
    expect(h.task(source.id).stageReason).toBe('deferred_blockers');
  });

  it('does not auto-approve an empty implementation even if the first check confirmed a problem', async () => {
    const { f, create } = await reviewed({ autoApproveBelow: 7 });
    const target = create();
    const initial = await action(target.id, 'start');
    h.fake.setStatus(initial.threadId!, 'running', { worktreePath: h.repo });
    await h.finish(target.id, report(check(f, 'confirmed')));
    await h.finish(target.id, implDone('No more changes needed'));
    await h.finish(target.id, reviewPass(1));
    expect(h.task(target.id)).toMatchObject({ stage: 'human_review', diffStat: { files: 0 } });
  });

  it('does not duplicate or auto-approve deferred blockers, while retaining escalations and changed evidence', async () => {
    const { source, f, create } = await reviewed({ autoApproveBelow: 8 });
    create();
    await action(source.id, 'rerun-review');
    expect(h.openRun(source.id)?.promptText).toContain('repeatOf');
    await h.finish(source.id, review({ ...issue, repeatOf: f.id, line: 54 }));
    expect(h.task(source.id).stageReason).toBe('deferred_blockers');
    expect(detail(source.id).findingsList).toHaveLength(1);
    await action(source.id, 'rerun-review');
    await h.finish(source.id, reviewPass(1));
    expect(h.task(source.id).stageReason).toBe('deferred_blockers');
    await patchBoard(h.ctx, h.board.id, { maxFixRounds: 1 });
    await action(source.id, 'rerun-review');
    await h.finish(source.id, review(issue, { ...issue, severity: 'blocker', repeatOf: f.id },
      { ...issue, detail: 'A different failure', repeatOf: f.id }));
    expect(h.view(source.id).findings).toEqual({ total: 3, deferred: 1, open: { major: 1, blocker: 1 } });
    expect(h.openRun(source.id)?.kind).toBe('fix');
    expect(h.openRun(source.id)?.promptText).toContain('A different failure');
  });
});

const assistant = { ...DEFAULT_FINDINGS_ASSISTANT, enabled: true, provider: 'codex', model: 'gpt-5.5', effort: 'high' };

async function assistantRun(id: string) {
  const read = () => h.db.select().from(runs).all().find((r) => r.id === id)!;
  await vi.waitFor(() => expect(read().status).toBe('active'));
  return read();
}

describe('AI findings assistant', () => {
  it('preserves manual creation when the saved model becomes unavailable, with no fallback model call', async () => {
    const { source, f, draft, create } = await reviewed({ findingsAssistant: assistant });
    const before = h.fake.calls.filter((c) => c.op === 'start').length;
    vi.spyOn(h.fake, 'agentCatalog').mockRejectedValue(new Error('Catalog unavailable'));
    const proposed = findingDraft(h.ctx, source.id, f.id, true);
    expect(proposed.draft).toEqual(draft);
    await vi.waitFor(() => expect(findingDraft(h.ctx, source.id, f.id).analysis?.status).toBe('failed'));
    expect(h.fake.calls.filter((c) => c.op === 'start')).toHaveLength(before);
    expect(h.task(source.id).stageReason).toBe('ai_unresolved');
    expect(create().stage).toBe('backlog');
  });

  it('uses a separate account, deduplicates in-flight and cached requests, and never creates from a model response', async () => {
    const { source, f, draft } = await reviewed({ findingsAssistant: assistant });
    const existing = h.newTask({ title: f.title.toUpperCase(), touches: ['a.ts'] });
    const load = (analyze = false) => findingDraft(h.ctx, source.id, f.id, analyze);
    expect(load()).toMatchObject({ analysis: null, candidates: [{ id: existing.id, exact: true }] });
    const first = load(true).analysis!;
    expect(load(true).analysis!.runId).toBe(first.runId);
    const run = await assistantRun(first.runId);
    expect(run).toMatchObject({ taskId: null, findingId: f.id, kind: 'findings',
      agentRun: { sent: { provider: 'codex', model: 'gpt-5.5', effort: 'high' } } });
    expect(run.promptText).not.toContain('Private reviewer note');
    expect(h.openRun(source.id)).toBeUndefined();
    h.fake.setStatus(run.threadId!, 'waiting', { pendingRequestCount: 1 });
    await h.tick();
    expect(load().analysis!.status).toBe('waiting');
    expect(h.task(source.id).attention).toBeNull();
    h.fake.setStatus(run.threadId!, 'running', { pendingRequestCount: 0 });
    const result = { classification: 'duplicate', candidateTaskId: existing.id, rationale: 'Matching trigger', draft: { ...draft, title: 'AI draft' } };
    h.fake.finishRun(run.threadId!, fence(result));
    await h.tick();
    expect(load(true).analysis).toMatchObject({ status: 'done', runId: run.id, result });
    expect(h.db.select().from(tasks).all()).toHaveLength(2);
    expect(detail(source.id).findingsList).toEqual([f]);
    expect(() => deferFinding(h.ctx, source.id, f.id, { action: 'create', draft })).toThrow(/separately/);
    const child = deferFinding(h.ctx, source.id, f.id, { action: 'create', draft, createSeparately: true });
    expect(child.title).toBe(f.title);
  });

  it('rejects made-up candidates, malformed replies and stale results while retaining the manual draft', async () => {
    const { source, f, draft } = await reviewed({ findingsAssistant: assistant });
    const load = (analyze = false) => findingDraft(h.ctx, source.id, f.id, analyze);
    for (const reply of ['no block', fence({ classification: 'duplicate', candidateTaskId: 'invented', rationale: 'wrong ID' })]) {
      const run = await assistantRun(load(true).analysis!.runId);
      h.fake.finishRun(run.threadId!, reply);
      await h.tick();
      expect(load()).toMatchObject({ analysis: { status: 'failed', result: null }, draft });
    }
    const run = await assistantRun(load(true).analysis!.runId);
    await patchBoard(h.ctx, h.board.id, { findingsAssistant: { ...assistant, effort: 'medium' } });
    h.fake.finishRun(run.threadId!, fence({ classification: 'uncertain', rationale: 'Old configuration' }));
    await h.tick();
    expect(load().analysis).toBeNull();
    expect(h.db.select().from(runs).all().find((r) => r.id === run.id)).toMatchObject({ status: 'failed', resultJson: null });
    await expect(patchBoard(h.ctx, h.board.id, { findingsAssistant: { ...assistant, provider: 'missing-account' } })).rejects.toThrow(/unavailable/);
    const late = await assistantRun(load(true).analysis!.runId);
    await action(source.id, 'dismiss-finding', { findingId: f.id });
    h.fake.finishRun(late.threadId!, fence({ classification: 'new_issue', rationale: 'Late' }));
    await h.tick();
    expect(h.db.select().from(runs).all().find((r) => r.id === late.id)!.status).toBe('failed');
    expect(detail(source.id).findingsList[0]?.status).toBe('dismissed');
  });

  it('limits classification to enabled features and records an explicit regression without reopening the original', async () => {
    const { source, f, draft } = await reviewed({ findingsAssistant: { ...assistant, generateDraft: false, detectDuplicates: false } });
    const prior = h.newTask({ title: f.title, description: 'Same symptom', skipAiReview: true, touches: ['a.ts'] });
    await action(prior.id, 'start');
    await h.finish(prior.id, implDone('Protected the state with a version check.'));
    await action(prior.id, 'mark-done');
    const open = h.newTask({ title: 'Other open issue', touches: ['a.ts'] });
    const first = findingDraft(h.ctx, source.id, f.id, true);
    const run = await assistantRun(first.analysis!.runId);
    expect(run.promptText).toContain(prior.id);
    expect(run.promptText).not.toContain(open.id);
    h.fake.finishRun(run.threadId!, fence({ classification: 'possible_regression', candidateTaskId: prior.id, rationale: 'Check for recurrence.', draft }));
    await h.tick();
    const proposal = findingDraft(h.ctx, source.id, f.id).analysis!.result!;
    expect(proposal.classification).toBe('possible_regression');
    expect(proposal.draft).toBeUndefined();
    expect(() => deferFinding(h.ctx, source.id, f.id, { action: 'link', taskId: prior.id })).toThrow(/open task/);
    const child = deferFinding(h.ctx, source.id, f.id, { action: 'create', draft, regressionOf: prior.id });
    expect(h.task(prior.id).stage).toBe('done');
    expect(detail(child.id).links.map((l) => l.kind).sort()).toEqual(['deferred_finding', 'regression']);
    expect(h.view(child.id).deps).toEqual([]);
    await action(child.id, 'start');
    expect(h.openRun(child.id)!.promptText).toContain('Protected the state');
  });

  it('finds an issue fixed in a previous review under a different card title without a transfer', async () => {
    const { source, f } = await reviewed({ findingsAssistant: assistant });
    const prior = h.newTask({ title: 'Build editor toolbar' });
    await action(prior.id, 'start');
    await h.finish(prior.id, implDone());
    await h.finish(prior.id, review({ ...issue, line: 3 }));
    await action(prior.id, 'request-changes', { text: 'Fix the issue.' });
    await h.finish(prior.id, implDone('Added a version check to persistence.'));
    await h.finish(prior.id, reviewPass());
    await action(prior.id, 'mark-done');
    expect(detail(prior.id).links).toEqual([]);
    const proposal = findingDraft(h.ctx, source.id, f.id, true);
    expect(proposal.candidates).toMatchObject([{ id: prior.id, stage: 'done', reason: 'Same review finding', exact: true }]);
    const run = await assistantRun(proposal.analysis!.runId);
    expect(run.promptText).toContain('addressed Lost writes');
    expect(run.promptText).toContain('Added a version check');
  });

  it('counts a transferred issue only on its target and excludes dismissed evidence', async () => {
    const { source, f, draft } = await reviewed();
    const receiving = h.newTask({ title: 'General follow-up' });
    deferFinding(h.ctx, source.id, f.id, { action: 'link', taskId: receiving.id });
    const another = h.newTask({ title: 'Update editor toolbar' });
    await action(another.id, 'start');
    await h.finish(another.id, implDone());
    await h.finish(another.id, review(issue));
    const dismissed = detail(another.id).findingsList[0]!;
    await action(another.id, 'dismiss-finding', { findingId: dismissed.id });
    const latest = h.newTask({ title: 'New screen' });
    await action(latest.id, 'start');
    await h.finish(latest.id, implDone());
    await h.finish(latest.id, review(issue));
    const next = detail(latest.id).findingsList[0]!;
    expect(findingDraft(h.ctx, latest.id, next.id).candidates)
      .toMatchObject([{ id: receiving.id, reason: 'Same original finding', exact: true }]);
    expect(() => deferFinding(h.ctx, latest.id, next.id, { action: 'create', draft })).toThrow(/matching task/);
  });

  it('does not let a long completed history hide an open match with the same evidence', async () => {
    const { source, f, draft, create } = await reviewed();
    const existing = h.newTask({ title: f.title });
    for (let i = 0; i < 15; i++) {
      createTask(h.ctx, h.board.id, { ...draft, dependsOn: [], providerOverride: null, modelOverride: null, skipAiReview: false, milestoneId: null }, { stage: 'done' });
    }
    const matches = findingDraft(h.ctx, source.id, f.id).candidates;
    expect(matches).toHaveLength(12);
    expect(matches.some((c) => c.id === existing.id)).toBe(true);
    expect(create).toThrow(/matching task/);
  });
});
