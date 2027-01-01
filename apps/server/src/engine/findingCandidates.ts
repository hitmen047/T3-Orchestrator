import type { FindingCandidate, FindingDraft, Priority, Severity } from '@t3-orchestra/shared';
import { and, desc, eq, isNull, ne } from 'drizzle-orm';
import { reviewFindings, taskLinks, tasks, type FindingRow, type TaskRow } from '../db/schema.ts';
import type { DbOrTx } from './context.ts';

const priority: Record<Severity, Priority> = { blocker: 'high', major: 'high', minor: 'medium', nit: 'low' };

export function localDraft(task: TaskRow, f: FindingRow): FindingDraft {
  const file = f.file?.trim();
  const description = [
    f.detail.trim() || f.title,
    file && 'Location · ' + file + (f.line != null ? ':' + f.line : ''),
    f.suggestion && 'Reviewer suggestion (verify first)\n\n' + f.suggestion,
    'Reported on #' + task.number + ' · ' + task.title + ' · review round ' + f.round + ' · ' + f.severity,
  ].filter(Boolean).join('\n\n');
  return {
    title: f.title.trim().replace(/\s+/g, ' ').slice(0, 120) || 'Investigate finding on #' + task.number,
    description: description.slice(0, 32_000),
    acceptanceCriteria: [
      'Check the original scenario on the current base and record evidence of whether the issue still occurs.',
      'If it is present, fix the cause and verify that the original behavior is preserved.',
      'Report the checks performed and any remaining uncertainty.',
    ],
    complexity: 'medium', category: 'bug', priority: priority[f.severity],
    touches: file && file.length <= 1000 ? [file] : [],
  };
}

export const normalize = (s: string | null) => (s ?? '').normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
const pathKey = (s: string | null) => normalize(s).replaceAll('\\', '/').replace(/^\.\//, '');
const words = (s: string) => new Set(normalize(s).match(/[\p{L}\p{N}_]{3,}/gu) ?? []);

export interface CandidateData extends FindingCandidate {
  description: string;
  touches: string[];
  lastSummary: string | null;
  origin: string;
}

/** An issue fixed during review may have no transfer and a completely unrelated task title.
 * Attribute transfers only to the receiving card. Do not suggest both ends of one transfer. */
function findingHistory(db: DbOrTx, boardId: string) {
  const history = db.select({
    source: reviewFindings.taskId, target: taskLinks.targetTaskId, status: reviewFindings.status,
    file: reviewFindings.file, title: reviewFindings.title, detail: reviewFindings.detail, round: reviewFindings.round,
  }).from(reviewFindings)
    .innerJoin(tasks, eq(tasks.id, reviewFindings.taskId))
    .leftJoin(taskLinks, and(eq(taskLinks.sourceFindingId, reviewFindings.id), isNull(taskLinks.retiredAt)))
    .where(and(eq(tasks.boardId, boardId), ne(reviewFindings.status, 'dismissed')))
    .orderBy(desc(reviewFindings.round)).all();
  const byTask = new Map<string, typeof history>();
  for (const record of history) {
    const id = record.target ?? record.source;
    const list = byTask.get(id) ?? [];
    list.push(record);
    byTask.set(id, list);
  }
  return byTask;
}

/** This local search only suggests matches. It never changes a finding's disposition. */
export function candidateData(db: DbOrTx, task: TaskRow, f: FindingRow): CandidateData[] {
  const title = normalize(f.title);
  const detail = normalize(f.detail);
  const file = pathKey(f.file);
  const terms = words(f.title + ' ' + f.detail.slice(0, 500));
  const previous = findingHistory(db, task.boardId);
  const rows = db.select({
    id: tasks.id, title: tasks.title, number: tasks.number, stage: tasks.stage,
    description: tasks.description, touches: tasks.touches, lastSummary: tasks.lastSummary,
  }).from(tasks).where(and(eq(tasks.boardId, task.boardId), ne(tasks.id, task.id), ne(tasks.stage, 'discarded'))).all();
  const result: (CandidateData & { score: number })[] = [];
  for (const t of rows) {
    const origins = previous.get(t.id) ?? [];
    const sameIssue = origins.find((o) => normalize(o.title) === title && pathKey(o.file) === file && normalize(o.detail) === detail);
    const sameTitle = normalize(t.title) === title;
    const onPath = file ? origins.find((o) => pathKey(o.file) === file) : undefined;
    const sameFile = !!file && (t.touches.some((p) => pathKey(p) === file) || !!onPath);
    const exact = (!!sameIssue && (sameIssue.status !== 'addressed' || t.stage === 'done')) ||
      (sameTitle && (!file || sameFile || !t.touches.length));
    const relevant = sameIssue ?? onPath ?? origins.find((o) => normalize(o.title) === title);
    const origin = (relevant ? [relevant] : origins.slice(0, 3))
      .map((o) => ['Review', o.round, o.status, o.title, o.file, o.detail.slice(0, 600)].join(' ')).join('\n').slice(0, 600);
    const description = t.description.slice(0, 800);
    const other = words(t.title + ' ' + description + ' ' + origin);
    let common = 0;
    for (const word of terms) if (other.has(word)) common++;
    const ratio = common / Math.max(1, terms.size);
    if (!sameIssue && !sameTitle && !sameFile && (common < 2 || ratio < 0.2)) continue;
    const reason = sameIssue ? (sameIssue.target ? 'Same original finding' : 'Same review finding') :
      sameTitle ? 'Same title' : sameFile ? 'Same file' : 'Similar wording';
    const score = (exact ? 100 : 0) + (sameTitle ? 15 : 0) + (sameFile ? 10 : 0) + ratio;
    result.push({ ...t, description, lastSummary: t.lastSummary?.slice(0, 400) ?? null, touches: t.touches.slice(0, 8),
      origin, score, exact, reason });
  }
  const sorted = result.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || b.number - a.number);
  // Keep the best representative of each pool, including an exact open match even
  // when a long history of completed tickets would otherwise fill the shortlist.
  const selected = sorted.slice(0, 12);
  for (const done of [true, false]) {
    const best = sorted.find((c) => (c.stage === 'done') === done);
    if (best && !selected.includes(best)) selected[selected.length - 1] = best;
  }
  return selected.map(({ score, ...row }) => row);
}
