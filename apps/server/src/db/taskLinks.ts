import type { TaskLinkView } from '@t3-orchestra/shared';
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import type { DbOrTx } from '../engine/context.ts';
import { taskLinks, tasks } from './schema.ts';

export function linkSummariesFor(db: DbOrTx, ids: string[]) {
  const map = new Map<string, { ids: string[]; origins: number[] }>();
  if (!ids.length) return map;
  const rows = db.select({ id: taskLinks.id, source: taskLinks.sourceTaskId, target: taskLinks.targetTaskId,
    kind: taskLinks.kind, number: tasks.number })
    .from(taskLinks).innerJoin(tasks, eq(tasks.id, taskLinks.sourceTaskId)).where(and(isNull(taskLinks.retiredAt),
      or(inArray(taskLinks.sourceTaskId, ids), inArray(taskLinks.targetTaskId, ids)))).orderBy(asc(taskLinks.id)).all();
  for (const { id, source, target, number, kind } of rows) {
    for (const key of [source, target]) {
      const list = map.get(key) ?? { ids: [], origins: [] };
      list.ids.push(id);
      if (key === target && kind === 'deferred_finding' && !list.origins.includes(number)) list.origins.push(number);
      map.set(key, list);
    }
  }
  return map;
}

export function taskLinkViews(db: DbOrTx, id: string): TaskLinkView[] {
  const rows = db.select().from(taskLinks).where(or(eq(taskLinks.targetTaskId, id), eq(taskLinks.sourceTaskId, id)))
    .orderBy(asc(taskLinks.createdAt), asc(taskLinks.id)).all();
  if (!rows.length) return [];
  const refs = db.select({ id: tasks.id, number: tasks.number, title: tasks.title, stage: tasks.stage })
    .from(tasks).where(inArray(tasks.id, [...new Set(rows.flatMap((r) => [r.sourceTaskId, r.targetTaskId]))])).all();
  const byId = new Map(refs.map((ref) => [ref.id, ref]));
  return rows.map(({ sourceTaskId, targetTaskId, boardId, sourceFindingId, ...link }) => ({
    ...link, source: byId.get(sourceTaskId)!, target: byId.get(targetTaskId)!,
  }));
}
