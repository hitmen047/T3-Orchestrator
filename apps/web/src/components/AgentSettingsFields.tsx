import {
  MAX_SUBAGENT_ROLES,
  CatalogId,
  MAX_SUBAGENTS,
  PROVIDER_DEFAULT,
  affectsThreadSelection,
  checkAgent,
  continuationChanges,
  continuationIssue,
  resolveAgentSettings,
  resolveSubagents,
  subagentIssue,
  type AgentSettings,
  type BoardSettings,
  type ResolvedAgent,
  type ResolvedSubagents,
  type SettingSource,
  type SubagentMode,
  type T3ModelCatalogView,
  type TaskDetailView,
  type TaskView,
} from '@t3-orchestra/shared';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { useId, useState } from 'react';
import { useAgentModels } from '@/api/settings';
import { ClassicExecutorPicker } from '@/components/ClassicExecutorPicker';
import { Field } from '@/components/fields';
import { providerLabel } from '@/components/ModelSelect';
import { BackgroundModeCheckbox } from '@/components/tasks/BackgroundModeCheckbox';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, type SelectOption } from '@/components/ui/select';
import { cn } from '@/lib/utils';

type Task = Pick<TaskView, 'agentSettings' | 'complexity' | 'providerOverride' | 'modelOverride' | 'skipAiReview'>
  & Partial<Pick<TaskDetailView, 'threadId' | 'runs' | 'stage' | 'pendingAgentReset'>>;
type Edit = (patch: AgentSettings) => void;

const INHERIT = '$inherit';
const SOURCE = { board: 'Board', task: 'Task', default: 'Default' };
const MODES: Record<SubagentMode, string> = {
  default: 'No instructions',
  'ask-off': 'Ask for no subagents · advisory',
  instruction: 'Agent instruction · advisory',
  off: 'Off · unavailable',
  managed: 'Managed by T3 · unavailable',
};

function hint(source: SettingSource, effective: string) {
  return <span className="block text-[11px] leading-tight [overflow-wrap:anywhere]">{SOURCE[source]} · {effective}</span>;
}

/** Keep removed accounts and unsupported levels visible until the user replaces or resets them. */
function Choice({ label, value, onChange, options, inherited, effective, source, disabled, unknownLabel = 'unavailable' }: {
  label: string;
  value: string | null | undefined;
  onChange: (value: string | null) => void;
  options: SelectOption<string>[];
  inherited: string;
  effective: string;
  source: SettingSource;
  disabled?: boolean;
  unknownLabel?: string;
}) {
  const id = useId();
  const all = [{ value: INHERIT, label: inherited }, ...options];
  if (value && !all.some((o) => o.value === value)) {
    all.push({ value, label: value === PROVIDER_DEFAULT ? inherited : `${value} · ${unknownLabel}`, disabled: true });
  }
  return (
    <Field label={label} htmlFor={id} hint={hint(source, effective)} className="min-w-0 gap-1">
      <Select
        id={id}
        size="sm"
        value={value ?? INHERIT}
        disabled={disabled}
        onValueChange={(v) => onChange(v === INHERIT ? null : v)}
        options={all}
      />
    </Field>
  );
}

function RoleFields({ agent, raw, catalog, task, configure, disabled, onChange }: {
  agent: ResolvedAgent;
  raw: AgentSettings;
  catalog?: T3ModelCatalogView;
  task: boolean;
  configure: boolean | 'either';
  disabled?: boolean;
  onChange: Edit;
}) {
  const prefix = agent.role === 'task' ? 'executor' : agent.role === 'review' ? 'reviewer' : 'subagent';
  const provider = `${prefix}Provider` as const;
  const model = `${prefix}Model` as const;
  const effort = `${prefix}Effort` as const;
  const advisory = agent.role === 'subagent';
  const shared = !advisory && !task;
  const inherited = task ? 'Board default' : 'Shared default';
  // Even when effort is stale the user needs the current account/model to repair it.
  const pair = checkAgent({ ...agent, legacy: false, effort: null }, catalog, 'instruction');
  const account = catalog?.providers.find((p) => p.id === (pair.provider ?? catalog.defaultProvider));
  const entry = account?.models.find((m) => m.slug === pair.model);
  const providerDefault = { value: PROVIDER_DEFAULT, label: 'Provider default' };
  const available = advisory || (configure !== false && catalog?.capabilities?.configureOptions) ||
    (configure !== true && catalog?.capabilities?.startOptions);
  const choices = available && account?.status === 'ready' && !entry?.unavailable ? entry?.effort?.values : undefined;
  const noProvider = advisory ? 'No preference' : 'Project default';
  const defaultProvider = { value: PROVIDER_DEFAULT, label: noProvider };
  const options = (option: SelectOption<string>) => task || shared ? [option] : [];
  const title = agent.role === 'task' ? 'Executor' : agent.role === 'review' ? 'Reviewer' : 'Subagent';
  const unknownLabel = agent.legacy ? 'saved' : !catalog ? 'unverified' : 'unavailable';
  return (
    <div role="group" aria-label={title} className="grid min-w-0 gap-2 @min-[28rem]:grid-cols-3">
      <Choice
        label="Provider / account"
        value={raw[provider]}
        unknownLabel={unknownLabel}
        onChange={(v) => onChange({ [provider]: v })}
        disabled={disabled}
        inherited={task || shared ? inherited : noProvider}
        options={[
          ...options(defaultProvider),
          ...(catalog?.providers ?? []).map((p) => ({
            value: p.id,
            label: providerLabel(p),
            disabled: p.status !== 'ready',
          })),
        ]}
        effective={pair.provider ?? noProvider}
        source={agent.sources.provider}
      />
      <Choice
        label="Model"
        value={raw[model]}
        unknownLabel={unknownLabel}
        onChange={(v) => onChange({ [model]: v })}
        disabled={disabled}
        inherited={task || shared ? inherited : providerDefault.label}
        options={[
          ...options(providerDefault),
          ...(account?.models ?? []).filter((m) => !m.hidden || m.slug === pair.model).map((m) => ({
            value: m.slug,
            label: m.unavailable ? `${m.name} · unavailable` : m.name,
            disabled: m.unavailable || account?.status !== 'ready',
          })),
        ]}
        effective={pair.model ?? (pair.provider ? providerDefault.label : noProvider)}
        source={agent.sources.model}
      />
      <Choice
        label="Reasoning effort"
        value={raw[effort]}
        unknownLabel={unknownLabel}
        onChange={(v) => onChange({ [effort]: v })}
        disabled={disabled}
        inherited={task ? inherited : providerDefault.label}
        options={[
          ...(task ? [providerDefault] : []),
          ...(choices ?? []).map((v) => ({ value: v, label: v })),
        ]}
        effective={agent.effort ?? providerDefault.label}
        source={agent.sources.effort}
      />
      {!disabled && catalog && !choices?.length && (
        <p className="col-span-full text-xs text-muted-foreground">
          {!available ? 'This CLI has no confirmed effort flag for this action.'
            : pair.model ? 'T3 lists no reasoning levels for this selection.'
            : 'Select an account and model to see supported reasoning levels.'}
        </p>
      )}
    </div>
  );
}

function SubagentFields({ agent, raw, task, catalog, onChange }: {
  agent: ResolvedSubagents;
  raw: AgentSettings;
  task: boolean;
  catalog?: T3ModelCatalogView;
  onChange: Edit;
}) {
  const id = useId();
  const instruction = agent.mode === 'instruction';
  const board = 'Board default';
  return (
    <section aria-label="Subagents" className="grid min-w-0 gap-2">
      <h4 className="text-xs font-semibold">Subagents</h4>
      <div className={cn('grid gap-2', instruction && '@min-[28rem]:grid-cols-[2fr_1fr]')}>
        <Choice
          label="Subagent mode"
          value={raw.subagentMode}
          onChange={(v) => onChange({ subagentMode: v as SubagentMode | null })}
          inherited={task ? board : 'No instructions'}
          options={Object.entries(MODES).filter(([key]) => task || key !== 'default' || raw.subagentMode === key).map(([value, label]) => ({
            value, label: value === 'default' ? 'Default · no instructions' : label, disabled: value === 'off' || value === 'managed',
          }))}
          source={agent.modeSource}
          effective={MODES[agent.mode]}
        />
        {instruction && (
          <Choice
            label="Max subagents"
            value={raw.maxSubagents?.toString()}
            onChange={(v) => onChange({ maxSubagents: v === PROVIDER_DEFAULT || v == null ? v : Number(v) })}
            inherited={task ? board : 'No count requested'}
            options={[
              ...(task ? [{ value: PROVIDER_DEFAULT, label: 'No count requested' }] : []),
              ...Array.from({ length: MAX_SUBAGENTS }, (_, i) => ({ value: String(i + 1), label: String(i + 1) })),
            ]}
            effective={agent.maxSubagents == null ? 'No count requested' : `${agent.maxSubagents} total`}
            source={agent.maxSource}
          />
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        Orchestra cannot disable or limit native subagents or T3 delegation. Parallel limits cards. AI review is separate.
      </p>
      {instruction && (
        <>
          <p className="text-xs text-warning">
            Advisory only. The executor gets a text request for a total per turn. T3 does not guarantee the count, account or model.
          </p>
          <RoleFields agent={agent} raw={raw} catalog={catalog} task={task} configure={false} onChange={onChange} />
          <Field
            htmlFor={id}
            label="Roles (optional)"
            hint={hint(agent.rolesSource, agent.roles || 'No roles requested')}
            className="min-w-0 gap-1"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Input
                id={id}
                className="h-7 min-w-32 flex-1 text-xs"
                value={raw.subagentRoles ?? ''}
                maxLength={MAX_SUBAGENT_ROLES}
                placeholder={task && raw.subagentRoles == null ? board : 'e.g. tests, accessibility'}
                onChange={(e) => onChange({ subagentRoles: e.target.value })}
              />
              {task && (
                <>
                  <Button size="xs" variant="ghost" disabled={raw.subagentRoles === ''} onClick={() => onChange({ subagentRoles: '' })}>
                    No roles
                  </Button>
                  <Button size="xs" variant="ghost" disabled={raw.subagentRoles == null} onClick={() => onChange({ subagentRoles: null })}>
                    {board}
                  </Button>
                </>
              )}
            </div>
          </Field>
        </>
      )}
      {agent.mode === 'ask-off' && (
        <p className="text-xs text-warning">Advisory only. The prompt asks the executor to work alone. T3 does not enforce this.</p>
      )}
    </section>
  );
}

/** Old task overrides still appear as editable choices. Only the fields edited here go in a PATCH. */
export function taskAgentChoices(task: Task): AgentSettings {
  return {
    executorProvider: task.providerOverride,
    executorModel: task.modelOverride,
    skipAiReview: task.skipAiReview ? true : undefined,
    ...task.agentSettings,
    backgroundMode: task.agentSettings?.backgroundMode || undefined,
  };
}

/** Compare only edited keys. Missing keys stay untouched when an SSE update arrives during editing. */
export function agentPatch(base: AgentSettings | null | undefined, draft: AgentSettings): AgentSettings {
  return Object.fromEntries(Object.entries(draft).filter(([key, value]) =>
    (value ?? null) !== (base?.[key as keyof AgentSettings] ?? null),
  ));
}

/** Shared by board defaults, New task and the drawer. Every edit remains local until its form saves. */
export function AgentSettingsFields({ board, task, onChange, disabled, classic = false, onClassicChange }: {
  board: BoardSettings;
  task?: Task;
  onChange: Edit;
  disabled?: boolean;
  classic?: boolean;
  onClassicChange?: (enabled: boolean) => void;
}) {
  const [search, setSearch] = useState('');
  const [term, setTerm] = useState('');
  const raw: AgentSettings = task ? taskAgentChoices(task) : board.agentSettings ?? {};
  const executor = resolveAgentSettings(board, classic ? {
    providerOverride: raw.executorProvider, modelOverride: raw.executorModel,
  } : task ?? null, 'task');
  const showClassic = onClassicChange && task && (classic ||
    (!task.threadId && executor.legacy && resolveAgentSettings(board, null, 'task').legacy));
  const reviewer = resolveAgentSettings(board, task ?? null, 'review');
  const subs = resolveSubagents(board, task ?? null);
  const { query, refresh, models } = useAgentModels([executor.model, reviewer.model, subs.model, search]);
  const unavailable = query.isError || (refresh.isError && refresh.submittedAt >= query.dataUpdatedAt);
  const catalog = unavailable ? undefined : query.data;
  const searching = query.isFetching || refresh.isPending;
  const canSearch = !searching && (!term.trim() || CatalogId.safeParse(term.trim()).success);
  const previous = task?.runs?.findLast((r) =>
    r.threadRole === 'task' && r.threadId === task.threadId && affectsThreadSelection(r.agentRun),
  )?.agentRun;
  const changes = task?.threadId ? continuationChanges(executor, previous, task.pendingAgentReset) : [];
  const configure = changes.length > 0;
  const keep = !!task?.threadId && !configure;
  const next = checkAgent(executor, catalog, keep ? 'instruction' : configure ? 'configure' : 'start');
  const nextError = classic || (executor.legacy && !configure) ? null : next.error ?? continuationIssue(executor, changes);
  const retry = task?.stage === 'failed' && task.threadId ? checkAgent(executor, catalog, 'start') : null;
  const disabledReview = !board.aiReview || !!raw.skipAiReview;
  const trivial = task?.complexity === 'trivial' && board.skipReviewForTrivial;
  const review = checkAgent(reviewer, catalog, 'start');
  const subError = subagentIssue(subs, catalog);
  const inactiveSubError = subs.mode !== 'instruction' && (raw.subagentProvider || raw.subagentModel || raw.subagentEffort)
    ? checkAgent(subs, catalog, 'instruction').error : null;
  const inactiveReviewError = disabledReview && (raw.reviewerProvider || raw.reviewerModel || raw.reviewerEffort) && review.error;
  return (
    <fieldset disabled={disabled} className="@container grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold">Executor</h4>
        <Button variant="ghost" size="xs" className="text-muted-foreground" disabled={searching} onClick={() => refresh.mutate(models)}>
          <RefreshCw className={cn(searching && 'animate-spin')} />
          Refresh T3 models
        </Button>
      </div>
      {unavailable && (
        <p role="alert" className="text-xs text-warning">
          The T3 MCP catalog is unavailable. Saved selections are kept. Reconnect and refresh to use advanced options.
          {executor.legacy && !configure && ' Classic selections still use the original launcher.'}
        </p>
      )}
      {(search || catalog?.providers.some((p) => p.omittedModels)) && (
        <div className="grid min-w-0 gap-1">
          <p className="text-xs text-muted-foreground">T3 returned a short list. Search by model name or ID to add more choices.</p>
          {search && !searching && catalog && !catalog.providers.some((p) => p.models.some((m) =>
            [m.slug, m.name].some((v) => v.toLowerCase().includes(search.toLowerCase())),
          )) && <p className="text-xs text-warning">No exact text match in the listed models. Try the model ID.</p>}
          <div className="flex min-w-0 items-center gap-1.5">
            <Input className="h-7 min-w-0" aria-label="Search T3 models" placeholder="Model name or ID" maxLength={200}
              value={term} onChange={(e) => setTerm(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                if (canSearch) setSearch(term.trim());
              }} />
            <Button size="xs" variant="outline" disabled={!canSearch} onClick={() => setSearch(term.trim())}>Search</Button>
            {search && <Button size="xs" variant="ghost" onClick={() => { setSearch(''); setTerm(''); }}>Clear</Button>}
          </div>
        </div>
      )}
      {classic ? (
        <ClassicExecutorPicker board={board} raw={raw} onChange={onChange} />
      ) : (
        <RoleFields agent={executor} raw={raw} catalog={catalog} task={!!task} configure={retry ? 'either' : !!task?.threadId} onChange={onChange} />
      )}
      {showClassic && (
        <Button size="xs" variant="link" className="justify-self-start px-0" onClick={() => onClassicChange(!classic)}>
          {classic ? 'Use agent settings' : 'Use classic picker for first turn'}
        </Button>
      )}
      <p className="text-xs text-muted-foreground">
        {keep ? 'Send keeps the current T3 thread settings, including manual choices.'
          : configure ? `Orchestra will check the thread and update ${changes.join(', ')} before the next message. If the account, model or other options conflict, check the thread in T3 first.`
          : 'Start and Auto-run use the saved selection on the first turn.'}
        {task?.stage === 'failed' && ' Retry fresh starts a new thread using the saved selection.'}
        {executor.legacy && !keep && !configure && !classic && !!executor.provider !== !!executor.model &&
          ' Orchestra resolves the missing part of this classic selection at launch.'}
        {next.effortKey && !keep && <> Effort sent as <code>{next.effortKey}={next.effort}</code>.</>}
      </p>
      {task && (
        <BackgroundModeCheckbox
          checked={raw.backgroundMode}
          disabled={disabled}
          onChange={(backgroundMode) => onChange({ backgroundMode })}
        />
      )}
      <details className="group min-w-0 border-t border-border pt-2">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-1.5 text-xs font-medium">
          <ChevronDown className="size-3.5 -rotate-90 group-open:rotate-0" />
          Advanced
          <span className="min-w-0 font-normal text-muted-foreground [overflow-wrap:anywhere]">
            Subagents · {MODES[subs.mode]} / AI review · {disabledReview ? 'Off' : trivial ? 'Skipped for trivial'
              : reviewer.model ?? (reviewer.provider ? 'Provider default' : 'Project default')}
          </span>
        </summary>
        <div className="mt-3 grid min-w-0 gap-3">
          <SubagentFields agent={subs} raw={raw} catalog={catalog} task={!!task} onChange={onChange} />
          <section aria-label="AI review" className="grid min-w-0 gap-2 border-t border-border pt-3">
            <h4 className="text-xs font-semibold">AI review</h4>
            {task && (
              <Choice
                label="Skip AI review"
                disabled={!board.aiReview}
                value={raw.skipAiReview?.toString()}
                onChange={(v) => onChange({ skipAiReview: v == null ? null : v === 'true' })}
                inherited="Board default"
                options={[{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]}
                source={!board.aiReview || trivial || raw.skipAiReview == null ? 'board' : 'task'}
                effective={!board.aiReview ? 'AI review is off' : raw.skipAiReview ? 'Skipped' : trivial ? 'Skipped for trivial tasks' : 'Review enabled'}
              />
            )}
            <RoleFields agent={reviewer} raw={raw} catalog={catalog} task={!!task} configure={false} disabled={disabledReview} onChange={onChange} />
            <p className="text-xs text-muted-foreground">
              {disabledReview ? 'AI review is off. Reviewer settings are kept.'
                : 'AI review starts its own thread. The executor handles fixes.'}
              {review.effortKey && !disabledReview && <> Effort sent as <code>{review.effortKey}={review.effort}</code>.</>}
            </p>
          </section>
        </div>
      </details>
      {!query.isPending && (
        <div aria-live="polite" className="grid gap-1 text-xs text-warning empty:hidden [overflow-wrap:anywhere]">
          {nextError && <p>{retry ? 'Resume' : 'Executor'} · {nextError}</p>}
          {retry?.error && <p>Retry fresh · {retry.error}</p>}
          {subError && <p>Subagents · {subError}</p>}
          {!disabledReview && !reviewer.legacy && review.error && <p>AI review · {review.error}</p>}
          {inactiveSubError && (
            <div>
              <p>Inactive subagent preferences · {inactiveSubError} Choose Agent instruction to edit them.</p>
              <Button size="xs" variant="outline" onClick={() => onChange({ subagentProvider: null, subagentModel: null, subagentEffort: null })}>
                Reset subagent selection
              </Button>
            </div>
          )}
          {inactiveReviewError && (
            <div>
              <p>Inactive reviewer preferences · {inactiveReviewError} Enable review to edit them.</p>
              <Button size="xs" variant="outline" onClick={() => onChange({ reviewerProvider: null, reviewerModel: null, reviewerEffort: null })}>
                Reset reviewer selection
              </Button>
            </div>
          )}
        </div>
      )}
    </fieldset>
  );
}
