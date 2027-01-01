import { CreateTaskBody, SEVERITY_RANK, type FindingDecision, type FindingStatus } from '@t3-orchestra/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { boards, reviewFindings, taskLinks, tasks, type FindingRow, type TaskRow } from '../db/schema.ts';
import { nowIso } from '../util.ts';
import { addEvent, AppError, emitTask, getTaskOrThrow, type DbOrTx, type EngineContext } from './context.ts';
import { candidateData } from './findingCandidates.ts';
import { outstandingTransfers } from './findingContext.ts';
import { queueInstructionUpdate } from './instructions.ts';
import { addLink } from './taskLinks.ts';
import { insertTask } from './tasks.ts';

function conflict(message: string): never {
  throw new AppError('ILLEGAL_TRANSITION', message, 409);
}

export function requireFinding(db: DbOrTx, taskId: string, id: string, status: FindingStatus = 'open') {
  const f = db.select().from(reviewFindings).where(and(eq(reviewFindings.taskId, taskId), eq(reviewFindings.id, id))).get();
  if (!f) throw new AppError('NOT_FOUND', 'Finding not found on this task.', 404);
  if (f.status !== status) conflict('This finding has changed. Refresh the review before continuing.');
  return f;
}

function setStatus(tx: DbOrTx, f: FindingRow, status: FindingStatus) {
  const changed = tx.update(reviewFindings).set({ status })
    .where(and(eq(reviewFindings.id, f.id), eq(reviewFindings.status, f.status))).run();
  if (!changed.changes) conflict('This finding is no longer available.');
}

/** An in-flight fix or review may already have received the old list. Keep the existing
 * delivery/acknowledgement policy, including the no-interrupt rule for waiting threads. */
function updateBrief(tx: DbOrTx, task: TaskRow, receiving: boolean) {
  const active = task.stage === 'implementing' || task.stage === 'ai_review';
  const update: Partial<TaskRow> = { updatedAt: nowIso() };
  if (!receiving && task.stage === 'human_review' && (task.stageReason === 'ai_unresolved' || task.stageReason === 'deferred_blockers')) {
    const board = tx.select({ threshold: boards.reviewStrictness }).from(boards).where(eq(boards.id, task.boardId)).get()!;
    const limit = SEVERITY_RANK[board.threshold];
    const open = tx.select({ severity: reviewFindings.severity }).from(reviewFindings)
      .where(and(eq(reviewFindings.taskId, task.id), eq(reviewFindings.status, 'open'))).all();
    if (open.some((f) => SEVERITY_RANK[f.severity] <= limit)) update.stageReason = 'ai_unresolved';
    else if (outstandingTransfers(tx, task, limit).deferredBlockers.length) update.stageReason = 'deferred_blockers';
  }
  if (receiving || active) {
    update.instructionsVersion = task.instructionsVersion + 1;
    update.reviewScore = null;
    update.reviewScoreReason = null;
    if (receiving) {
      update.findingCheck = null;
      if (task.threadId) update.taskBriefChanged = true;
      if (task.stage === 'human_review') update.stageReason = 'instructions_changed';
    }
  }
  tx.update(tasks).set(update).where(eq(tasks.id, task.id)).run();
  if (active) queueInstructionUpdate(tx, { ...task, ...update }, !receiving && task.stage === 'ai_review' ? 'review' : 'task');
}

export function deferFinding(ctx: EngineContext, taskId: string, findingId: string, decision: FindingDecision) {
  const affected = new Set([taskId]);
  const targetId = ctx.db.transaction((tx) => {
    const source = getTaskOrThrow(ctx, taskId);
    if (ctx.merging.has(taskId) || source.stage === 'discarded') conflict('The source task is being merged or was discarded.');
    const f = requireFinding(tx, taskId, findingId);
    let target: TaskRow;
    if (decision.action === 'link') {
      target = getTaskOrThrow(ctx, decision.taskId);
      if (['done', 'discarded'].includes(target.stage) || ctx.merging.has(target.id) ||
          target.prUrl || target.stageReason === 'pr_opened' || target.stageReason === 'design_options') {
        conflict('Choose an open task that can receive new work.');
      }
    } else {
      if (!decision.createSeparately) {
        const same = candidateData(tx, source, f).find((c) => c.exact && c.stage !== 'done');
        if (same) conflict('A matching task exists (#' + same.number + '). Link it or confirm Create separately.');
      }
      const input = CreateTaskBody.parse({
        ...decision.draft, dependsOn: decision.dependsOnSource ? [taskId] : [], contextLinks: decision.contextLinks,
      });
      target = insertTask(tx, ctx, source.boardId, input);
      for (const link of decision.contextLinks ?? []) affected.add(link.taskId);
      if (decision.regressionOf) {
        const original = getTaskOrThrow(ctx, decision.regressionOf);
        if (original.stage !== 'done') conflict('A regression must refer to a completed task.');
        addLink(tx, original, target, 'regression');
        affected.add(original.id);
      }
    }
    setStatus(tx, f, 'deferred');
    addLink(tx, source, target, 'deferred_finding', '', f);
    updateBrief(tx, source, false);
    if (decision.action === 'link') updateBrief(tx, target, true);
    addEvent(tx, { boardId: source.boardId, taskId, type: 'finding_deferred', runId: f.runId,
      payload: { findingId, taskId: target.id, number: target.number, created: decision.action === 'create' } });
    return target.id;
  });
  affected.add(targetId);
  for (const id of affected) emitTask(ctx, id);
  ctx.kick();
  return getTaskOrThrow(ctx, targetId);
}

export function changeFinding(ctx: EngineContext, task: TaskRow, id: string, restore: boolean) {
  const other = ctx.db.transaction((tx) => {
    const f = requireFinding(tx, task.id, id, restore ? 'deferred' : 'open');
    let targetId: string | undefined;
    if (restore) {
      const link = tx.select().from(taskLinks).where(and(eq(taskLinks.sourceFindingId, f.id), isNull(taskLinks.retiredAt))).get();
      if (!link || getTaskOrThrow(ctx, link.targetTaskId).stage !== 'discarded') {
        conflict('Only findings whose task was discarded can be returned to Active.');
      }
      tx.update(taskLinks).set({ retiredAt: nowIso() }).where(eq(taskLinks.id, link.id)).run();
      targetId = link.targetTaskId;
      addEvent(tx, { boardId: task.boardId, taskId: targetId, type: 'finding_returned', payload: { findingId: id, source: task.id } });
    }
    setStatus(tx, f, restore ? 'open' : 'dismissed');
    if (restore) updateBrief(tx, task, false);
    addEvent(tx, { boardId: task.boardId, taskId: task.id, type: restore ? 'finding_restored' : 'finding_dismissed', payload: { findingId: id } });
    return targetId;
  });
  if (other) emitTask(ctx, other);
  emitTask(ctx, task.id);
  return getTaskOrThrow(ctx, task.id);
}
