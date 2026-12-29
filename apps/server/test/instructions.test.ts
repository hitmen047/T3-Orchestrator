import fs from 'node:fs';
import path from 'node:path';
import { MAX_INSTRUCTIONS_LENGTH, type TaskView } from '@t3-orchestra/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reviewFindings, runs } from '../src/db/schema.ts';
import { taskDetailView } from '../src/db/views.ts';
import { runAction } from '../src/engine/actions.ts';
import { Reconciler } from '../src/engine/reconciler.ts';
import { patchTask } from '../src/engine/tasks.ts';
import * as git from '../src/git/git.ts';
import { createApp } from '../src/http/app.ts';
import { fence, implDone, reviewChanges, reviewPass, setup, type Harness } from './harness.ts';

const shared = 'Keep existing user data.';
const privateNote = 'We changed the format in T3. Check the v2 migration only.';
const advanced = { executorProvider: 'codex', executorModel: 'gpt-5.5', reviewerProvider: 'codex', reviewerModel: 'gpt-5.5' };
const auto = { mergeStrategy: 'manual' as const, autoApproveBelow: 5 };

let h: Harness;
afterEach(() => {
  vi.restoreAllMocks();
  h?.cleanup();
});

async function start(board: Parameters<typeof setup>[0] = {}) {
  h = await setup(board);
  const t = h.newTask({ title: 'Change storage format', description: 'Initial request' });
  await runAction(h.ctx, t.id, 'start', {});
  return h.task(t.id);
}

function steers() {
  return h.fake.calls.filter((c) => c.op === 'steer').map((c) => c.args as {
    threadId: string; runId: string; text: string; messageId: string;
  });
}

function confirm(update: string, role: 'task' | 'review') {
  return fence({
    appliedUpdate: update, summary: 'Applied the update',
    ...(role === 'task' ? { status: 'done' } : { verdict: 'pass', findings: [], humanReview: { score: 1, reason: 'Checked' } }),
  });
}

describe('editable instructions', () => {
  it('round-trips task and reviewer instructions, rejects stale writes, and preserves the planning locks', async () => {
    h = await setup();
    const app = createApp({ engine: h.engine, port: 48472 });
    const request = async (method: string, url: string, input: unknown, status = 200) => {
      const res = await app.request('/api/' + url, {
        method, headers: { host: '127.0.0.1:48472', 'x-t3orchestra': '1', 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      expect(res.status).toBe(status);
      return await res.json() as TaskView;
    };
    const created = await request('POST', `boards/${h.board.id}/tasks`, {
      title: 'Original title', taskInstructions: '  ' + shared, reviewInstructions: privateNote,
    }, 201);
    expect(created).toMatchObject({ instructionsVersion: 0, taskInstructions: shared, reviewInstructions: privateNote });
    const edit = (patch: object, status?: number) => request('PATCH', 'tasks/' + created.id, patch, status);
    await edit({ reviewInstructions: 'a'.repeat(MAX_INSTRUCTIONS_LENGTH + 1) }, 400);
    await edit({ taskInstructions: 123 }, 400);
    await edit({ title: 'Corrected', acceptanceCriteria: ['Accept v2'] });
    const task = await runAction(h.ctx, created.id, 'start', {});
    const first = h.openRun(task.id)!;
    expect(first.promptText).toContain(shared);
    expect(first.promptText).toContain('Accept v2');
    expect(first.promptText).not.toContain(privateNote);
    const saved = await edit({ expectedInstructionsVersion: 1, description: 'Revised', title: 'New title', acceptanceCriteria: [] });
    expect(saved).toMatchObject({
      title: 'New title', description: 'Revised', acceptanceCriteria: [], instructionsVersion: 2, branch: task.branch,
      activeRun: { id: first.id, instructionUpdate: { target: 'task', state: 'pending' } },
    });
    await edit({ expectedInstructionsVersion: 1, description: 'Stale' }, 409);
    await edit({ description: 'Rejected', touches: ['other'] }, 409);
    await edit({ complexity: 'trivial' }, 409);
    await edit({ description: 'Revised', acceptanceCriteria: [] });
    expect(h.task(task.id)).toMatchObject({ instructionsVersion: 2, description: 'Revised' });
    expect(h.openRun(task.id)!.instructionUpdates).toHaveLength(1);
    expect(h.openRun(task.id)!.promptText).toEqual(first.promptText);
  });

  it('persists reviewer guidance across fixes and re-reviews, including with user templates, and lets the user clear it', async () => {
    const t = await start();
    fs.mkdirSync(h.ctx.config.promptsOverrideDir, { recursive: true });
    fs.writeFileSync(path.join(h.ctx.config.promptsOverrideDir, 'review.md'), 'Custom check for {{title}}\nOutput here.');
    patchTask(h.ctx, t.id, { reviewInstructions: privateNote });
    await h.finish(t.id, implDone());
    expect(steers()).toEqual([]);
    expect(h.openRun(t.id)!.promptText).toContain(privateNote);
    expect(h.openRun(t.id)!.promptText).toMatch(/Custom check for Change storage format\nOutput here\.\n$/);
    await h.finish(t.id, reviewChanges());
    expect(h.openRun(t.id)?.kind).toBe('fix');
    expect(h.openRun(t.id)!.promptText).not.toContain(privateNote);
    expect(h.openRun(t.id)!.promptText).not.toContain('Initial request');
    await h.finish(t.id, implDone());
    expect(h.openRun(t.id)!.promptText).toContain(privateNote);
    await h.finish(t.id, reviewPass(6));
    patchTask(h.ctx, t.id, { reviewInstructions: '' });
    expect(h.task(t.id)).toMatchObject({ stageReason: 'instructions_changed', reviewScore: null, reviewScoreReason: null });
    await runAction(h.ctx, t.id, 'rerun-review', {});
    expect(h.openRun(t.id)!.promptText).not.toContain(privateNote);
    await h.finish(t.id, reviewPass());
    await runAction(h.ctx, t.id, 'mark-done', {});
    expect(() => patchTask(h.ctx, t.id, { reviewInstructions: privateNote })).toThrow(/Completed/);
    await runAction(h.ctx, t.id, 'discard', {});
    expect(() => patchTask(h.ctx, t.id, { description: 'No' })).toThrow(/discarded/);
  });

  it('uses the latest brief on a failed task, a human change request and a fresh retry', async () => {
    const t = await start({ board: { aiReview: false } });
    await h.finish(t.id, 'Stopped', 'interrupted');
    patchTask(h.ctx, t.id, { description: 'New scope', taskInstructions: shared, reviewInstructions: privateNote });
    await runAction(h.ctx, t.id, 'resume', {});
    expect(h.openRun(t.id)!.promptText).toContain('New scope');
    expect(h.openRun(t.id)!.promptText).not.toContain(privateNote);
    await h.finish(t.id, implDone());
    patchTask(h.ctx, t.id, { acceptanceCriteria: ['Run migration twice'] });
    await runAction(h.ctx, t.id, 'request-changes', { text: 'Update the tests' });
    expect(h.openRun(t.id)!.promptText).toContain('Run migration twice');
    expect(h.openRun(t.id)!.promptText).toContain('Update the tests');
    await h.finish(t.id, 'Stopped', 'failed');
    await runAction(h.ctx, t.id, 'retry-fresh', {});
    expect(h.openRun(t.id)!.promptText).toContain(shared);
    expect(h.openRun(t.id)!.promptText).not.toContain(privateNote);
    expect(h.openRun(t.id)!.threadId).not.toBe(t.threadId);
  });

  it('replaces a blocked brief without losing or duplicating the unsent feedback on Resume', async () => {
    const t = await start({ board: { aiReview: false } });
    await h.finish(t.id, implDone());
    patchTask(h.ctx, t.id, { taskInstructions: 'Obsolete scope' });
    h.fake.setStatus(t.threadId!, 'waiting', { pendingRequestCount: 1 });
    await runAction(h.ctx, t.id, 'request-changes', { text: 'Handle duplicates' });
    expect(h.task(t.id).stage).toBe('failed');
    expect(h.fake.calls.filter((c) => c.op === 'send')).toHaveLength(0);
    patchTask(h.ctx, t.id, { taskInstructions: shared, reviewInstructions: privateNote });
    h.fake.setStatus(t.threadId!, 'completed', { pendingRequestCount: 0 });
    await runAction(h.ctx, t.id, 'resume', {});
    const prompt = h.openRun(t.id)!.promptText;
    expect(prompt).not.toContain('Obsolete scope');
    expect(prompt).not.toContain(privateNote);
    expect(prompt.split(shared)).toHaveLength(2);
    expect(prompt.split('Handle duplicates')).toHaveLength(2);
  });

  it.each(['update-branch', 'open-pr'] as const)('keeps instructions out of a running %s operation', async (action) => {
    const t = await start({ board: { aiReview: false } });
    await h.finish(t.id, implDone());
    await runAction(h.ctx, t.id, action, {});
    expect(() => patchTask(h.ctx, t.id, { taskInstructions: shared, reviewInstructions: privateNote })).toThrow(/operation to finish/);
    expect(h.task(t.id)).toMatchObject({ taskInstructions: '', reviewInstructions: '', instructionsVersion: 0 });
    patchTask(h.ctx, t.id, { reviewInstructions: privateNote });
    await h.tick();
    expect(h.task(t.id).reviewInstructions).toBe(privateNote);
    expect(h.openRun(t.id)?.instructionUpdates).toBeNull();
    expect(steers()).toHaveLength(0);
  });
});

describe('in-flight corrections', () => {
  it('steers each agent on its own turn, accepts acknowledged results and shares only the task brief', async () => {
    const t = await start({ board: { ...auto, agentSettings: advanced } });
    h.fake.setStatus(t.threadId!, 'running');
    await h.tick(); // same T3 status when the user edits
    patchTask(h.ctx, t.id, { taskInstructions: shared, acceptanceCriteria: ['Keep v1 readable'], reviewInstructions: privateNote });
    await h.tick();
    await h.tick();
    expect(steers()).toHaveLength(1);
    const first = steers()[0]!;
    expect(first.threadId).toBe(t.threadId);
    expect(first.runId).toBe(t.lastT3RunId);
    expect(first.text).toContain('Keep v1 readable');
    expect(first.text).toContain(shared);
    expect(first.text).not.toContain(privateNote);
    expect(h.view(t.id).activeRun?.instructionUpdate).toEqual({ target: 'task', state: 'sent' });
    await h.finish(t.id, confirm(first.messageId, 'task'));
    const review = h.openRun(t.id)!;
    expect(review.kind).toBe('review');
    expect(review.promptText).toContain(shared);
    expect(review.promptText).toContain(privateNote);
    expect(review.promptText).toContain('Keep v1 readable');
    patchTask(h.ctx, t.id, { reviewInstructions: 'Verify all migrations instead' });
    h.fake.setStatus(review.threadId!, 'running');
    await h.tick();
    const second = steers()[1]!;
    expect(second.threadId).toBe(review.threadId);
    expect(second.text).toContain('Verify all migrations instead');
    expect(second.text).not.toContain(privateNote);
    await h.finish(t.id, confirm(second.messageId, 'review'));
    expect(h.task(t.id)).toMatchObject({ stage: 'done', stageReason: 'auto_approved' });
    expect(h.runsOf(t.id).map((r) => r.kind)).toEqual(['implement', 'review']);
    const detail = taskDetailView(h.db, t.id, { staleAfterMinutes: 15 })!;
    expect(detail.events.filter((e) => e.type === 'instructions_confirmed')).toHaveLength(2);
    expect(detail.runs[1]!.instructionUpdates?.at(-1)?.text).toContain('Verify all migrations instead');
  });

  it('saves edits during thread startup, coalesces them, waits through a pending question and survives restart', async () => {
    h = await setup();
    const { id } = h.newTask({ title: 'Run migration' });
    const startThread = h.fake.startThread.bind(h.fake);
    vi.spyOn(h.fake, 'startThread').mockImplementationOnce(async (args) => {
      patchTask(h.ctx, id, { taskInstructions: 'Old correction' });
      return startThread(args);
    });
    const task = await runAction(h.ctx, id, 'start', {});
    patchTask(h.ctx, id, { taskInstructions: shared });
    h.fake.setStatus(task.threadId!, 'waiting', { pendingRequestCount: 1 });
    await h.tick();
    expect(steers()).toHaveLength(0);
    expect(h.view(id).column).toBe('needs_input');
    h.fake.setStatus(task.threadId!, 'running', { pendingRequestCount: 0 });
    await new Reconciler(h.ctx).tick();
    await new Reconciler(h.ctx).tick();
    expect(steers()).toHaveLength(1);
    expect(steers()[0]!.text).toContain(shared);
    expect(steers()[0]!.text).not.toContain('Old correction');
    expect(h.task(id).attention).toBeNull();
    await h.finish(id, confirm(steers()[0]!.messageId, 'task'));
    expect(h.task(id).stage).toBe('ai_review');
  });

  it('runs a single follow-up in the same checkout before review if the executor missed the latest correction', async () => {
    const t = await start();
    h.fake.setStatus(t.threadId!, 'running');
    patchTask(h.ctx, t.id, { taskInstructions: 'Obsolete' });
    await h.tick();
    const first = steers()[0]!;
    patchTask(h.ctx, t.id, { taskInstructions: shared });
    await h.tick();
    await h.finish(t.id, confirm(first.messageId, 'task'));
    expect(h.task(t.id)).toMatchObject({ stage: 'implementing', worktreePath: t.worktreePath, fixRound: 0, reviewRound: 0 });
    const correction = h.openRun(t.id)!;
    expect(correction).toMatchObject({ kind: 'changes', threadId: t.threadId, baselineRunId: t.lastT3RunId });
    expect(correction.promptText).toContain(shared);
    expect(correction.promptText).not.toContain('Obsolete');
    await h.finish(t.id, implDone('Corrected'));
    expect(h.task(t.id)).toMatchObject({ stage: 'ai_review', lastSummary: 'Corrected' });
    expect(h.fake.calls.filter((c) => c.op === 'send')).toHaveLength(1);
  });

  it('requires a valid implementation result in addition to the update ID', async () => {
    const t = await start();
    h.fake.setStatus(t.threadId!, 'running');
    patchTask(h.ctx, t.id, { description: 'Revise the work' });
    await h.tick();
    await h.finish(t.id, fence({ appliedUpdate: steers()[0]!.messageId }));
    expect(h.openRun(t.id)?.kind).toBe('changes');
    expect(h.openRun(t.id)?.promptText).toContain('Revise the work');
  });

  it.each([reviewPass(1), reviewChanges(), 'invalid'])('ignores an obsolete verdict and retries with new criteria (%#)', async (result) => {
    const t = await start({ board: auto });
    await h.finish(t.id, implDone());
    const original = h.openRun(t.id)!;
    patchTask(h.ctx, t.id, { reviewInstructions: privateNote });
    await h.finish(t.id, result);
    expect(h.task(t.id)).toMatchObject({ stage: 'ai_review', reviewScore: null, reviewRound: 2, fixRound: 0 });
    expect(h.db.select().from(reviewFindings).all()).toHaveLength(0);
    expect(h.openRun(t.id)!.threadId).not.toBe(original.threadId);
    expect(h.openRun(t.id)!.promptText).toContain(privateNote);
    expect(h.fake.calls.filter((c) => c.op === 'send')).toHaveLength(0);
    await h.finish(t.id, reviewPass(1));
    expect(h.task(t.id).stage).toBe('done');
  });

  it('returns task changes during a review to the executor and keeps later reviewer notes private', async () => {
    const t = await start({ board: auto });
    await h.finish(t.id, implDone());
    patchTask(h.ctx, t.id, { taskInstructions: shared });
    patchTask(h.ctx, t.id, { reviewInstructions: privateNote });
    expect(h.view(t.id).activeRun?.instructionUpdate).toEqual({ target: 'task', state: 'deferred' });
    await h.finish(t.id, reviewPass(1));
    expect(steers()).toHaveLength(0);
    expect(h.openRun(t.id)).toMatchObject({ kind: 'changes', threadId: t.threadId });
    expect(h.openRun(t.id)!.promptText).toContain(shared);
    expect(h.openRun(t.id)!.promptText).not.toContain(privateNote);
    await h.finish(t.id, implDone());
    expect(h.openRun(t.id)!.promptText).toContain(privateNote);
    expect(h.task(t.id)).toMatchObject({ stage: 'ai_review', reviewRound: 2, fixRound: 0 });
  });

  it('accepts the exact late steer as a new T3 turn without scheduling a duplicate', async () => {
    const t = await start({ board: auto });
    await h.finish(t.id, implDone());
    const review = h.openRun(t.id)!;
    const steer = vi.spyOn(h.fake, 'steer').mockImplementationOnce(async (id, _, __, text) => {
      h.fake.finishRun(id, reviewChanges());
      h.fake.externalRun(id, text);
    });
    h.fake.setStatus(review.threadId!, 'running');
    patchTask(h.ctx, t.id, { reviewInstructions: privateNote });
    await h.tick();
    expect(steer).toHaveBeenCalledOnce();
    await h.finish(t.id, confirm(steer.mock.calls[0]![2], 'review'));
    expect(h.task(t.id)).toMatchObject({ stage: 'done', reviewRound: 1, fixRound: 0 });
    expect(h.db.select().from(reviewFindings).all()).toHaveLength(0);
    expect(h.runsOf(t.id)).toHaveLength(2);
  });

  it('refuses another user turn even when it echoes the confirmation of a real steer', async () => {
    const t = await start({ board: auto });
    await h.finish(t.id, implDone());
    const review = h.openRun(t.id)!;
    h.fake.setStatus(review.threadId!, 'running');
    patchTask(h.ctx, t.id, { reviewInstructions: privateNote });
    await h.tick();
    const first = steers()[0]!;
    h.fake.finishRun(first.threadId, reviewPass(1));
    h.fake.externalRun(first.threadId);
    await h.finish(t.id, confirm(first.messageId, 'review'));
    expect(h.task(t.id)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed', reviewScore: null });
  });

  it('waits if another turn starts while reading a finished transcript', async () => {
    const t = await start();
    patchTask(h.ctx, t.id, { taskInstructions: shared });
    h.fake.setStatus(t.threadId!, 'running');
    await h.tick();
    const update = steers()[0]!;
    h.fake.finishRun(t.threadId!, implDone());
    const show = h.fake.show.bind(h.fake);
    let resumed = false;
    vi.spyOn(h.fake, 'show').mockImplementation(async (id, opts) => {
      if (!resumed && id === t.threadId && opts?.messages === 20) {
        resumed = true;
        h.fake.agentContinues(id);
      }
      return show(id, opts);
    });
    await h.tick();
    expect(resumed).toBe(true);
    expect(h.openRun(t.id)?.kind).toBe('implement');
    await h.finish(t.id, confirm(update.messageId, 'task'));
    expect(h.openRun(t.id)?.kind).toBe('review');
    expect(h.fake.calls.filter((c) => c.op === 'send')).toHaveLength(0);
  });

  it('keeps a failed dispatch durable and retries once in the existing task thread', async () => {
    const t = await start();
    const steer = vi.spyOn(h.fake, 'steer').mockRejectedValueOnce(new Error('WebSocket unavailable'));
    patchTask(h.ctx, t.id, { taskInstructions: shared });
    h.fake.setStatus(t.threadId!, 'running');
    await h.tick();
    expect(h.view(t.id).activeRun?.instructionUpdate?.state).toBe('deferred');
    await new Reconciler(h.ctx).tick();
    expect(steer).toHaveBeenCalledOnce();
    await h.finish(t.id, implDone());
    expect(h.openRun(t.id)).toMatchObject({ kind: 'changes', threadId: t.threadId });
    expect(h.openRun(t.id)?.promptText).toContain(shared);
    expect(h.fake.calls.filter((c) => c.op === 'send')).toHaveLength(1);
  });

  it('delivers pending instructions when T3 wakes up after background work', async () => {
    const t = await start();
    h.fake.finishRun(t.threadId!, 'Waiting for the build.');
    h.fake.setBackground(t.threadId!, [{ description: 'Build' }]);
    await h.tick();
    patchTask(h.ctx, t.id, { taskInstructions: shared });
    await h.tick();
    expect(steers()).toHaveLength(0);
    h.fake.setBackground(t.threadId!);
    const wake = h.fake.agentContinues(t.threadId!);
    await h.tick();
    expect(steers()[0]?.runId).toBe(wake);
    await h.finish(t.id, confirm(steers()[0]!.messageId, 'task'));
    expect(h.openRun(t.id)?.kind).toBe('review');
  });

  it.each([true, false])('never steers a separate user turn that took over in T3 (legacy run %s)', async (legacy) => {
    const t = await start();
    if (legacy) h.db.update(runs).set({ agentRun: null }).run();
    h.fake.finishRun(t.threadId!, implDone());
    h.fake.externalRun(t.threadId!);
    patchTask(h.ctx, t.id, { taskInstructions: shared });
    await h.tick();
    expect(steers()).toHaveLength(0);
    await h.finish(t.id, implDone());
    expect(h.task(t.id).stage).toBe('failed');
    expect(h.task(t.id).taskInstructions).toBe(shared);
  });

  it.each([reviewPass(1), reviewChanges()])('catches a last-moment edit during executor verification (%#)', async (verdict) => {
    const t = await start({ board: { ...auto, agentSettings: advanced } });
    await h.finish(t.id, implDone());
    const show = h.fake.show.bind(h.fake);
    let edited = false;
    vi.spyOn(h.fake, 'show').mockImplementation(async (id, opts) => {
      const result = await show(id, opts);
      if (!edited && id === t.threadId && opts?.messages === 1) {
        edited = true;
        patchTask(h.ctx, t.id, { reviewInstructions: privateNote });
      }
      return result;
    });
    await h.finish(t.id, verdict);
    expect(edited).toBe(true);
    expect(h.openRun(t.id)).toMatchObject({ kind: 'review', round: 2 });
    expect(h.openRun(t.id)?.promptText).toContain(privateNote);
    expect(h.task(t.id)).toMatchObject({ fixRound: 0, reviewScore: null });
    expect(h.db.select().from(reviewFindings).all()).toHaveLength(0);
  });

  it('does not apply a corrected verdict to code changed independently in T3', async () => {
    const t = await start({ board: auto });
    await h.finish(t.id, implDone());
    patchTask(h.ctx, t.id, { reviewInstructions: privateNote });
    h.fake.setStatus(h.openRun(t.id)!.threadId!, 'running');
    await h.tick();
    h.fake.externalRun(t.threadId!);
    h.fake.finishRun(t.threadId!, implDone());
    await h.finish(t.id, confirm(steers()[0]!.messageId, 'review'));
    expect(h.task(t.id)).toMatchObject({ stage: 'human_review', stageReason: 'review_failed', reviewScore: null });
    await h.tick();
    await runAction(h.ctx, t.id, 'rerun-review', {});
    expect(h.openRun(t.id)?.promptText).toContain(privateNote);
  });

  it('can re-review a completed change made through T3 before the next board poll', async () => {
    const t = await start();
    await h.finish(t.id, fence({ status: 'done', summary: 'Old work', testsRun: ['Tests of the old code'] }));
    await h.finish(t.id, reviewPass(7));
    const external = h.fake.externalRun(t.threadId!, 'Switch to v2. Do not forward this message.');
    h.fake.finishRun(t.threadId!, implDone('Updated independently'));
    patchTask(h.ctx, t.id, { reviewInstructions: privateNote });
    await runAction(h.ctx, t.id, 'rerun-review', {});
    const review = h.openRun(t.id);
    expect(review?.agentRun?.reviewTarget).toEqual({ threadId: t.threadId, runId: external });
    expect(review?.promptText).toContain(privateNote);
    expect(review?.promptText).not.toContain('Tests of the old code');
    expect(review?.promptText).not.toContain('Do not forward this message.');
    await h.finish(t.id, reviewPass(5));
    expect(h.task(t.id)).toMatchObject({ stage: 'human_review', stageReason: 'ai_passed', reviewScore: 5 });
    await runAction(h.ctx, t.id, 'rerun-review', {});
    expect(h.openRun(t.id)?.promptText).not.toContain('Tests of the old code');
  });

  it('does not start another reviewer after review is disabled', async () => {
    const t = await start({ board: auto });
    await h.finish(t.id, implDone());
    patchTask(h.ctx, t.id, { reviewInstructions: privateNote, skipAiReview: true });
    await h.finish(t.id, reviewPass(1));
    expect(h.task(t.id)).toMatchObject({ stage: 'human_review', stageReason: 'ai_review_skipped', reviewScore: null });
    expect(h.runsOf(t.id)).toHaveLength(2);
  });
});

describe('approval races', () => {
  it('cancels automatic local merge if the instructions change during git checks', async () => {
    const t = await start({ board: { ...auto, mergeStrategy: 'local' } });
    await h.finish(t.id, implDone());
    vi.spyOn(git, 'uncommitted').mockResolvedValue([]);
    vi.spyOn(git, 'aheadBy').mockImplementationOnce(async () => {
      patchTask(h.ctx, t.id, { reviewInstructions: privateNote });
      return 1;
    });
    const merge = vi.spyOn(git, 'mergeNoFf').mockResolvedValue({ ok: true, sha: 'unused' });
    await h.finish(t.id, reviewPass(1));
    expect(merge).not.toHaveBeenCalled();
    expect(h.task(t.id)).toMatchObject({ stage: 'human_review', stageReason: 'instructions_changed', reviewScore: null });
    expect(h.notifications().find((n) => n.type === 'human_review')?.title).toContain('instructions changed');
    vi.spyOn(git, 'aheadBy').mockResolvedValue(1);
    merge.mockImplementationOnce(async () => {
      expect(() => patchTask(h.ctx, t.id, { taskInstructions: shared })).toThrow(/merge is already/);
      return { ok: true, sha: 'test' };
    });
    await runAction(h.ctx, t.id, 'approve', {});
    expect(h.ctx.merging.has(t.id)).toBe(false);
    expect(h.task(t.id)).toMatchObject({ stage: 'done', taskInstructions: '' });
  });

  it('does not send a PR request with an obsolete title or criteria', async () => {
    const t = await start({ board: { aiReview: false } });
    await h.finish(t.id, implDone());
    const show = h.fake.show.bind(h.fake);
    vi.spyOn(h.fake, 'show').mockImplementationOnce(async (id, opts) => {
      patchTask(h.ctx, t.id, { title: 'Correct title', taskInstructions: shared });
      return show(id, opts);
    });
    await expect(runAction(h.ctx, t.id, 'open-pr', {})).rejects.toThrow(/Instructions changed/);
    expect(h.fake.calls.filter((c) => c.op === 'send')).toHaveLength(0);
    expect(h.task(t.id)).toMatchObject({ stage: 'human_review', title: 'Correct title' });
  });
});
