import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CATEGORIES, COMPLEXITIES, FindingDraft, PRIORITIES, type ContextLink, type FindingDecision,
  type FindingDraftView, type FindingView, type TaskView,
} from '@t3-orchestra/shared';
import { Sparkles } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { applyTask } from '@/api/cache';
import { api, errorMessage, isApiError } from '@/api/client';
import { useBoardControls, useTaskDirectory } from '@/components/board/BoardContext';
import { ContextPicker, taskOptions } from '@/components/ContextPicker';
import { DepsPicker } from '@/components/DepsPicker';
import { Field } from '@/components/fields';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { stageLabel } from '@/lib/stage';
import { splitLines, splitList } from '@/lib/utils';

interface Props {
  task: TaskView;
  finding: FindingView;
  close: () => void;
}

const pending = (a: FindingDraftView['analysis']) => a?.status === 'running' || a?.status === 'waiting';
const options = <T extends string>(values: readonly T[]) => values.map((value) => ({ value, label: value }));
const fields = (d: FindingDraft) => ({ ...d, acceptanceCriteria: d.acceptanceCriteria.join('\n'), touches: d.touches.join(', ') });

/** The GET never starts a model. A slow or unavailable assistant leaves the local form usable. */
export function FindingDialog({ task, finding, close }: Props) {
  const { board, openTask } = useBoardControls();
  const qc = useQueryClient();
  const queryKey = ['finding-draft', task.id, finding.id, board.findingsAssistant] as const;
  const query = useQuery({
    queryKey, queryFn: () => api.findingDraft(task.id, finding.id), retry: false, gcTime: 0, refetchOnMount: 'always',
    refetchInterval: (q) => pending(q.state.data?.analysis ?? null) ? 1500 : false,
  });
  const analyze = useMutation({
    mutationFn: () => api.analyzeFinding(task.id, finding.id),
    onSuccess: (data) => qc.setQueryData(queryKey, data),
  });
  const attempted = useRef(false);
  useEffect(() => {
    if (attempted.current || !board.findingsAssistant?.enabled || !query.data || query.data.analysis || query.isFetching) return;
    attempted.current = true;
    analyze.mutate();
  }, [board.findingsAssistant?.enabled, query.data, query.isFetching, analyze.mutate]);

  const commit = useMutation({
    mutationFn: (decision: FindingDecision) => api.deferFinding(task.id, finding.id, decision),
    onSuccess: ({ source, target }, decision) => {
      applyTask(qc, source);
      applyTask(qc, target);
      const message = decision.action === 'link' ? 'Linked to #' + target.number : 'Created #' + target.number + ' in Backlog';
      toast.success(message, { description: target.title, action: { label: 'Open', onClick: () => openTask(target, 'overview') } });
      close();
    },
    onError: (e) => {
      if (isApiError(e) && e.status === 409) void query.refetch();
    },
  });
  const analysis = query.data?.analysis ?? null;
  const analysisError = analyze.error ? errorMessage(analyze.error)
    : analysis?.status === 'failed' ? analysis.error || 'No valid proposal was returned.'
    : analyze.isSuccess && !analysis && board.findingsAssistant?.enabled ? 'The inputs changed. Retry to refresh suggestions.' : null;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !commit.isPending) close(); }}>
      <DialogContent className="max-w-2xl grid-cols-[minmax(0,1fr)]" showClose={!commit.isPending}>
        <DialogHeader>
          <DialogTitle>Create task from AI finding</DialogTitle>
          <DialogDescription className="break-words">
            #{task.number} · Review {finding.round} · {finding.severity} · {finding.title}
          </DialogDescription>
        </DialogHeader>
        {query.isPending && <Spinner className="size-4" />}
        {query.isError && (
          <div className="flex items-center justify-between gap-3 text-xs text-warning">
            {errorMessage(query.error)}
            <Button variant="secondary" size="xs" onClick={() => void query.refetch()}>Refresh</Button>
          </div>
        )}
        {query.data && (
          <DecisionForm task={task} data={query.data} close={close} submit={commit.mutate} saving={commit.isPending}
            error={commit.error ? errorMessage(commit.error) : null} busy={analyze.isPending || pending(analysis)}
            analysisError={analysisError} retry={analyze.mutate} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function DecisionForm({ task, data, close, submit, saving, error, busy, analysisError, retry }: {
  task: TaskView; data: FindingDraftView; close: () => void; submit: (decision: FindingDecision) => void;
  saving: boolean; error: string | null; busy: boolean; analysisError: string | null; retry: () => void;
}) {
  const { board } = useBoardControls();
  const tasks = useTaskDirectory();
  // Never replace user edits on a refetch or a late model response.
  const [draft, setDraft] = useState(() => fields(data.draft));
  const [mode, setMode] = useState('create');
  const [targetId, setTargetId] = useState('');
  const [regressionOf, setRegressionOf] = useState('');
  const [contextLinks, setContextLinks] = useState<ContextLink[]>([]);
  const [dependsOnSource, setDependsOnSource] = useState(false);
  const [separate, setSeparate] = useState(false);
  const { analysis, candidates } = data;
  const result = analysis?.result;
  const others = tasks.filter((t) => t.id !== task.id && t.stage !== 'discarded');
  const available = others.filter((t) => t.stage !== 'done' && !t.prUrl && t.stageReason !== 'pr_opened' && t.stageReason !== 'design_options');
  const done = others.filter((t) => t.stage === 'done');
  const target = available.find((t) => t.id === targetId);
  const previous = done.find((t) => t.id === regressionOf);
  const related = result?.classification === 'related' && others.find((t) => t.id === result.candidateTaskId);
  const matches = candidates.filter((c) => c.stage !== 'done' && (c.exact ||
    (result?.classification === 'duplicate' && result.candidateTaskId === c.id)));
  const parsed = FindingDraft.safeParse({ ...draft, acceptanceCriteria: splitLines(draft.acceptanceCriteria), touches: splitList(draft.touches) });
  const canSave = !saving && (mode === 'link' ? !!target : parsed.success && (!matches.length || separate) && (!regressionOf || previous));
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    if (mode === 'link' && target) submit({ action: 'link', taskId: target.id });
    else if (parsed.success) submit({ action: 'create', draft: parsed.data, createSeparately: separate,
      dependsOnSource, regressionOf: previous?.id, contextLinks });
  };
  return (
    <form onSubmit={save} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3.5">
      {(busy || analysisError || result) && (
        <section aria-live="polite" className="grid gap-2 rounded-md border border-border bg-surface p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2 font-medium">
            <Sparkles className="size-3.5 text-primary" /> AI Findings Assistant
            {busy && <><Spinner className="size-3" /> {analysis?.status === 'waiting' ? 'Waiting in T3' : 'Analyzing…'}</>}
            {analysis?.threadLink && <a className="ml-auto text-primary hover:underline" href={analysis.threadLink} target="_blank" rel="noreferrer">Open in T3</a>}
          </div>
          {analysisError && !busy && <div className="flex items-center gap-2">
            <p className="grow break-words text-muted-foreground">Local draft available. {analysisError}</p>
            <Button size="xs" variant="secondary" onClick={retry}>Retry</Button>
          </div>}
          {result && (
            <>
              <p className="break-words">
                <strong className="capitalize">{result.classification.replaceAll('_', ' ')}</strong>
                {result.candidateTaskId && ' · #' + candidates.find((c) => c.id === result.candidateTaskId)?.number}
                {' · '}{result.rationale}
              </p>
              {related && mode === 'create' && !contextLinks.some((link) => link.taskId === related.id) && (
                <Button className="justify-self-start" variant="secondary" size="xs" disabled={contextLinks.length >= 20}
                  onClick={() => setContextLinks([...contextLinks, { taskId: related.id, note: '' }])}>
                  Add #{related.number} as context
                </Button>
              )}
              {result.draft && mode === 'create' && (
                <details>
                  <summary className="cursor-pointer text-primary">Review proposed draft</summary>
                  <div className="mt-2 grid gap-2 break-words">
                    <strong>{result.draft.title}</strong>
                    <p className="whitespace-pre-wrap">{result.draft.description}</p>
                    <ul className="list-disc pl-4">{result.draft.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}</ul>
                    <p>{[result.draft.category, result.draft.complexity, result.draft.priority, ...result.draft.touches].join(' · ')}</p>
                    <Button size="xs" className="justify-self-start" onClick={() => setDraft(fields(result.draft!))}>
                      Replace form with AI draft
                    </Button>
                  </div>
                </details>
              )}
            </>
          )}
        </section>
      )}
      {candidates.length > 0 && (
        <div className="grid gap-1.5">
          <h3 className="text-xs font-medium">Similar tasks</h3>
          <div className="max-h-40 overflow-y-auto rounded-md border border-border divide-y divide-border scrollbar-thin">
            {candidates.map((c) => {
              const live = others.find((t) => t.id === c.id);
              const closed = live?.stage === 'done';
              return (
                <div key={c.id} className="flex items-center gap-2 p-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <a title="Open in a new tab" className="block w-full truncate text-left font-medium hover:underline"
                      href={'/b/' + board.slug + '/t/' + c.number} target="_blank" rel="noreferrer">#{c.number} {live?.title ?? c.title}</a>
                    <p className="text-muted-foreground">{stageLabel(live?.stage ?? c.stage)} · {c.reason}
                      {c.id === result?.candidateTaskId && ' · Assistant match'}</p>
                  </div>
                  <Button size="xs" variant="secondary" disabled={!live || (!closed && !available.includes(live))}
                    onClick={() => {
                      if (closed) { setRegressionOf(c.id); setMode('create'); }
                      else { setTargetId(c.id); setMode('link'); }
                    }}>{closed ? 'Mark as regression' : 'Select task'}</Button>
                </div>
              );
            })}
          </div>
        </div>
      )}
      <Tabs value={mode} onValueChange={setMode}>
        <TabsList>
          <TabsTrigger value="create">New in Backlog</TabsTrigger>
          <TabsTrigger value="link">Link existing</TabsTrigger>
        </TabsList>
      </Tabs>
      {mode === 'link' ? (
        <Field label="Open task" hint="The finding moves to Deferred and the selected task must check it before proceeding.">
          <DepsPicker single options={taskOptions(available)} placeholder="Choose task"
            value={target ? [target.id] : []} onChange={(ids) => setTargetId(ids[0] ?? '')} />
          {target && <p className="text-xs">{target.title} · {stageLabel(target.stage)}</p>}
        </Field>
      ) : (
        <>
          <Field label="Title" htmlFor="finding-title">
            <Input id="finding-title" required maxLength={120} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
          </Field>
          <Field label="Description" htmlFor="finding-description">
            <Textarea id="finding-description" rows={5} required maxLength={32000} value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
          </Field>
          <Field label="Acceptance criteria" htmlFor="finding-criteria" hint="One per line.">
            <Textarea id="finding-criteria" rows={3} value={draft.acceptanceCriteria}
              onChange={(e) => setDraft({ ...draft, acceptanceCriteria: e.target.value })} />
          </Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Category"><Select value={draft.category} options={options(CATEGORIES)} onValueChange={(category) => setDraft({ ...draft, category })} /></Field>
            <Field label="Complexity"><Select value={draft.complexity} options={options(COMPLEXITIES)} onValueChange={(complexity) => setDraft({ ...draft, complexity })} /></Field>
            <Field label="Priority"><Select value={draft.priority} options={options(PRIORITIES)} onValueChange={(priority) => setDraft({ ...draft, priority })} /></Field>
          </div>
          <Field label="Touches" htmlFor="finding-touches" hint="Paths or areas, comma separated.">
            <Input id="finding-touches" value={draft.touches} onChange={(e) => setDraft({ ...draft, touches: e.target.value })} />
          </Field>
          <label className="flex items-center gap-2 text-[13px]">
            <input type="checkbox" className="accent-primary" checked={dependsOnSource} onChange={(e) => setDependsOnSource(e.target.checked)} />
            Wait for #{task.number} to be Done before auto-run
          </label>
          {done.length > 0 && (
            <Field label="Possible regression of (optional)">
              <DepsPicker single options={taskOptions(done)} value={regressionOf ? [regressionOf] : []}
                placeholder="Choose completed task" onChange={(ids) => setRegressionOf(ids[0] ?? '')} />
              {previous && <p className="text-xs">{previous.title}</p>}
            </Field>
          )}
          <ContextPicker tasks={others} value={contextLinks} onChange={setContextLinks} />
          {matches.length > 0 && (
            <label className="flex items-center gap-2 text-[13px] text-warning">
              <input type="checkbox" className="accent-primary" checked={separate} onChange={(e) => setSeparate(e.target.checked)} />
              Create separately despite a match with {matches.map((m) => '#' + m.number).join(', ')}
            </label>
          )}
          {!parsed.success && <p className="text-xs text-warning">Check {String(parsed.error.issues[0]?.path[0])} · {parsed.error.issues[0]?.message}</p>}
        </>
      )}
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
      <DialogFooter className="sticky -bottom-5 border-t border-border bg-popover py-3">
        <Button variant="ghost" disabled={saving} onClick={close}>Cancel</Button>
        <Button type="submit" disabled={!canSave}>{saving && <Spinner className="size-3" />}{mode === 'link' ? 'Link and defer' : 'Create in Backlog'}</Button>
      </DialogFooter>
    </form>
  );
}
