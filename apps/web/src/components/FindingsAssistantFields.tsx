import {
  DEFAULT_FINDINGS_ASSISTANT,
  FindingsAssistantSettings,
  checkAgent,
  findingsAgent,
} from '@t3-orchestra/shared';
import { RefreshCw } from 'lucide-react';
import { useId } from 'react';
import { useAgentModels } from '@/api/settings';
import { pickerCatalog } from '@/components/AccountModels';
import { AgentModelFields } from '@/components/AgentSettingsFields';
import { SwitchRow } from '@/components/fields';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

function normalizeFindingsAssistant(
  value: FindingsAssistantSettings | null | undefined,
): FindingsAssistantSettings {
  return value ? { ...value } : { ...DEFAULT_FINDINGS_ASSISTANT };
}

export function sameFindingsAssistant(
  a: FindingsAssistantSettings | null | undefined,
  b: FindingsAssistantSettings | null | undefined,
): boolean {
  const left = normalizeFindingsAssistant(a);
  const right = normalizeFindingsAssistant(b);
  return left.enabled === right.enabled
    && left.provider === right.provider
    && left.model === right.model
    && left.effort === right.effort
    && left.generateDraft === right.generateDraft
    && left.detectDuplicates === right.detectDuplicates
    && left.detectRegressions === right.detectRegressions;
}

export function invalidFindingsAssistant(
  value: FindingsAssistantSettings | null | undefined,
): boolean {
  return value != null && !FindingsAssistantSettings.safeParse(value).success;
}

function hasCustomConfig(s: FindingsAssistantSettings): boolean {
  return s.provider != null
    || s.model != null
    || s.effort != null
    || !s.generateDraft
    || !s.detectDuplicates
    || !s.detectRegressions;
}

function AssistantModelFields({
  current,
  onChange,
  disabled,
}: {
  current: FindingsAssistantSettings;
  onChange: (patch: Partial<FindingsAssistantSettings>) => void;
  disabled?: boolean;
}) {
  const agent = findingsAgent(current);
  const { query, refresh, models } = useAgentModels([current.model]);
  const unavailable = query.isError || (refresh.isError && refresh.submittedAt >= query.dataUpdatedAt);
  const catalog = unavailable ? undefined : pickerCatalog(query.data, false);
  const searching = query.isFetching || refresh.isPending;
  const waiting = query.isPending || query.isPlaceholderData;

  const check = checkAgent(agent, catalog, 'start');

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Independent from Executor, AI review, and shared board defaults.
        </p>
        <Button
          variant="ghost"
          size="xs"
          className="text-muted-foreground"
          disabled={disabled || searching}
          onClick={() => refresh.mutate(models)}
        >
          <RefreshCw className={cn(searching && 'animate-spin')} />
          Refresh T3 models
        </Button>
      </div>
      {unavailable && (
        <p role="alert" className="text-xs text-warning">
          The T3 MCP catalog is unavailable. Saved selections are kept. Reconnect and refresh to change model options.
        </p>
      )}
      <AgentModelFields agent={agent} catalog={catalog} values={current} disabled={disabled}
        onChange={(field, next) => onChange({ [field]: next })} />
      {check.effortKey && (
        <p className="text-xs text-muted-foreground">
          Effort sent as <code>{check.effortKey}={check.effort}</code>.
        </p>
      )}
      {!waiting && check.error && (
        <p role="alert" aria-live="polite" className="text-xs text-warning [overflow-wrap:anywhere]">
          AI findings assistant · {check.error}
        </p>
      )}
    </div>
  );
}

/** Independent configuration for the AI findings assistant (board settings, new board, and app defaults). */
export function FindingsAssistantFields({
  value,
  onChange,
  disabled,
}: {
  value: FindingsAssistantSettings | null | undefined;
  onChange: (next: FindingsAssistantSettings) => void;
  disabled?: boolean;
}) {
  const enableId = useId();
  const current = normalizeFindingsAssistant(value);
  const update = (patch: Partial<FindingsAssistantSettings>) => onChange({ ...current, ...patch });
  const noFeaturesEnabled = current.enabled && !current.generateDraft && !current.detectDuplicates && !current.detectRegressions;

  return (
    <fieldset disabled={disabled} className="@container grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2.5">
      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0">
          <Label htmlFor={enableId} className="text-[13px] font-semibold text-foreground">
            AI findings assistant
          </Label>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Off by default. Opening a finding draft runs a separate assistant call and requires your confirmation before creating a task.
          </p>
        </div>
        <Switch
          id={enableId}
          checked={current.enabled}
          onCheckedChange={(enabled) => update({ enabled })}
          disabled={disabled}
          className="mt-0.5"
        />
      </div>

      {!current.enabled && hasCustomConfig(current) && (
        <p className="text-xs text-muted-foreground">
          AI findings assistant is off. Saved settings are kept.
        </p>
      )}

      {current.enabled && (
        <>
          <AssistantModelFields current={current} onChange={update} disabled={disabled} />
          <div
            role="group"
            aria-label="AI findings assistant features"
            className="divide-y divide-border rounded-md border border-border bg-background/30 px-3"
          >
            <SwitchRow
              label="Generate task draft"
              hint="Suggest title, description, acceptance criteria, category, priority, complexity, and touches."
              checked={current.generateDraft}
              disabled={disabled}
              onCheckedChange={(generateDraft) => update({ generateDraft })}
            />
            <SwitchRow
              label="Detect duplicates"
              hint="Check existing tasks on the board and flag likely duplicates before creating a new task."
              checked={current.detectDuplicates}
              disabled={disabled}
              onCheckedChange={(detectDuplicates) => update({ detectDuplicates })}
            />
            <SwitchRow
              label="Detect regressions"
              hint="Check finished tasks for possible regressions and suggest linking the origin task."
              checked={current.detectRegressions}
              disabled={disabled}
              onCheckedChange={(detectRegressions) => update({ detectRegressions })}
            />
          </div>
          {noFeaturesEnabled && (
            <p role="alert" className="text-xs text-destructive">
              Enable at least one assistant feature, or turn the assistant off.
            </p>
          )}
        </>
      )}
    </fieldset>
  );
}
