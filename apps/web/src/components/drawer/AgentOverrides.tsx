import { legacyResetFields, mergeAgentSettings, type AgentSettings, type TaskBoardView, type TaskDrawerView, type TaskView } from '@t3-orchestra/shared';
import { useState } from 'react';
import { toast } from 'sonner';
import { usePatchTask } from '@/api/tasks';
import { AgentSettingsFields, agentPatch, taskAgentChoices } from '@/components/AgentSettingsFields';
import { taskAgentPatch } from '@/components/ClassicExecutorPicker';
import { incompleteSubagents } from '@/components/SubagentFields';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm';
import { LastAgentRuns } from './AgentRunDetails';

/** Keep a sparse draft in the drawer across tab changes and updates to the task. */
export function useAgentOverrides(task?: TaskView) {
  const [draft, setDraft] = useState<AgentSettings>({});
  const [classic, setClassic] = useState(false);
  const mutation = usePatchTask();
  const confirm = useConfirm();
  const base = task && taskAgentChoices(task);
  const changes = agentPatch(base, draft);
  const dirty = Object.keys(changes).length > 0;
  const pending = mutation.isPending;
  const canSave = dirty && !pending && !incompleteSubagents(changes);
  const discard = () => {
    setClassic(false);
    setDraft({});
  };
  const save = () => {
    if (!task || !canSave) return;
    mutation.mutate({ task, patch: taskAgentPatch(changes, classic) }, {
      onSuccess: () => {
        discard();
        toast.success(`Saved agent settings for #${task.number}`);
      },
    });
  };
  const leave = async (go: () => void) => {
    if (pending) return;
    if (dirty && !await confirm({
      title: 'Discard unsaved agent settings?',
      description: 'The next run will use the last saved selection.',
      confirmLabel: 'Discard changes',
      variant: 'destructive',
    })) return;
    go();
  };
  return {
    changes,
    classic,
    setClassic,
    locked: dirty || pending,
    canSave,
    pending,
    edit: (patch: AgentSettings) => setDraft((prev) => agentPatch(base, { ...prev, ...patch })),
    save,
    discard,
    leave,
  };
}

export type AgentEdits = ReturnType<typeof useAgentOverrides>;

export function AgentSaveActions({ edits }: { edits: AgentEdits }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button size="sm" disabled={!edits.canSave} onClick={edits.save}>
        {edits.pending ? 'Saving…' : 'Save overrides'}
      </Button>
      <Button size="sm" disabled={edits.pending} variant="ghost" onClick={edits.discard}>Cancel</Button>
    </div>
  );
}

export function AgentOverrides({ task, board, edits }: {
  task: TaskView | TaskDrawerView;
  board: TaskBoardView;
  edits: AgentEdits;
}) {
  const { changes } = edits;
  const ended = task.stage === 'done' || task.stage === 'discarded';
  const edited = {
    ...task,
    pendingAgentReset: legacyResetFields(task, changes, task.pendingAgentReset),
    agentSettings: mergeAgentSettings(task.agentSettings, changes),
    providerOverride: changes.executorProvider === undefined ? task.providerOverride : null,
    modelOverride: changes.executorModel === undefined ? task.modelOverride : null,
    skipAiReview: changes.skipAiReview === undefined ? task.skipAiReview : changes.skipAiReview ?? false,
  };
  return (
    <div className="min-w-0">
      <p className="mb-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">{ended ? 'Saved settings' : 'Next run'}</span>
        {' · '}
        {ended ? 'No further run scheduled.'
          : task.activeRun ? 'Changes apply to future turns. The current run continues unchanged.'
          : task.stage === 'ready' && board.autoRun ? 'Auto-run can start this card with its last saved settings while you edit.'
          : task.stage === 'human_review' ? 'Save before Send, Request changes or re-running AI review.'
          : task.stage === 'failed' && !task.threadId ? 'No linked thread. Check T3, save the selection and choose Retry fresh.'
          : task.stage === 'failed' ? 'Save before Resume, Send or Retry fresh.'
          : 'Save before Start or moving the task to Ready.'}
      </p>
      <AgentSettingsFields board={board} task={edited} onChange={edits.edit} disabled={edits.pending || ended}
        classic={edits.classic} onClassicChange={edits.setClassic} />
      {'runs' in task && <LastAgentRuns runs={task.runs} />}
    </div>
  );
}
