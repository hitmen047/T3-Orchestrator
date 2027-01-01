import type { ContextLink, TaskDrawerView, TaskLinkView, TaskView, TaskDepView } from '@t3-orchestra/shared';
import { ArrowUpRight, Link2 } from 'lucide-react';
import { useState } from 'react';
import { usePatchTask } from '@/api/tasks';
import { useBoardControls, useTaskDirectory } from '@/components/board/BoardContext';
import { ContextPicker } from '@/components/ContextPicker';
import { Button } from '@/components/ui/button';
import { stageLabel } from '@/lib/stage';

function LinkRow({ link, incoming }: { link: TaskLinkView; incoming: boolean }) {
  const { openTask } = useBoardControls();
  const tasks = useTaskDirectory();
  const ref = incoming ? link.source : link.target;
  const live = tasks.find((t) => t.id === ref.id);
  const { snapshot } = link;
  const f = snapshot.finding;
  const label = link.kind === 'context' ? incoming ? 'Context from' : 'Context for'
    : link.kind === 'regression' ? incoming ? 'Possible regression of' : 'Possible regression in'
      : incoming ? 'Finding from' : 'Deferred to';
  return (
    <li className="min-w-0 rounded-md border border-border bg-card p-2.5 text-xs">
      <div className="flex items-center gap-1.5">
        <span className="shrink-0 text-muted-foreground">{label}</span>
        <button type="button" className="flex min-w-0 items-center gap-1 text-left font-medium hover:underline"
          disabled={!live} onClick={() => live && openTask(live, incoming && f ? 'review' : 'overview', incoming ? f?.id : undefined)}>
          <span className="truncate">#{ref.number} {live?.title ?? ref.title}</span>
          <ArrowUpRight className="size-3 shrink-0" />
        </button>
        <span className="ml-auto shrink-0 text-muted-foreground">{stageLabel(live?.stage ?? ref.stage)}</span>
      </div>
      {link.retiredAt && <p className="mt-1 text-muted-foreground">Returned to source · historical link</p>}
      {link.note && <p className="mt-1 break-words">{link.note}</p>}
      {f && <p className="mt-1 break-words">{f.severity} · r{f.round} · {f.title}</p>}
      {incoming && (
        <details className="mt-1.5 text-muted-foreground">
          <summary className="cursor-pointer hover:text-foreground">Original context · attempt {snapshot.attempt}</summary>
          <div className="mt-2 grid gap-1.5 break-words">
            {f && (
              <>
                {f.file && <code>{f.file}{f.line != null && ':' + f.line}</code>}
                <p className="whitespace-pre-wrap text-foreground">{f.detail}</p>
                {f.suggestion && <p className="whitespace-pre-wrap">Suggestion · {f.suggestion}</p>}
              </>
            )}
            <p className="font-medium">{snapshot.title}</p>
            {snapshot.branch && <code>{snapshot.branch}</code>}
            {snapshot.description && <p className="whitespace-pre-wrap">{snapshot.description}</p>}
            {snapshot.acceptanceCriteria.length > 0 && (
              <ul className="list-disc pl-4">{snapshot.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}</ul>
            )}
          </div>
        </details>
      )}
    </li>
  );
}

export function LinkedTasks({ task, tasks, links }: { task: TaskView; tasks: TaskDepView[]; links: TaskLinkView[] }) {
  const patch = usePatchTask();
  const [edit, setEdit] = useState<{ links: ContextLink[]; version: number } | null>(null);
  const editable = task.stage !== 'done' && task.stage !== 'discarded';
  const manual = links.filter((l) => l.target.id === task.id && l.kind === 'context' && !l.retiredAt);
  const others = tasks.filter((t) => t.id !== task.id);
  if (!editable && !links.length) return null;
  return (
    <section>
      <div className="mb-2 flex h-6 items-center justify-between gap-2">
        <h3 className="text-2xs font-semibold tracking-wider text-muted-foreground uppercase">Related tasks</h3>
        {editable && !edit && (
          <Button size="xs" variant="ghost" onClick={() => setEdit({
            links: manual.map((l) => ({ taskId: l.source.id, note: l.note })), version: task.instructionsVersion,
          })}>
            <Link2 /> {manual.length ? 'Edit context' : 'Add context'}
          </Button>
        )}
      </div>
      {edit && (
        <div className="mb-2 rounded-md border border-border p-3">
          <ContextPicker tasks={others} value={edit.links} disabled={patch.isPending}
            onChange={(links) => setEdit({ ...edit, links })} />
          {edit.version !== task.instructionsVersion && (
            <p className="mt-2 text-xs text-warning">Instructions changed. Cancel and reopen to edit the latest context.</p>
          )}
          <div className="mt-2 flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={patch.isPending} onClick={() => setEdit(null)}>Cancel</Button>
            <Button size="sm" disabled={patch.isPending || !editable || edit.version !== task.instructionsVersion}
              onClick={() => patch.mutate({ task, patch: { contextLinks: edit.links, expectedInstructionsVersion: edit.version } },
                { onSuccess: () => setEdit(null) })}>Save context</Button>
          </div>
        </div>
      )}
      {links.length > 0 ? (
        <ul className="grid gap-1.5">
          {links.map((l) => <LinkRow key={l.id} link={l} incoming={l.target.id === task.id} />)}
        </ul>
      ) : !edit && <p className="text-xs text-muted-foreground">No linked tasks.</p>}
    </section>
  );
}

/** The human decision must remain visible even when the implementation result is empty. */
export function FindingCheckPanel({ task, detail }: { task: TaskView; detail: TaskDrawerView | null }) {
  const { openTask } = useBoardControls();
  const tasks = useTaskDirectory();
  const report = task.findingCheck;
  if (!task.originNumbers.length && !report) return null;
  return (
    <section className="grid gap-2 rounded-md border border-border bg-surface p-3 text-[13px]">
      <h3 className="font-medium">Finding relevance</h3>
      {!report && <p className="text-muted-foreground">The executor must check every deferred finding before making changes.</p>}
      {report && (
        <>
          <p className="whitespace-pre-wrap break-words">{report.summary}</p>
          {report.checks.map((c) => {
            const link = detail?.links.find((l) => l.snapshot.finding?.id === c.findingId);
            const src = tasks.find((t) => t.id === link?.source.id);
            return (
              <div key={c.findingId} className="border-t border-border pt-2">
                <span className="font-medium capitalize">{c.status.replaceAll('_', ' ')}</span>
                {src && <button className="ml-1 text-primary hover:underline" onClick={() => openTask(src, 'review', c.findingId)}>
                  #{src.number} · {link?.snapshot.finding?.title}
                </button>}
                <p className="whitespace-pre-wrap break-words text-muted-foreground">{c.evidence}</p>
              </div>
            );
          })}
          {report.review && <p className="break-words">Reviewer {report.review.confirmed ? 'confirmed' : 'could not confirm'} · {report.review.evidence}</p>}
          {report.outcome !== 'implement' && task.stage === 'human_review' && (
            <p className="text-warning">Check the evidence and any other work on this card. Mark done closes it without a merge.</p>
          )}
        </>
      )}
    </section>
  );
}
