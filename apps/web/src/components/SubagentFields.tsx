import {
  AUTO_MODEL, DEFAULT_STRICT_SUBAGENTS, MAX_SUBAGENTS, MAX_SUBAGENT_ROLES, PROVIDER_DEFAULT, SUBAGENT_KEYS, SubagentTargets,
  checkAgent, isStrictMode, strictParentIssue, subagentIssue, subagentTargetKey,
  type AgentSettings, type ResolvedAgent, type ResolvedSubagents, type SubagentMode, type SubagentTarget, type T3ModelCatalogView,
} from '@t3-orchestra/shared';
import { ChevronDown, Ellipsis, Plus, Shield, ShieldCheck, Trash2 } from 'lucide-react';
import { useId } from 'react';
import { MoreModels, useAccountModels } from '@/components/AccountModels';
import { Field } from '@/components/fields';
import { providerLabel } from '@/components/ModelSelect';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input, Label } from '@/components/ui/input';
import { Select, type SelectOption } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';

const emptyChoice = (): SubagentTarget => ({ provider: '', model: AUTO_MODEL });

/** A new row is a draft until the user chooses an account. Never pick a subscription implicitly. */
export function incompleteSubagents(draft?: AgentSettings | null) {
  return [draft?.subagentTargets, draft?.reviewerSubagentTargets].some((rows) => rows && !SubagentTargets.safeParse(rows).success);
}

function TargetRow({ label, target, catalog, strict, onChange, onRemove }: {
  label: string;
  target: SubagentTarget;
  catalog?: T3ModelCatalogView;
  strict: boolean;
  onChange: (target: SubagentTarget) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const { provider, model, effort, variant } = target;
  const account = catalog?.providers.find((p) => p.id === provider);
  const list = useAccountModels(account);
  const entry = list.models.find((m) => m.slug === model);
  const useVariant = !!variant || (!strict && !effort && !!entry?.variants?.length);
  const option = useVariant ? variant : effort;
  const levels = entry?.unavailable || (strict && useVariant) ? [] : (useVariant ? entry?.variants : entry?.effort?.values) ?? [];
  const auto = model === AUTO_MODEL;
  const selectModel = (next: string) => onChange({ provider, model: next });
  const withSaved = (value: string | null | undefined, choices: SelectOption<string>[]) => {
    if (value && !choices.some((c) => c.value === value)) {
      choices.push({ value, label: `${value} · ${catalog ? 'unavailable' : 'unverified'}`, disabled: true });
    }
    return choices;
  };
  return (
    <div role="group" aria-label={label}
      className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-2 rounded-md border border-border bg-background/30 p-2 @min-[28rem]:grid-cols-[1.15fr_1fr_0.9fr_auto]">
      <Field label="Provider / account" htmlFor={id + '-account'} className="min-w-0 gap-1">
        <Select
          id={id + '-account'}
          size="sm"
          placeholder="Choose account"
          autoFocus={!provider && auto}
          value={provider}
          onValueChange={(next) => onChange({ provider: next, model: AUTO_MODEL })}
          disabled={!catalog?.providers.length}
          options={withSaved(provider, (catalog?.providers ?? []).map((p) => ({
            value: p.id, label: providerLabel(p), disabled: p.status !== 'ready',
          })))}
        />
      </Field>
      <Field label="Model" htmlFor={id + '-model'} className="col-span-full min-w-0 gap-1 @min-[28rem]:col-span-1">
        <Select
          id={id + '-model'}
          size="sm"
          placeholder="Choose model"
          value={model}
          onValueChange={selectModel}
          onOpenChange={(open) => { if (open) list.expand(); }}
          disabled={account?.status !== 'ready'}
          options={withSaved(model, [
            { value: AUTO_MODEL, label: 'Auto · orchestrator' },
            ...list.models.filter((m) => !m.hidden || m.slug === model).map((m) => ({
              value: m.slug, disabled: m.unavailable,
              label: m.unavailable ? `${m.name} · unavailable` : m.name.toLowerCase() === 'auto' ? 'Auto · provider' : m.name,
            })),
          ])}
        />
      </Field>
      <Field label={useVariant ? 'Model variant' : 'Reasoning effort'} htmlFor={id + '-effort'} className="col-span-full min-w-0 gap-1 @min-[28rem]:col-span-1">
        <Select
          id={id + '-effort'}
          size="sm"
          value={option ?? PROVIDER_DEFAULT}
          onValueChange={(next) => onChange({ provider, model, ...(next !== PROVIDER_DEFAULT && { [useVariant ? 'variant' : 'effort']: next }) })}
          disabled={auto || account?.status !== 'ready' || (!levels.length && !option)}
          options={withSaved(option, [
            { value: PROVIDER_DEFAULT, label: auto ? 'Auto' : 'Provider default' },
            ...levels.map((v) => ({ value: v, label: v })),
          ])}
        />
      </Field>
      <Button size="icon-sm" variant="ghost" aria-label={`Remove ${label.toLowerCase()}`} title="Remove choice"
        className="col-start-2 row-start-1 text-muted-foreground hover:text-destructive @min-[28rem]:col-start-4" onClick={onRemove}>
        <Trash2 />
      </Button>
      {list.canSearch && account && <MoreModels key={account.id} account={account} list={list} onSelect={selectModel} />}
    </div>
  );
}

type Props = {
  parent: 'task' | 'review';
  parentAgent: ResolvedAgent;
  agent: ResolvedSubagents;
  raw: AgentSettings;
  defaults?: AgentSettings | null;
  task: boolean;
  catalog?: T3ModelCatalogView;
  waiting: boolean;
  reviewSkipped?: boolean;
  onChange: (patch: AgentSettings) => void;
};

/** Show the old preference in the same picker. Only an edit converts it into an explicit list. */
function singlePreference(agent: ResolvedSubagents, catalog?: T3ModelCatalogView): SubagentTarget[] {
  if (!agent.provider && !agent.model && !agent.effort) return [];
  const pair = checkAgent({ ...agent, effort: null }, catalog, 'instruction');
  return [{ provider: pair.provider ?? '', model: pair.model ?? '', effort: agent.effort }];
}

export function SubagentFields({ parent, parentAgent, agent, raw, defaults, task, catalog, waiting, reviewSkipped, onChange }: Props) {
  const id = useId();
  const review = parent === 'review';
  const role = review ? 'Reviewer' : 'Worker';
  const title = role + ' subagents';
  const { mode: modeKey, targets: targetsKey, limit: maxKey, roles: rolesKey } = SUBAGENT_KEYS[parent];
  const strict = isStrictMode(agent.mode);
  const enabled = agent.mode === 'instruction' || agent.mode === 'managed';
  const defaultLimit = strict ? `Orchestra default (${DEFAULT_STRICT_SUBAGENTS})` : 'No limit requested';
  const limit = agent.maxSubagents ?? (strict ? DEFAULT_STRICT_SUBAGENTS : null);
  const rows = agent.targets ?? singlePreference(agent, catalog);
  const incomplete = rows.some((row) => !row.provider || !row.model);
  const parentError = strict && !waiting && strictParentIssue(parentAgent, catalog);
  const error = parentError ? `${review ? 'AI review' : 'Executor'} · ${parentError}`
    : enabled && incomplete ? 'Choose an account and model to complete the row.'
    : !waiting && subagentIssue(agent, catalog, parent);
  const clearSingle = review ? {} : { subagentProvider: null, subagentModel: null, subagentEffort: null };
  const reset = () => onChange({ [modeKey]: null, [targetsKey]: null, [maxKey]: null, [rolesKey]: null, ...clearSingle });
  const replace = (next: SubagentTarget[]) => onChange({
    [targetsKey]: next.length ? next : null, ...clearSingle, ...(!next.length && { [modeKey]: strict ? 'off' : 'ask-off' }),
  });
  const setMode = (mode: SubagentMode) => {
    const patch: AgentSettings = { [modeKey]: mode };
    if (mode === 'managed' && !agent.targets) {
      // Never silently accept an inferred subscription from the old single preference.
      patch[targetsKey] = [{
        provider: agent.provider ?? '', model: agent.model ?? AUTO_MODEL,
        ...(agent.model && agent.effort && { effort: agent.effort }),
      }];
      Object.assign(patch, clearSingle);
    } else if (mode === 'instruction' && !rows.length) patch[targetsKey] = [emptyChoice()];
    else if (mode !== 'instruction' && mode !== 'managed' && agent.targets && !SubagentTargets.safeParse(rows).success) {
      const valid = [...new Map(rows.filter((row) => row.provider).map((row) => [subagentTargetKey(row), row])).values()];
      patch[targetsKey] = valid.length ? valid : null;
    }
    onChange(patch);
  };
  const status = agent.mode === 'off' ? 'Delegation blocked' : agent.mode === 'ask-off' ? 'Ask to work alone' : enabled
    ? agent.targetsSource === 'board' && task ? 'Board choices' : review ? 'Read-only checks' : 'During execution'
    : 'No instructions';
  return (
    <section aria-label={title} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <Switch id={id} checked={enabled} onCheckedChange={(checked) => setMode(
          strict ? (checked ? 'managed' : 'off') : (checked ? 'instruction' : 'ask-off'),
        )} />
        <Label htmlFor={id} className="flex min-w-0 flex-1 cursor-pointer flex-wrap gap-x-2 text-foreground">
          {title}
          <span aria-hidden="true" className="font-normal text-muted-foreground">{status}</span>
        </Label>
        <Tip content={`Route the ${review ? 'AI reviewer' : 'executor'} through Orchestra ACP to enforce these choices, including when subagents are off.`}>
          <Button size="xs" variant={strict ? 'default' : 'outline'} aria-pressed={strict} aria-label={`Strict mode for ${role.toLowerCase()} subagents`}
            onClick={() => setMode(strict ? (enabled ? 'instruction' : 'ask-off') : (enabled ? 'managed' : 'off'))}>
            {strict ? <ShieldCheck /> : <Shield />} Strict
          </Button>
        </Tip>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon-xs" variant="ghost" aria-label={`${role} subagent options`}><Ellipsis /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={reset}>
              {task ? 'Use board settings' : 'Reset settings'}
              {strict && !isStrictMode(defaults?.[modeKey] ?? undefined) && ' · exit Strict'}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setMode('default')}>No instructions{strict && ' · exit Strict'}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setMode('ask-off')}>Ask to work alone{strict && ' · exit Strict'}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {strict && (
        <p className="text-xs text-muted-foreground">
          {task && agent.modeSource === 'board' && 'Strict mode inherited from the board. '}
          {review ? 'AI review has read-only file access.' : 'The executor can read and edit files.'}
          {enabled && ' Only the helpers listed below can run.'}
        </p>
      )}
      {error && <p role="alert" className="text-xs text-warning [overflow-wrap:anywhere]">{error}</p>}
      {enabled && (
        <>
          {reviewSkipped && <p className="text-xs text-muted-foreground">Automatic AI review is off or skipped. These choices only apply when a review runs.</p>}
          {!strict && !agent.targets && (
            <p className="text-xs text-muted-foreground">
              {rows.length ? 'Saved single preference. Editing the list makes the displayed account and model explicit.'
                : 'No account preference. Add a worker to restrict delegation to your choices.'}
            </p>
          )}
          {rows.map((row, i) => (
            <TargetRow key={i} label={`${role} ${i + 1}`} target={row} catalog={catalog} strict={strict}
              onChange={(target) => replace(rows.map((r, index) => index === i ? target : r))}
              onRemove={() => replace(rows.filter((_, index) => index !== i))} />
          ))}
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button size="xs" variant="outline" onClick={() => replace([...rows, emptyChoice()])} disabled={incomplete || rows.length >= MAX_SUBAGENTS}>
              <Plus /> Add {role.toLowerCase()}
            </Button>
            {task && raw[targetsKey] && defaults?.[targetsKey] && (
              <Button size="xs" variant="ghost" onClick={() => onChange({ [targetsKey]: null, ...clearSingle })}>
                Use board choices
              </Button>
            )}
          </div>
          <details className="group/options min-w-0">
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              <ChevronDown className="size-3.5 -rotate-90 group-open/options:rotate-0" />
              {limit ? `Up to ${limit} per turn` : 'Limit and specialties'}
              {agent.roles && ` · ${agent.roles}`}
            </summary>
            <div className="mt-2 grid min-w-0 gap-2 @min-[28rem]:grid-cols-[1fr_2fr]">
              <Field label="Max subagents" htmlFor={id + '-max'} className="min-w-0 gap-1">
                <Select id={id + '-max'} size="sm" value={raw[maxKey]?.toString() ?? '$inherit'}
                  onValueChange={(v) => onChange({ [maxKey]: v === '$inherit' ? null : v === PROVIDER_DEFAULT ? v : Number(v) })}
                  options={[
                    { value: '$inherit', label: task ? 'Board default' : defaultLimit },
                    ...(task || raw[maxKey] === PROVIDER_DEFAULT ? [{ value: PROVIDER_DEFAULT, label: defaultLimit }] : []),
                    ...Array.from({ length: MAX_SUBAGENTS }, (_, i) => ({ value: String(i + 1), label: String(i + 1) })),
                  ]} />
              </Field>
              <Field label="Specialties (optional)" htmlFor={id + '-roles'} className="min-w-0 gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  <Input id={id + '-roles'} className="h-7 min-w-32 flex-1 text-xs"
                    value={raw[rolesKey] ?? ''} maxLength={MAX_SUBAGENT_ROLES}
                    placeholder={task && raw[rolesKey] == null ? agent.roles || 'Board default' : 'e.g. tests, accessibility'}
                    onChange={(e) => onChange({ [rolesKey]: e.target.value })} />
                  {task && <Button size="xs" variant="ghost" onClick={() => onChange({ [rolesKey]: raw[rolesKey] == null ? '' : null })}>
                    {raw[rolesKey] == null ? 'None' : 'Board default'}
                  </Button>}
                </div>
              </Field>
            </div>
          </details>
        </>
      )}
    </section>
  );
}
