import { FINDING_HISTORY_PAGE_SIZE, SEVERITIES, SEVERITY_RANK, type TaskBoardView, type FindingView, type Severity, type TaskDepView, type TaskDrawerView, type TaskView } from '@t3-orchestra/shared';
import { CircleCheck, FileCode, ListPlus, TriangleExclamationPoint, X } from 'lucide-react';
import { lazy, memo, Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { FindingCheckPanel } from './LinkedTasks';
import { hasTaskDiff, useAddFollowUp, useFindingHistory } from '@/api/tasks';
import { useBoardControls, useTaskDirectory } from '@/components/board/BoardContext';
import { DesignSection } from '@/components/design/DesignSection';
import { Markdown } from '@/components/Markdown';
import { useActionPending, type useTaskActions } from '@/components/tasks/useTaskActions';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton, Spinner } from '@/components/ui/spinner';
import { DiffStatText, openFindingsText, ReviewScore } from '@/components/tasks/StatusLine';
import { reasonLabel, SEVERITY_STYLE, stageLabel } from '@/lib/stage';
import { cn } from '@/lib/utils';
import { SavedInstructions, SectionTitle } from './OverviewTab';
import { DiffViewer } from './DiffViewer';
import { Screenshots } from './Screenshots';
import { StageActions } from './StageActions';

type Run = ReturnType<typeof useTaskActions>['run'];

const FindingDialog = lazy(() => import('./FindingDialog').then((m) => ({ default: m.FindingDialog })));

/** The text up to the first sentence end; results written before `tldr` existed fall back to it. */
function firstSentence(text: string): string {
  const t = text.trim();
  return /^[\s\S]*?[.!?](?=\s|$)/.exec(t)?.[0] ?? t;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The reviewer's score and why, plus the reason when an auto-approve attempt failed. */
function ScoreRow({ task, detail }: { task: TaskView; detail: TaskDrawerView | null }) {
  if (task.reviewScore === null) return null;
  const failed = task.stage === 'human_review' ? detail?.autoApproveError : null;
  return (
    <div className="flex flex-col gap-0.5 text-[12.5px]">
      <p>
        <ReviewScore task={task} className="font-medium" />
        {task.reviewScoreReason && <span className="text-muted-foreground"> · {task.reviewScoreReason}</span>}
      </p>
      {failed && <p className="text-[11.5px] text-warning">Auto-approve failed: {failed}</p>}
    </div>
  );
}

/** A few lines to read first: the agent's tldr, the review score, the key numbers, and any screenshots. */
function GlanceSection({ task, detail }: { task: TaskView; detail: TaskDrawerView | null }) {
  const result = detail?.lastResult ?? null;
  const shots = detail?.screenshots ?? [];
  const headline = result?.tldr?.trim() || firstSentence(result?.summary ?? task.lastSummary ?? '');
  if (!result && task.findingCheck && !shots.length) return null;
  if (!headline && shots.length === 0 && task.reviewScore === null) return null;

  const openFindings = openFindingsText(task.findings, true);
  const facts = [
    task.diffStat && <DiffStatText key="diff" stat={task.diffStat} className="text-[11.5px]" />,
    result && result.testsRun.length > 0 && `${plural(result.testsRun.length, 'check')} run`,
    task.stageReason !== 'instructions_changed' && task.stage !== 'ai_review' && (
      task.stageReason === 'ai_review_skipped'
        ? 'AI review skipped'
        : task.reviewRound > 0 && (openFindings ? `${openFindings} open` : 'no open findings')
    ),
    task.findings.deferred > 0 && task.findings.deferred + ' deferred',
    result && result.followUps.length > 0 && plural(result.followUps.length, 'follow-up'),
    shots.length > 0 && plural(shots.length, 'screenshot'),
  ].filter(Boolean);

  return (
    <section>
      <SectionTitle action={result?.status === 'blocked' ? <Badge variant="destructive">blocked</Badge> : undefined}>
        At a glance
      </SectionTitle>
      <div className="flex flex-col gap-2.5 rounded-md border border-border bg-surface p-3">
        {headline && <Markdown className="line-clamp-4 text-[13.5px] leading-relaxed">{headline}</Markdown>}
        <ScoreRow task={task} detail={detail} />
        {facts.length > 0 && (
          <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] text-muted-foreground">
            {facts.map((f, i) => (
              <span key={i} className="contents">
                {i > 0 && <span className="text-muted-foreground/50">·</span>}
                {f}
              </span>
            ))}
          </p>
        )}
        {shots.length > 0 && <Screenshots shots={shots} />}
      </div>
    </section>
  );
}

function ResultSection({ task, detail }: { task: TaskView; detail: TaskDrawerView | null }) {
  const { openTask } = useBoardControls();
  const tasks = useTaskDirectory();
  const addFollowUp = useAddFollowUp();
  const result = detail?.lastResult ?? null;
  // Suggestions already on the board, by text; discarding the follow-up frees its suggestion again.
  const addedAs = useMemo(
    () =>
      new Map(tasks.filter((t) => t.followUpOf === task.id && t.stage !== 'discarded').map((t) => [t.followUpText, t])),
    [tasks, task.id],
  );

  if (!result && task.originNumbers.length) return null;
  if (!result) {
    return (
      <section>
        <SectionTitle>Implementer result</SectionTitle>
        {task.resultMissing ? (
          <div className="flex flex-col gap-2">
            <p className="flex items-center gap-1.5 text-[13px] text-warning">
              <TriangleExclamationPoint className="size-3.5" />
              The agent finished without a structured result block.
            </p>
            {task.lastMessage && (
              <div className="rounded-md border border-border bg-surface p-3">
                <Markdown className="text-[13px]">{task.lastMessage}</Markdown>
              </div>
            )}
          </div>
        ) : task.lastSummary ? (
          <Markdown className="text-[13px]">{task.lastSummary}</Markdown>
        ) : (
          <p className="text-[13px] text-muted-foreground">No result yet.</p>
        )}
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-3">
      <SectionTitle
        action={
          result.status === 'blocked' ? (
            <Badge variant="destructive">blocked</Badge>
          ) : (
            <Badge variant="success">
              <CircleCheck />
              done
            </Badge>
          )
        }
      >
        Implementer result
      </SectionTitle>
      <Markdown className="text-[13px]">{result.summary}</Markdown>
      {result.blockedReason && (
        <p className="rounded-md border border-destructive/30 bg-destructive/8 p-2 text-[13px] text-destructive">
          {result.blockedReason}
        </p>
      )}
      {result.changes.length > 0 && (
        <div>
          <h4 className="mb-1 text-xs font-medium text-muted-foreground">Changes</h4>
          <ul className="list-disc space-y-0.5 pl-5 text-[13px]">
            {result.changes.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </div>
      )}
      {result.testsRun.length > 0 && (
        <div>
          <h4 className="mb-1 text-xs font-medium text-muted-foreground">Tests run</h4>
          <ul className="space-y-0.5">
            {result.testsRun.map((t, i) => (
              <li key={i} className="rounded bg-surface px-2 py-1 font-mono text-[11.5px]">
                {t}
              </li>
            ))}
          </ul>
        </div>
      )}
      {result.followUps.length > 0 && (
        <div>
          <h4 className="mb-1 text-xs font-medium text-muted-foreground">Suggested follow-ups</h4>
          <ul className="divide-y divide-border rounded-md border border-border">
            {result.followUps.map((f, i) => {
              const existing = addedAs.get(f.trim());
              return (
                <li key={i} className="flex items-center gap-2 px-2.5 py-1.5 text-[13px]">
                  <span className="min-w-0 flex-1">{f}</span>
                  {existing ? (
                    <Button size="xs" variant="ghost" title={`Open #${existing.number}`} onClick={() => openTask(existing)}>
                      <CircleCheck className="text-success" />
                      Added as #{existing.number}
                    </Button>
                  ) : (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={addFollowUp.isPending && addFollowUp.variables?.text === f}
                      onClick={() => addFollowUp.mutate({ taskId: task.id, text: f })}
                    >
                      <ListPlus />
                      Add as task
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

interface FindingActions {
  task: TaskView;
  run: Run;
  create: (finding: FindingView) => void;
}

const FindingCard = memo(function FindingCard({ finding, actions, target, focused }: {
  finding: FindingView;
  actions?: FindingActions;
  target?: TaskDepView;
  focused: boolean;
}) {
  const closed = finding.status === 'addressed' || finding.status === 'dismissed';
  useEffect(() => {
    if (focused) document.getElementById('finding-' + finding.id)?.scrollIntoView({ block: 'center' });
  }, [focused, finding.id]);
  return (
    <li id={'finding-' + finding.id} className={cn('rounded-md border border-border bg-card p-3', closed && 'opacity-60', focused && 'ring-1 ring-primary')}>
      <div className="flex items-start gap-2">
        <span className={cn('rounded-[4px] border px-1.5 py-0.5 text-[10.5px] leading-none font-medium uppercase', SEVERITY_STYLE[finding.severity])}>
          {finding.severity}
        </span>
        <div className="min-w-0 flex-1">
          <p className={cn('text-[13px] leading-snug font-medium', closed && 'line-through')}>{finding.title}</p>
          {finding.file && (
            <p className="mt-0.5 flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
              <FileCode className="size-3" />
              {finding.file}
              {finding.line !== null && `:${finding.line}`}
            </p>
          )}
        </div>
        <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">r{finding.round}</span>
        {closed && <Badge variant={finding.status === 'addressed' ? 'success' : 'default'}>{finding.status}</Badge>}
      </div>
      {finding.detail && <Markdown className="mt-2 text-[13px] text-foreground/90">{finding.detail}</Markdown>}
      {finding.suggestion && (
        <div className="mt-2 rounded border-l-2 border-primary/50 bg-primary/5 px-2.5 py-1.5 text-[12.5px]">
          <span className="text-xs font-medium text-muted-foreground">Suggested: </span>
          <Markdown className="inline [&>p]:inline">{finding.suggestion}</Markdown>
        </div>
      )}
      {actions && <FindingButtons finding={finding} actions={actions} target={target} />}
    </li>
  );
});

function FindingButtons({ finding, actions, target }: {
  finding: FindingView;
  actions: FindingActions;
  target?: TaskDepView;
}) {
  const { task, run, create } = actions;
  const dismissing = useActionPending(task.id, 'dismiss-finding');
  const restoring = useActionPending(task.id, 'restore-finding');
  const { openTask } = useBoardControls();
  return (
    <>
      {finding.status === 'open' && task.stage !== 'discarded' && (
        <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">
          <Button size="xs" variant="secondary" disabled={dismissing} onClick={() => create(finding)}>
            <ListPlus /> Create task
          </Button>
          <Button size="xs" variant="ghost" disabled={dismissing}
            onClick={() => void run(task, 'dismiss-finding', { findingId: finding.id }, { noOptimistic: true })}>
            {dismissing ? <Spinner className="size-3" /> : <X />} Dismiss
          </Button>
        </div>
      )}
      {finding.status === 'deferred' && target && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
          <button type="button" className="min-w-0 flex-1 truncate text-left font-medium text-primary hover:underline"
            onClick={() => openTask(target, 'overview')} title={target.title}>
            Deferred to #{target.number} · {target.title}
          </button>
          <Badge>{stageLabel(target.stage)}</Badge>
          {target.stage === 'discarded' && (
            <Button size="xs" variant="secondary" disabled={restoring}
              onClick={() => void run(task, 'restore-finding', { findingId: finding.id }, { noOptimistic: true })}>
              Return to Active
            </Button>
          )}
        </div>
      )}
    </>
  );
}

const FindingHistory = memo(function FindingHistory({ taskId, history, focused }: {
  taskId: string;
  history: string[];
  focused: string | null;
}) {
  const target = focused ? history.indexOf(focused) : -1;
  const [open, setOpen] = useState(target >= 0);
  const [page, setPage] = useState(() => Math.max(0, Math.floor(target / FINDING_HISTORY_PAGE_SIZE)));
  const pages = Math.ceil(history.length / FINDING_HISTORY_PAGE_SIZE);
  const current = Math.min(page, pages - 1);
  const query = useFindingHistory(taskId, current, open);
  return (
    <details className="mt-3" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-xs text-muted-foreground">Addressed and dismissed · {history.length}</summary>
      {open && (
        <>
          {pages > 1 && (
            <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
              <Button variant="ghost" size="xs" disabled={current === 0} onClick={() => setPage(current - 1)}>Previous</Button>
              <span className="tabular">Page {current + 1} of {pages}</span>
              <Button variant="ghost" size="xs" disabled={current === pages - 1} onClick={() => setPage(current + 1)}>Next</Button>
            </div>
          )}
          {query.isLoading && <Skeleton variant="static" className="mt-2 h-20" />}
          {query.isError && (
            <p className="flex items-center gap-2 text-xs text-destructive">
              Could not load findings. <Button variant="secondary" size="xs" onClick={() => void query.refetch()}>Retry</Button>
            </p>
          )}
          <ul className="mt-2 grid gap-1.5">
            {query.data?.map((f) => (
              <FindingCard key={f.id} finding={f} focused={focused === f.id} />
            ))}
          </ul>
        </>
      )}
    </details>
  );
});

function FindingsSection({ task, detail, run, focused }: {
  task: TaskView; detail: TaskDrawerView; run: Run; focused: string | null;
}) {
  const tasks = useTaskDirectory();
  const [hidden, setHidden] = useState<Set<Severity>>(() => new Set());
  const [create, setCreate] = useState<FindingView | null>(null);
  const actions = useMemo(() => ({ task, run, create: setCreate }), [task, run]);
  const history = detail.historyIds;
  const { all, active, deferred } = useMemo(() => {
    const all = detail.findingsList;
    return {
      all,
      active: all.filter((f) => f.status === 'open'),
      deferred: all.filter((f) => f.status === 'deferred'),
    };
  }, [detail.findingsList]);
  const targets = useMemo(() => {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const out = new Map<string, TaskDepView>();
    for (const link of detail.links) {
      const finding = link.snapshot.finding;
      const target = byId.get(link.target.id);
      if (!link.retiredAt && finding && target) out.set(finding.id, target);
    }
    return out;
  }, [detail.links, tasks]);
  // A deep link selects its destination once. Later dismiss/defer updates
  // should leave the user in the list they are working through.
  const [list, setList] = useState(() => deferred.some((f) => f.id === focused) ? 'deferred' : 'active');
  const [historyFocus] = useState(() => focused && history.includes(focused) ? focused : null);
  const findings = list === 'active' ? active : deferred;
  const card = (f: FindingView) => (
    <FindingCard key={f.id} finding={f} actions={actions} focused={focused === f.id} target={targets.get(f.id)} />
  );

  const counts = useMemo(() => {
    const c: Record<Severity, number> = { blocker: 0, major: 0, minor: 0, nit: 0 };
    for (const f of findings) c[f.severity]++;
    return c;
  }, [findings]);

  const groups = useMemo(() => {
    const visible = findings
      .filter((f) => !hidden.has(f.severity))
      .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.round - a.round);
    return SEVERITIES.map((s) => ({ severity: s, items: visible.filter((f) => f.severity === s) })).filter(
      (g) => g.items.length > 0,
    );
  }, [findings, hidden]);

  const total = all.length + history.length;
  const reviewed = task.reviewRound > 0 || total > 0;

  return (
    <section>
      <SectionTitle
        action={
          task.stageReason && ['ai_passed', 'ai_unresolved', 'review_failed', 'ai_review_skipped', 'instructions_changed', 'deferred_blockers'].includes(task.stageReason) ? (
            <Badge
              variant={
                task.stageReason === 'ai_passed' ? 'success' : task.stageReason === 'ai_review_skipped' ? 'default' : 'warning'
              }
            >
              {task.stageReason === 'instructions_changed' ? 'Before edits' : reasonLabel(task.stageReason)}
            </Badge>
          ) : undefined
        }
      >
        {task.stageReason === 'instructions_changed' ? 'Previous AI findings' : 'AI findings'}
      </SectionTitle>
      {task.stage === 'ai_review' && !total ? (
        <p className="text-[13px] text-muted-foreground">AI review is in progress.</p>
      ) : !reviewed ? (
        <p className="text-[13px] text-muted-foreground">No AI review yet.</p>
      ) : total === 0 ? (
        <p className="text-[13px] text-muted-foreground">
          {task.stageReason === 'instructions_changed' ? 'The updated instructions have not been reviewed.' : 'The reviewer reported no findings.'}
        </p>
      ) : (
        <>
          <Tabs value={list} onValueChange={(v) => { setList(v); setHidden(new Set()); }}>
            <TabsList className="mb-2.5">
              <TabsTrigger value="active">Active <span className="font-mono text-xs">{active.length}</span></TabsTrigger>
              <TabsTrigger value="deferred">Deferred <span className="font-mono text-xs">{deferred.length}</span></TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="mb-2.5 flex flex-wrap items-center gap-1">
            {SEVERITIES.map((s) => {
              const on = !hidden.has(s);
              return (
                <button
                  key={s}
                  type="button"
                  disabled={counts[s] === 0}
                  onClick={() =>
                    setHidden((h) => {
                      const next = new Set(h);
                      if (next.has(s)) next.delete(s);
                      else next.add(s);
                      return next;
                    })
                  }
                  className={cn(
                    'inline-flex h-6 items-center gap-1 rounded-md border px-2 text-xs transition-colors disabled:opacity-40',
                    on && counts[s] > 0 ? SEVERITY_STYLE[s] : 'border-border text-muted-foreground',
                  )}
                  aria-pressed={on}
                >
                  {s}
                  <span className="font-mono text-[10.5px] tabular">{counts[s]}</span>
                </button>
              );
            })}
          </div>
          {groups.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">
              {findings.length ? 'No findings match the filter.' : list === 'active' ? 'No active findings.' : 'No deferred findings.'}
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              {groups.map((g) => (
                <ul key={g.severity} className="flex flex-col gap-1.5">
                  {g.items.map(card)}
                </ul>
              ))}
            </div>
          )}
          {history.length > 0 && (
            <FindingHistory taskId={task.id} history={history} focused={historyFocus} />
          )}
        </>
      )}
      {create && (
        <Suspense fallback={<Spinner className="mt-2" />}>
          <FindingDialog task={task} finding={create} close={() => setCreate(null)} />
        </Suspense>
      )}
    </section>
  );
}

export const ReviewTab = memo(function ReviewTab({
  task,
  detail,
  refreshing,
  board,
  run,
}: {
  task: TaskView;
  detail: TaskDrawerView | null;
  refreshing: boolean;
  board: TaskBoardView;
  run: Run;
}) {
  const [params] = useSearchParams();
  const focused = params.get('finding');
  // A closed drawer may have stale data while the first read is in flight.
  // Resolve this URL once against the current list. A later mutation must
  // not remount the list or take over the user's scroll position.
  const [resolvedFocus, setResolvedFocus] = useState<string | null>(null);
  const waitingForFocus = focused && resolvedFocus !== focused && refreshing;
  useEffect(() => {
    if (detail && !refreshing && resolvedFocus !== focused) setResolvedFocus(focused);
  }, [detail, refreshing, focused, resolvedFocus]);
  return (
    <div className="flex flex-col gap-7">
      <DesignSection task={task} detail={detail} />
      <GlanceSection task={task} detail={detail} />
      <SavedInstructions task={task} reviewOnly />
      <FindingCheckPanel task={task} detail={detail} />
      <ResultSection task={task} detail={detail} />
      {detail && !waitingForFocus
        ? <FindingsSection key={focused ?? task.id} focused={focused} task={task} detail={detail} run={run} />
        : <Skeleton variant="static" className="h-12" />}
      <section>
        <SectionTitle>Changes</SectionTitle>
        <DiffViewer taskId={task.id} branch={task.branch} enabled={hasTaskDiff(task)} />
      </section>
      {task.stage === 'human_review' && (
        <section>
          <SectionTitle>Decide</SectionTitle>
          <StageActions task={task} board={board} run={run} expanded />
        </section>
      )}
    </div>
  );
});
