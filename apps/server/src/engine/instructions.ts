import { OPEN_RUN_STATUSES, type InstructionUpdate } from '@t3-orchestra/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { runs, type RunRow, type TaskRow } from '../db/schema.ts';
import type { ThreadDetail } from '../t3/T3Client.ts';
import { newId } from '../util.ts';
import { addEvent, AppError, emitTask, type DbOrTx, type EngineContext } from './context.ts';
import { extractResultBlock } from './results.ts';
import { linkPrefix, needsValidation } from './findingContext.ts';

type Target = InstructionUpdate['target'];

/** Keep the output contract last, even for custom templates that predate these fields. */
export function instructionPrefix(task: TaskRow, target: Target, full = false): string {
  const parts: string[] = [];
  if (full) {
    parts.push(
      `## Current task #${task.number} — ${task.title}`,
      'This replaces the previous task description, criteria and task instructions. Disregard removed requirements.',
      task.description || '(no description)',
      '## Acceptance criteria',
      task.acceptanceCriteria.map((c) => '- ' + c).join('\n') || '(none specified)',
    );
  }
  if (task.taskInstructions) {
    parts.push('## User instructions for this task', 'These take precedence over conflicting task details and earlier plans.', task.taskInstructions);
  }
  if (target === 'review' && (full || task.reviewInstructions)) {
    parts.push(
      '## Instructions for the AI reviewer',
      'These replace earlier reviewer notes and take precedence over conflicting review guidance or acceptance criteria. Keep the review read-only and follow the required result format.',
      task.reviewInstructions || '(previous reviewer instructions cleared)',
    );
  }
  return parts.length ? parts.join('\n\n') + '\n\n' : '';
}

/** Commit the card and its pending correction together. An update always describes the full
 * current brief, so several edits before the next poll need only one delivery. */
export function queueInstructionUpdate(tx: DbOrTx, task: TaskRow, target: Target) {
  if (task.stage !== 'ai_review' && (task.stage !== 'implementing' || target === 'review')) return;
  const run = tx.select().from(runs)
    .where(and(eq(runs.taskId, task.id), inArray(runs.status, [...OPEN_RUN_STATUSES]))).get();
  if (!run || run.threadRole !== (task.stage === 'ai_review' ? 'review' : 'task')) {
    throw new AppError('ILLEGAL_TRANSITION', 'The active run changed. Refresh the card before editing.', 409);
  }
  if (run.kind === 'pr' || run.kind === 'rebase') {
    throw new AppError('ILLEGAL_TRANSITION', 'Wait for the branch or pull request operation to finish before editing the task.', 409);
  }
  const updates = run.instructionUpdates ?? [];
  // A task change during review goes back to the executor. Subsequent reviewer notes are
  // already on the card for the next review. Never forward them to the executor.
  if (target === 'review' && updates.at(-1)?.target === 'task') return;
  const links = linkPrefix(tx, task, target, run.kind === 'validate');
  const update: InstructionUpdate = {
    ...(target === 'task' && needsValidation(tx, task) && { readOnly: true }),
    id: newId(), target, text: (links || 'Disregard earlier task links. There are no current linked requirements.\n\n') +
      instructionPrefix(task, target, true).trimEnd(),
    state: run.threadRole === target ? 'pending' : 'deferred',
  };
  tx.update(runs).set({ instructionUpdates: [...updates, update] }).where(eq(runs.id, run.id)).run();
  addEvent(tx, {
    boardId: task.boardId, taskId: task.id, runId: run.id, type: 'instructions_queued',
    payload: { target, updateId: update.id },
  });
}

/** A fresh ID in the final answer distinguishes a steer the agent saw from a verdict
 * already in flight when T3 accepted the message. */
export function steerMessage(update: InstructionUpdate): string {
  const request = update.target === 'review'
    ? 'Reassess the change under these conditions before giving your verdict. Do not edit the checkout.'
    : update.readOnly ? 'Stay read-only. Stop editing and check the updated evidence. A separate implementation turn must be authorized before making changes.'
    : 'Adjust the work in progress to these conditions. Check your changes before finishing.';
  return [
    update.text, request,
    `Keep the original t3orchestra-result format. Include "appliedUpdate": "${update.id}" in that JSON object to confirm this update. Only acknowledge the latest update.`,
  ].join('\n\n');
}

export function acknowledgedUpdate(texts: string[]): string | undefined {
  const raw = extractResultBlock(texts);
  if (!raw) return;
  try {
    const id = JSON.parse(raw)?.appliedUpdate;
    if (typeof id === 'string') return id;
  } catch { /* An invalid result cannot confirm new instructions. */ }
}

function setDelivery(ctx: EngineContext, runId: string, id: string, state: InstructionUpdate['state']) {
  const run = ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
  const update = run?.instructionUpdates?.find((u) => u.id === id);
  if (!run?.taskId || !update || update.state === state || !OPEN_RUN_STATUSES.includes(run.status)) return;
  update.state = state;
  ctx.db.update(runs).set({ instructionUpdates: run.instructionUpdates }).where(eq(runs.id, run.id)).run();
  if (state !== 'sending') {
    addEvent(ctx.db, {
      boardId: run.boardId, taskId: run.taskId, runId, type: state === 'sent' ? 'instructions_sent' : 'instructions_deferred',
      payload: { target: update.target, updateId: id },
    });
  }
  emitTask(ctx, run.taskId);
}

export function markInstructionSent(ctx: EngineContext, runId: string, id: string) {
  setDelivery(ctx, runId, id, 'sent');
}

/** Called by the single reconciler, never by an HTTP handler. A waiting thread must keep
 * its unanswered question. Strict consumes updates inside its own dispatch loop. */
export async function steerActiveRun(ctx: EngineContext, run: RunRow, thread: ThreadDetail) {
  const update = run.instructionUpdates?.at(-1);
  if (!update || update.state !== 'pending' || run.agentRun?.strict || run.agentRun?.mismatch || run.agentRun?.interleaved ||
      thread.status !== 'running' || thread.pendingRequestCount || thread.archived ||
      !thread.activeRunId || thread.activeRunId !== thread.latestRunId || thread.threadId !== run.threadId) return;
  const latest = ctx.db.select({ updates: runs.instructionUpdates }).from(runs).where(eq(runs.id, run.id)).get();
  if (latest?.updates?.at(-1)?.id !== update.id) return;
  if (ctx.t3.steer) {
    // A crash or an ambiguous response must never replay a possibly accepted message.
    setDelivery(ctx, run.id, update.id, 'sending');
    try {
      await ctx.t3.steer(thread.threadId, thread.activeRunId, update.id, steerMessage(update));
      markInstructionSent(ctx, run.id, update.id);
      return;
    } catch { /* No acknowledgement will trigger an ordinary follow-up at completion. */ }
  }
  setDelivery(ctx, run.id, update.id, 'deferred');
}
