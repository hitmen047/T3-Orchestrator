// Retain the original first-turn picker for existing model-only defaults and installations without MCP.
import type { AgentSettings, BoardSettings, PatchTaskBody } from '@t3-orchestra/shared';
import { useId } from 'react';
import { useT3Models } from '@/api/settings';
import { Field } from '@/components/fields';
import { ModelSelect, modelsOf, ProviderSelect } from '@/components/ModelSelect';

type AgentPatch = Pick<PatchTaskBody, 'providerOverride' | 'modelOverride' | 'agentSettings'>;

export function taskAgentPatch(fields: AgentSettings | null, classic: boolean): AgentPatch {
  const settings = { ...fields };
  const patch: AgentPatch = {};
  if (classic) {
    if (settings.executorProvider !== undefined) patch.providerOverride = settings.executorProvider;
    if (settings.executorModel !== undefined) patch.modelOverride = settings.executorModel;
    delete settings.executorProvider;
    delete settings.executorModel;
  }
  if (Object.keys(settings).length) patch.agentSettings = settings;
  return patch;
}

export function ClassicExecutorPicker({ board, raw, onChange }: {
  board: BoardSettings;
  raw: AgentSettings;
  onChange: (change: AgentSettings) => void;
}) {
  const id = useId();
  const catalog = useT3Models();
  const provider = raw.executorProvider || board.defaultProvider;
  const useSharedModel = provider === board.defaultProvider;
  const model = raw.executorModel || (useSharedModel && board.defaultModel);
  return (
    <div role="group" aria-label="Classic executor" className="grid min-w-0 gap-2 @min-[28rem]:grid-cols-2">
      <Field label="Provider / account" htmlFor={id + '-provider'}
        hint={`${raw.executorProvider ? 'Task' : 'Board'} · ${provider || 'Project default'}`}>
        <ProviderSelect
          size="sm" id={id + '-provider'} mode="change" noneLabel="Board default"
          value={raw.executorProvider ?? null}
          onChange={(executorProvider) => {
            const offered = catalog.data && modelsOf(catalog.data, executorProvider ?? board.defaultProvider);
            const reset = raw.executorModel && offered && !offered.some((m) => m.slug === raw.executorModel);
            onChange({ executorProvider, ...(reset && { executorModel: null }) });
          }}
        />
      </Field>
      <Field label="Model" htmlFor={id + '-model'}
        hint={`${raw.executorModel ? 'Task' : useSharedModel ? 'Board' : 'Default'} · ${model || 'Provider default'}`}>
        <ModelSelect size="sm" id={id + '-model'} mode="change" provider={provider} value={raw.executorModel ?? null}
          noneLabel={useSharedModel ? 'Board default' : 'Provider default'}
          onChange={(executorModel) => onChange({ executorModel })} />
      </Field>
      <p className="col-span-full text-xs text-muted-foreground">
        Classic selection only affects a new thread. Without an account, Orchestra uses the T3 default account
        if it offers the model, then the first matching account. Select an account to avoid this fallback.
        {catalog.isError && ' T3 is unavailable. Enter the exact IDs to save for later.'}
      </p>
    </div>
  );
}
