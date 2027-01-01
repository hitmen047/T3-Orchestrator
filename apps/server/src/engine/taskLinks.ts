import type { ContextLink, TaskLinkKind } from '@t3-orchestra/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { taskLinks, tasks, type FindingRow, type TaskRow } from '../db/schema.ts';
import { newId, nowIso } from '../util.ts';
import { addEvent, AppError, type DbOrTx } from './context.ts';

export function addLink(tx: DbOrTx, source: TaskRow, target: TaskRow, kind: TaskLinkKind, note = '', finding?: FindingRow) {
  if (source.id === target.id || source.boardId !== target.boardId || finding && finding.taskId !== source.id) {
    throw new AppError('VALIDATION', 'Select another task on the same board.');
  }
  const id = newId();
  const details = { sourceTaskId: source.id, targetTaskId: target.id, sourceFindingId: finding?.id ?? null, kind };
  tx.insert(taskLinks).values({
    id, boardId: source.boardId, ...details, note, createdAt: nowIso(),
    snapshot: {
      title: source.title, description: source.description, acceptanceCriteria: source.acceptanceCriteria,
      branch: source.branch, attempt: source.attempt, finding,
    },
  }).run();
  for (const [taskId, other] of [[source.id, target], [target.id, source]] as const) {
    addEvent(tx, {
      boardId: source.boardId, taskId, type: 'task_linked',
      payload: { ...details, linkId: id, otherNumber: other.number, note },
    });
  }
}

function manualRows(tx: DbOrTx, targetId: string) {
  return tx.select().from(taskLinks)
    .where(and(eq(taskLinks.targetTaskId, targetId), eq(taskLinks.kind, 'context'), isNull(taskLinks.retiredAt))).all();
}

export function sameContext(tx: DbOrTx, targetId: string, links: ContextLink[]) {
  const before = manualRows(tx, targetId);
  return links.length === before.length && links.every((l) => before.some((b) => b.sourceTaskId === l.taskId && b.note === l.note));
}

/** Manual edits cannot erase a transfer or turn a context link into a dependency. */
export function replaceContext(tx: DbOrTx, target: TaskRow, links: ContextLink[]): string[] {
  const before = manualRows(tx, target.id);
  const changed: string[] = [];
  for (const row of before) {
    if (links.some((l) => l.taskId === row.sourceTaskId && l.note === row.note)) continue;
    tx.delete(taskLinks).where(eq(taskLinks.id, row.id)).run();
    changed.push(row.sourceTaskId);
    for (const taskId of [target.id, row.sourceTaskId]) {
      addEvent(tx, { boardId: target.boardId, taskId, type: 'context_removed',
        payload: { linkId: row.id, sourceTaskId: row.sourceTaskId, targetTaskId: row.targetTaskId } });
    }
  }
  const additions = links.filter((l) => !before.some((b) => b.sourceTaskId === l.taskId && b.note === l.note));
  if (additions.length) {
    const sources = tx.select().from(tasks)
      .where(and(eq(tasks.boardId, target.boardId), inArray(tasks.id, additions.map((l) => l.taskId)))).all();
    for (const l of additions) {
      const source = sources.find((s) => s.id === l.taskId);
      if (!source || source.stage === 'discarded') throw new AppError('VALIDATION', 'Choose a task on this board that has not been discarded.');
      addLink(tx, source, target, 'context', l.note);
      changed.push(source.id);
    }
  }
  return [...new Set(changed)];
}
