import {
  AUTO_MODEL,
  PROVIDER_DEFAULT,
  affectsThreadSelection,
  checkAgent,
  continuationChanges,
  continuationIssue,
  isStrictMode,
  resolveAgentSettings,
  resolveSubagents,
  subagentModels,
  type AgentSettings,
  type BoardSettings,
  type ResolvedAgent,
  type SettingSource,
  type T3ModelCatalogView,
  type TaskDrawerView,
  type TaskView,
} from '@t3-orchestra/shared';
import { ChevronDown, Copy, RefreshCw } from 'lucide-react';
import { useId } from 'react';
import { toast } from 'sonner';
import { useAgentModels } from '@/api/settings';
import { MoreModels, pickerCatalog, useAccountModels } from '@/components/AccountModels';
import { ClassicExecutorPicker } from '@/components/ClassicExecutorPicker';
import { Field } from '@/components/fields';
import { providerLabel } from '@/components/ModelSelect';
import { SubagentFields } from '@/components/SubagentFields';
import { BackgroundModeCheckbox } from '@/components/tasks/BackgroundModeCheckbox';
import { Button } from '@/components/ui/button';
import { Select, type SelectOption } from '@/components/ui/select';
import { cn } from '@/lib/utils';

type Task = Pick<TaskView, 'agentSettings' | 'complexity' | 'providerOverride' | 'modelOverride' | 'skipAiReview'>
  & Partial<Pick<TaskDrawerView, 'threadId' | 'runs' | 'stage' | 'pendingAgentReset'>>;
type Edit = (patch: AgentSettings) => void;

const INHERIT = '$inherit';
const SOURCE = { board: 'Board', task: 'Task', default: 'Default' };

function StrictSetup({ setup }: { setup: NonNullable<NonNullable<T3ModelCatalogView['strict']>['setup']> }) {
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success('Copied');
    } catch {
      toast.error('Select the path and copy it manually.');
    }
  };
  return (
    <details className="min-w-0 rounded-md border border-border p-2 text-xs">
      <summary className="cursor-pointer font-medium">Connect Orchestra to T3 Code</summary>
      <div className="mt-2 grid gap-2 text-muted-foreground">
        {!setup.built && <p>Run <code>pnpm build</code> in the Orchestra folder first.</p>}
        <p>In T3 Code, open Settings → Providers → Add provider → Set up manually → Run a local command.
          Name it Orchestra Strict and enter these values without quotes.</p>
        {([['Command', setup.binary], ['Argument', setup.entry]] as const).map(([label, value]) => (
          <div key={label} className="flex min-w-0 items-center gap-2">
            <div className="min-w-0 flex-1">
              <p>{label}</p>
              <code className="select-all text-foreground [overflow-wrap:anywhere]">{value}</code>
            </div>
            <Button type="button" size="icon-xs" variant="ghost" aria-label={`Copy ACP ${label}`} onClick={() => copy(value)}>
              <Copy />
            </Button>
          </div>
        ))}
        <p>Wait for T3 to discover the model, then refresh T3 models above. Standard Codex and Claude Code logins
          are detected automatically. Additional profiles use <code>strict-agents.json</code>.</p>
      </div>
    </details>
  );
}
function hint(source: SettingSource, effective: string) {
  return <span className="block text-[11px] leading-tight [overflow-wrap:anywhere]">{SOURCE[source]} · {effective}</span>;
}

/** Keep removed accounts and unsupported levels visible until the user replaces or resets them. */
function Choice({ label, value, onChange, onOpenChange, options, inherited, effective, source, disabled, unknownLabel = 'unavailable' }: {
  label: string;
  value: string | null | undefined;
  onChange: (value: string | null) => void;
  onOpenChange?: (open: boolean) => void;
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
        onOpenChange={onOpenChange}
        onValueChange={(v) => onChange(v === INHERIT ? null : v)}
        options={all}
      />
    </Field>
  );
}

function RoleFields({ agent, raw, catalog, task, configure, strict, disabled, onChange }: {
  agent: ResolvedAgent;
  raw: AgentSettings;
  catalog?: T3ModelCatalogView;
  task: boolean;
  configure: boolean | 'either';
  strict: boolean;
  disabled?: boolean;
  onChange: Edit;
}) {
  const prefix = agent.role === 'task' ? 'executor' : 'reviewer';
  const provider = `${prefix}Provider` as const;
  const model = `${prefix}Model` as const;
  const effort = `${prefix}Effort` as const;
  const keys = { provider, model, effort };
  return (
    <AgentModelFields agent={agent} catalog={catalog} task={task} configure={configure} strict={strict} disabled={disabled}
      values={{ provider: raw[provider], model: raw[model], effort: raw[effort] }}
      onChange={(key, value) => onChange({ [keys[key]]: value })} />
  );
}

type SelectionKey = 'provider' | 'model' | 'effort';

/** Shared account, model and effort picker. The findings assistant has its own selection
 * and no parent role from which to inherit an override. */
export function AgentModelFields({ agent, values, catalog, task = false, configure = false, strict = false, disabled, onChange }: {
  agent: ResolvedAgent;
  values: Partial<Record<SelectionKey, string | null>>;
  catalog?: T3ModelCatalogView;
  task?: boolean;
  configure?: boolean | 'either';
  strict?: boolean;
  disabled?: boolean;
  onChange: (field: SelectionKey, value: string | null) => void;
}) {
  const independent = agent.role === 'findings';
  const inherited = task ? 'Board default' : 'Shared default';
  // Even when effort is stale the user needs the current account/model to repair it.
  const pair = strict ? agent : checkAgent({ ...agent, legacy: false, effort: null }, catalog, 'instruction');
  const account = catalog?.providers.find((p) => p.id === (pair.provider ?? catalog.defaultProvider));
  const list = useAccountModels(account);
  const entry = list.models.find((m) => m.slug === pair.model);
  const providerDefault = { value: PROVIDER_DEFAULT, label: 'Provider default' };
  const available = strict || (configure !== false && catalog?.capabilities?.configureOptions) ||
    (configure !== true && catalog?.capabilities?.startOptions);
  const choices = available && account?.status === 'ready' && !entry?.unavailable ? entry?.effort?.values : undefined;
  const noProvider = 'Project default';
  const title = independent ? 'AI findings assistant model' : agent.role === 'task' ? 'Executor' : 'Reviewer';
  const unknownLabel = !strict && agent.legacy ? 'saved' : !catalog ? 'unverified' : 'unavailable';
  const selectModel = (v: string | null) => onChange('model', v);
  return (
    <div role="group" aria-label={title} className="grid min-w-0 gap-2 @min-[28rem]:grid-cols-3">
      <Choice
        label="Provider / account"
        value={values.provider}
        unknownLabel={unknownLabel}
        onChange={(v) => onChange('provider', v)}
        disabled={disabled}
        inherited={independent ? noProvider : inherited}
        options={[
          ...(independent ? [] : [{ value: PROVIDER_DEFAULT, label: noProvider, disabled: strict }]),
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
        value={values.model}
        unknownLabel={unknownLabel}
        onChange={selectModel}
        onOpenChange={(open) => { if (open) list.expand(); }}
        disabled={disabled || (!account && !values.model && !agent.model)}
        inherited={independent ? (values.provider ? providerDefault.label : noProvider) : inherited}
        options={[
          ...(independent ? [] : [{ ...providerDefault, disabled: strict }]),
          ...list.models.filter((m) => !m.hidden || m.slug === pair.model).map((m) => ({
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
        value={values.effort}
        unknownLabel={unknownLabel}
        onChange={(v) => onChange('effort', v)}
        disabled={disabled || (!choices?.length && !values.effort && !agent.effort)}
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
          {!account ? 'Choose a provider / account to see its models.'
            : !entry ? 'Choose a model to see its reasoning levels.'
            : !available ? 'Could not verify reasoning support for this action. Refresh T3 models or check the CLI.'
            : 'T3 lists no reasoning levels for this model on this account.'}
        </p>
      )}
      {!disabled && list.canSearch && account && (
        <MoreModels key={account.id} account={account} list={list} onSelect={selectModel} />
      )}
    </div>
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
  return Object.fromEntries(Object.entries(draft).filter(([key, value]) => {
    const saved = base?.[key as keyof AgentSettings] ?? null;
    return Array.isArray(value) ? JSON.stringify(value) !== JSON.stringify(saved) : (value ?? null) !== saved;
  }));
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
  const raw: AgentSettings = task ? taskAgentChoices(task) : board.agentSettings ?? {};
  const subs = resolveSubagents(board, task ?? null);
  const reviewSubs = resolveSubagents(board, task ?? null, 'review');
  const strict = isStrictMode(subs.mode);
  const strictReview = isStrictMode(reviewSubs.mode);
  const executor = resolveAgentSettings(board, classic && !strict ? {
    providerOverride: raw.executorProvider, modelOverride: raw.executorModel,
  } : task ?? null, 'task');
  const showClassic = !strict && onClassicChange && task && (classic ||
    (!task.threadId && executor.legacy && resolveAgentSettings(board, null, 'task').legacy));
  const reviewer = resolveAgentSettings(board, task ?? null, 'review');
  const { query, refresh, models } = useAgentModels([
    executor.model, reviewer.model, ...subagentModels(subs), ...subagentModels(reviewSubs),
  ]);
  const unavailable = query.isError || (refresh.isError && refresh.submittedAt >= query.dataUpdatedAt);
  const catalog = unavailable ? undefined : query.data;
  const executorCatalog = pickerCatalog(catalog, strict);
  const reviewCatalog = strict === strictReview ? executorCatalog : pickerCatalog(catalog, strictReview);
  const searching = query.isFetching || refresh.isPending;
  const previous = task?.runs?.findLast((r) =>
    r.threadRole === 'task' && r.threadId === task.threadId && affectsThreadSelection(r.agentRun),
  )?.agentRun;
  const changes = task?.threadId ? continuationChanges(executor, previous, task.pendingAgentReset, subs.mode) : [];
  const leavingStrict = !strict && !!previous?.subagents && isStrictMode(previous.subagents.mode);
  const configure = changes.length > 0;
  const keep = !!task?.threadId && !configure;
  const next = checkAgent(executor, catalog, keep ? 'instruction' : configure ? 'configure' : 'start');
  const nextError = strict || classic || (executor.legacy && !configure) ? null : next.error ?? continuationIssue(executor, changes);
  const retry = !strict && task?.stage === 'failed' && task.threadId ? checkAgent(executor, catalog, 'start') : null;
  const disabledReview = !board.aiReview || !!raw.skipAiReview;
  const trivial = task?.complexity === 'trivial' && board.skipReviewForTrivial;
  const review = checkAgent(reviewer, catalog, 'start');
  const waiting = query.isPending || query.isPlaceholderData;
  const auto = [subs, reviewSubs].some((s) => (s.mode === 'instruction' || s.mode === 'managed') && s.targets?.some((t) => t.model === AUTO_MODEL));
  const advisory = [subs, reviewSubs].some((s) => s.mode === 'instruction' || s.mode === 'ask-off');
  const inactiveSubError = subs.mode !== 'instruction' && (raw.subagentProvider || raw.subagentModel || raw.subagentEffort)
    ? checkAgent(subs, catalog, 'instruction').error : null;
  const inactiveReviewError = !strictReview && disabledReview && (raw.reviewerProvider || raw.reviewerModel || raw.reviewerEffort) && review.error;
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
          {!strict && executor.legacy && !configure && ' Classic selections still use the original launcher.'}
        </p>
      )}
      {classic && !strict ? (
        <ClassicExecutorPicker board={board} raw={raw} onChange={onChange} />
      ) : (
        <RoleFields agent={executor} raw={raw} catalog={executorCatalog} strict={strict}
          task={!!task} configure={retry ? 'either' : !!task?.threadId} onChange={onChange} />
      )}
      {showClassic && (
        <Button size="xs" variant="link" className="justify-self-start px-0" onClick={() => onClassicChange(!classic)}>
          {classic ? 'Use agent settings' : 'Use classic picker for first turn'}
        </Button>
      )}
      <p className="text-xs text-muted-foreground">
        {strict ? 'Orchestra checks the saved executor and worker choices before each turn.'
          : leavingStrict ? 'To leave strict mode, choose an executor account and model. Orchestra will switch the thread before sending.'
          : keep ? 'Send keeps the current T3 thread settings, including manual choices.'
          : configure ? `Orchestra will check the thread and update ${changes.join(', ')} before the next message. If the account, model or other options conflict, check the thread in T3 first.`
          : 'Start and Auto-run use the saved selection on the first turn.'}
        {task?.stage === 'failed' && ' Retry fresh starts a new thread using the saved selection.'}
        {!strict && !leavingStrict && executor.legacy && !keep && !configure && !classic && !!executor.provider !== !!executor.model &&
          ' Orchestra resolves the missing part of this classic selection at launch.'}
        {!strict && next.effortKey && !keep && <> Effort sent as <code>{next.effortKey}={next.effort}</code>.</>}
      </p>
      {task && (
        <BackgroundModeCheckbox
          checked={raw.backgroundMode}
          disabled={disabled}
          onChange={(backgroundMode) => onChange({ backgroundMode })}
        />
      )}
      <section aria-label="Subagents" className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 border-t border-border pt-2">
        <SubagentFields parent="task" parentAgent={executor} agent={subs} raw={raw} defaults={task && board.agentSettings}
          catalog={executorCatalog} task={!!task} waiting={waiting}
          onChange={(patch) => {
            if (classic && patch.subagentMode && isStrictMode(patch.subagentMode)) onClassicChange?.(false);
            onChange(patch);
          }} />
        <SubagentFields parent="review" parentAgent={reviewer} agent={reviewSubs} raw={raw} defaults={task && board.agentSettings}
          catalog={reviewCatalog} task={!!task} onChange={onChange} waiting={waiting} reviewSkipped={disabledReview || trivial} />
        {(strict || strictReview) && catalog?.strict?.setup && <StrictSetup setup={catalog.strict.setup} />}
        {(strict || strictReview) && catalog?.strict?.provider && (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            Orchestra ACP instance · <code className="select-all">{catalog.strict.provider}</code>
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          {strict || strictReview ? 'Strict stages use Orchestra ACP without shell commands or MCP tools. Helpers run one at a time. '
            : 'Use Strict to enforce the list or block delegation for a stage. '}
          {auto && 'Auto selects a model and effort for each subtask within the chosen account. '}
          {advisory && 'Without Strict, T3 receives choices and limits as instructions only.'}
        </p>
      </section>
      <details className="group min-w-0 border-t border-border pt-2" open={strictReview || undefined}>
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-1.5 text-xs font-medium">
          <ChevronDown className="size-3.5 -rotate-90 group-open:rotate-0" />
          AI review
          <span className="min-w-0 font-normal text-muted-foreground [overflow-wrap:anywhere]">
            {disabledReview ? 'Off' : trivial ? 'Skipped for trivial'
              : reviewer.model ?? (reviewer.provider ? 'Provider default' : 'Project default')}
          </span>
        </summary>
        <div className="mt-3 grid min-w-0 gap-3">
          <section aria-label="AI review" className="grid min-w-0 gap-2">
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
            <RoleFields agent={reviewer} raw={raw} catalog={reviewCatalog} strict={strictReview}
              task={!!task} configure={false} disabled={disabledReview && !strictReview} onChange={onChange} />
            <p className="text-xs text-muted-foreground">
              {disabledReview ? 'AI review is off. Reviewer settings are kept.'
                : 'AI review starts its own thread. The executor handles fixes.'}
              {!strictReview && review.effortKey && !disabledReview && <> Effort sent as <code>{review.effortKey}={review.effort}</code>.</>}
            </p>
          </section>
        </div>
      </details>
      {!query.isPending && !query.isPlaceholderData && (
        <div aria-live="polite" className="grid gap-1 text-xs text-warning empty:hidden [overflow-wrap:anywhere]">
          {nextError && <p>{retry ? 'Resume' : 'Executor'} · {nextError}</p>}
          {retry?.error && <p>Retry fresh · {retry.error}</p>}
          {!strictReview && !disabledReview && !reviewer.legacy && review.error && <p>AI review · {review.error}</p>}
          {inactiveSubError && (
            <div>
              <p>Inactive worker preferences · {inactiveSubError} Enable worker subagents to edit them.</p>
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
