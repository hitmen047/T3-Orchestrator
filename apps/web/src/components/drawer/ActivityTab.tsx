import type { ActivityRun, EventView, RunStatus } from '@t3-orchestra/shared';
import { Bot, ChevronDown, ChevronRight, ExternalLink, Info, Sparkles } from 'lucide-react';
import { memo, useMemo, useState, type ReactNode } from 'react';
import { useTaskActivity, useTaskRunText } from '@/api/tasks';
import { Button } from '@/components/ui/button';
import { Markdown } from '@/components/Markdown';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Elapsed } from '@/components/tasks/StatusLine';
import { describeEvent } from '@/lib/events';
import { RUN_KIND_LABELS } from '@/lib/stage';
import { absoluteTime, formatDuration, relativeTime, toMs } from '@/lib/time';
import { cn } from '@/lib/utils';
import { AgentRunDetails } from './AgentRunDetails';

const RUN_STATUS_VARIANT: Record<RunStatus, BadgeProps['variant']> = {
  starting: 'primary',
  active: 'primary',
  waiting: 'warning',
  completed: 'success',
  failed: 'destructive',
  interrupted: 'destructive',
  cancelled: 'default',
  lost: 'destructive',
};

const OPEN_STATUSES: ReadonlySet<RunStatus> = new Set(['starting', 'active', 'waiting']);

function runTitle(r: ActivityRun): string {
  if (r.kind === 'review') return `AI review${r.round ? ` · round ${r.round}` : ''}`;
  if (r.kind === 'fix') return `Fix round ${r.round ?? ''}`.trim();
  return RUN_KIND_LABELS[r.kind] ?? r.kind;
}

function Collapsible({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        {label}
      </button>
      {open && <div className="mt-1.5">{children}</div>}
    </div>
  );
}

function RawBlock({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const LIMIT = 6000;
  const long = text.length > LIMIT;
  return (
    <div>
      <pre className="max-h-96 overflow-auto rounded-md border border-border bg-surface p-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap scrollbar-thin">
        {all || !long ? text : `${text.slice(0, LIMIT)}…`}
      </pre>
      {long && (
        <button type="button" className="mt-1 text-xs text-primary hover:underline" onClick={() => setAll((a) => !a)}>
          {all ? 'Show less' : `Show more (${Math.round(text.length / 1000)}k chars)`}
        </button>
      )}
    </div>
  );
}

function RunText({ taskId, runId, field, updateId }: {
  taskId: string; runId: string; field: 'promptText' | 'resultRaw' | 'instructionUpdates'; updateId?: string;
}) {
  const query = useTaskRunText(taskId, runId);
  if (query.isError) return (
    <p className="text-xs text-destructive">
      Could not load run details. <Button size="xs" variant="secondary" onClick={() => void query.refetch()}>Retry</Button>
    </p>
  );
  if (!query.data) return <span className="text-xs text-muted-foreground">Loading run details…</span>;
  const text = field === 'instructionUpdates'
    ? query.data.instructionUpdates?.find((update) => update.id === updateId)?.text
    : query.data[field];
  return text ? <RawBlock text={text} /> : <p className="text-xs text-muted-foreground">Text unavailable.</p>;
}

const RunItem = memo(function RunItem({ taskId, run }: { taskId: string; run: ActivityRun }) {
  const open = OPEN_STATUSES.has(run.status);
  const started = toMs(run.startedAt);
  const finished = toMs(run.finishedAt);
  return (
    <li className="relative pl-6">
      <span
        className={cn(
          'absolute top-1 left-0 grid size-4 place-content-center rounded-full border bg-background',
          run.threadRole === 'review' ? 'border-stage-ai-review/50 text-stage-ai-review' : 'border-stage-running/50 text-stage-running',
        )}
      >
        {run.threadRole === 'review' ? <Sparkles className="size-2.5" /> : <Bot className="size-2.5" />}
      </span>
      <div className="rounded-md border border-border bg-card p-3">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-medium">{runTitle(run)}</span>
          <Badge variant={RUN_STATUS_VARIANT[run.status]}>{run.status}</Badge>
          {run.external && (
            <Badge variant="outline" title="Started in T3 directly, not by T3 Orchestra">
              external
            </Badge>
          )}
          <span className="text-xs text-muted-foreground tabular" title={absoluteTime(run.startedAt)}>
            {relativeTime(run.startedAt)} ·{' '}
            {open ? <Elapsed since={run.startedAt} /> : started !== null && finished !== null ? formatDuration(finished - started) : '—'}
          </span>
          {run.threadLink && (
            <a
              href={run.threadLink}
              target="_blank"
              rel="noreferrer"
              className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              Thread <ExternalLink className="size-3" />
            </a>
          )}
        </div>
        {run.agentRun && <AgentRunDetails snapshot={run.agentRun} />}
        {run.summary && <Markdown className="mt-2 text-[13px]">{run.summary}</Markdown>}
        {run.error && run.error !== run.agentRun?.reason && (
          <p className="mt-2 rounded border border-destructive/30 bg-destructive/8 px-2 py-1 font-mono text-[11.5px] whitespace-pre-wrap text-destructive">
            {run.error}
          </p>
        )}
        {(run.hasResult || run.hasPrompt || run.instructionUpdates.length > 0) && (
          <div className="mt-2 flex flex-col gap-1.5">
            {run.hasResult && (
              <Collapsible label="Full last message">
                <RunText taskId={taskId} runId={run.id} field="resultRaw" />
              </Collapsible>
            )}
            {run.hasPrompt && (
              <Collapsible label={run.agentRun && run.agentRun.status !== 'sent' ? 'Prepared prompt' : 'Prompt sent'}>
                <RunText taskId={taskId} runId={run.id} field="promptText" />
              </Collapsible>
            )}
            {run.instructionUpdates.map((update, i) => (
              <Collapsible key={update.id} label={`${update.target === 'review' ? 'Reviewer' : 'Task'} update ${i + 1}`}>
                <RunText taskId={taskId} runId={run.id} field="instructionUpdates" updateId={update.id} />
              </Collapsible>
            ))}
          </div>
        )}
      </div>
    </li>
  );
});

const TONE: Record<string, string> = {
  default: 'bg-border-strong',
  good: 'bg-success',
  warn: 'bg-warning',
  bad: 'bg-destructive',
};

const EventItem = memo(function EventItem({ event }: { event: EventView }) {
  const d = describeEvent(event);
  return (
    <li className="relative flex items-baseline gap-2 pl-6 text-xs">
      <span className={cn('absolute top-[5px] left-[5px] size-1.5 rounded-full', TONE[d.tone])} />
      <span className={cn('text-foreground/85', d.tone === 'bad' && 'text-destructive')}>{d.text}</span>
      {d.detail && <span className="min-w-0 truncate text-muted-foreground" title={d.detail}>{d.detail}</span>}
      <span className="ml-auto shrink-0 text-muted-foreground/80 tabular" title={absoluteTime(event.createdAt)}>
        {relativeTime(event.createdAt)}
      </span>
    </li>
  );
});

type Item = { kind: 'run'; at: number; run: ActivityRun } | { kind: 'event'; at: number; event: EventView };

const ACTIVITY_BATCH = 12;

export const ActivityTab = memo(function ActivityTab({ taskId, activitySinceReview }: { taskId: string; activitySinceReview: boolean }) {
  const [limit, setLimit] = useState(ACTIVITY_BATCH);
  const history = useTaskActivity(taskId);
  const task = history.data;
  const items = useMemo<Item[]>(() => {
    if (!task) return [];
    const out: Item[] = [
      ...task.runs.map((run) => ({ kind: 'run' as const, at: toMs(run.startedAt) ?? 0, run })),
      ...task.events.map((event) => ({ kind: 'event' as const, at: toMs(event.createdAt) ?? 0, event })),
    ];
    return out.sort((a, b) => b.at - a.at);
  }, [task?.runs, task?.events]);

  if (history.isError) return (
    <p className="flex items-center gap-2 text-xs text-destructive">
      Could not load activity. <Button size="xs" variant="secondary" onClick={() => void history.refetch()}>Retry</Button>
    </p>
  );
  if (!task) return <p className="text-[13px] text-muted-foreground">Loading activity…</p>;

  return (
    <div className="flex flex-col gap-4">
      {activitySinceReview && (
        <div className="flex items-start gap-2 rounded-md border border-info/30 bg-info/8 p-2.5 text-xs">
          <Info className="mt-px size-3.5 shrink-0 text-info" />
          <span>
            <span className="font-medium text-info">Agent activity since review.</span>{' '}
            <span className="text-muted-foreground">
              The thread ran again after the task left implementation (e.g. you chatted with it in T3). The diff was
              re-read.
            </span>
          </span>
        </div>
      )}
      {items.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">No activity yet. Runs and stage changes show up here.</p>
      ) : (
        <ol aria-label="Task activity" className="relative flex flex-col gap-3 before:absolute before:top-2 before:bottom-2 before:left-[7.5px] before:w-px before:bg-border">
          {items.slice(0, limit).map((it) =>
            it.kind === 'run' ? <RunItem key={`r:${it.run.id}`} taskId={taskId} run={it.run} /> : <EventItem key={`e:${it.event.id}`} event={it.event} />,
          )}
        </ol>
      )}
      {limit < items.length && (
        <Button size="sm" variant="secondary" onClick={() => setLimit((n) => n + ACTIVITY_BATCH)}>
          Show older activity ({items.length - limit} remaining)
        </Button>
      )}
    </div>
  );
});
