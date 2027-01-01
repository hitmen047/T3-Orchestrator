import { MAX_INSTRUCTIONS_LENGTH, type TaskBoardView, type InstructionUpdate, type PatchTaskBody, type TaskView } from '@t3-orchestra/shared';
import { Info, Pencil, Sparkles } from 'lucide-react';
import { useRef, useState, type ChangeEvent } from 'react';
import { toast } from 'sonner';
import { errorMessage } from '@/api/client';
import { usePatchTask } from '@/api/tasks';
import { Field } from '@/components/fields';
import type { useTaskActions } from '@/components/tasks/useTaskActions';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input, Kbd, Textarea } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { sameArray, splitLines } from '@/lib/utils';

type Target = InstructionUpdate['target'];
type Props = { task: TaskView; board: TaskBoardView };
type Run = ReturnType<typeof useTaskActions>['run'];

function lockedReason(task: TaskView, target: Target) {
  if (task.stage === 'done' || task.stage === 'discarded') return 'This task is closed.';
  if (target === 'task' && (task.activeRun?.kind === 'pr' || task.activeRun?.kind === 'rebase')) {
    return 'Wait for the branch or pull request update to finish before editing the task.';
  }
}

function deliveryHint({ task, board }: Props, target: Target): string {
  const reviewing = task.stage === 'ai_review';
  const waiting = 'Your update will wait for you to answer the open request in T3.';
  if (target === 'review') {
    if (reviewing && task.activeRun?.instructionUpdate?.target !== 'task') {
      return task.attention ? waiting : 'We’ll try to reach the current reviewer. Without confirmation, a new review runs before approval.';
    }
    if (!board.aiReview || task.skipAiReview) return 'AI review is off. These instructions will apply if you enable it.';
    if (task.stage === 'human_review' && task.stageReason !== 'design_options') {
      return 'Save the notes for later or start a new AI review with them now.';
    }
    if (task.complexity === 'trivial' && board.skipReviewForTrivial) return 'This board skips automatic reviews for trivial tasks. You can run a review manually.';
    return 'These instructions will apply from the next AI review.';
  }
  if (reviewing) return 'After this review, the task goes back to the executor. The current verdict will be ignored.';
  if (task.stage === 'implementing') return task.attention ? waiting : 'We’ll send the update to the executor. Without confirmation this turn, a follow-up runs before review.';
  if (task.stage === 'failed') return task.threadId ? 'Resume or retry the task to apply these changes.' : 'Choose Retry fresh to apply these changes.';
  if (task.stage === 'human_review') return task.stageReason === 'design_options'
    ? 'The executor gets your changes when you submit your design choice.'
    : 'Save the changes for later or send the revised task to the executor now.';
  return 'The executor gets your changes when the task starts.';
}

/** Keep the editor mounted across drawer tab and stage changes. */
export function InstructionActions({ task, board, disabled, run }: Props & { disabled: boolean; run: Run }) {
  const [target, setTarget] = useState<Target | null>(null);
  const reason = lockedReason(task, 'task');
  return (
    <>
      {task.stage !== 'done' && task.stage !== 'discarded' && (
        <div className="ml-auto flex gap-1 py-1">
          <Button size="xs" variant="outline" onClick={() => setTarget('task')} disabled={disabled || !!reason} title={reason}>
            <Pencil /> Edit task
          </Button>
          <Button size="xs" variant="outline" onClick={() => setTarget('review')} disabled={disabled}>
            <Sparkles className="text-stage-ai-review" /> Guide reviewer
          </Button>
        </div>
      )}
      {target && <InstructionEditor task={task} board={board} target={target} run={run} onClose={() => setTarget(null)} />}
    </>
  );
}

const labels = {
  title: 'Title',
  description: 'Description',
  acceptanceCriteria: 'Acceptance criteria',
  taskInstructions: 'Task instructions',
  reviewInstructions: 'AI reviewer instructions',
};
type FieldName = keyof typeof labels;
type Draft = Partial<Record<FieldName, { before: string; value: string }>>;

function InstructionEditor({ task, board, target, run, onClose }: Props & { target: Target; run: Run; onClose: () => void }) {
  const review = target === 'review';
  const note = review ? 'reviewInstructions' : 'taskInstructions';
  const locked = lockedReason(task, target);
  const mutation = usePatchTask();
  const saving = useRef(false);
  const confirm = useConfirm();
  // Only dirty fields belong to the draft. SSE can refresh everything else, including the stage.
  const [draft, setDraft] = useState<Draft>({});
  const current = { ...task, acceptanceCriteria: task.acceptanceCriteria.join('\n') };
  const editField = (key: FieldName, change: Draft[FieldName]) => {
    if (mutation.isError) mutation.reset();
    setDraft((prev) => ({ ...prev, [key]: change }));
  };
  const bind = (key: FieldName) => ({
    id: `edit-${key}`,
    value: draft[key]?.value ?? current[key],
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const value = event.target.value;
      const before = draft[key]?.before ?? current[key];
      editField(key, value === current[key] ? undefined : { before, value });
    },
  });
  const patch: PatchTaskBody = {};
  const conflicts: FieldName[] = [];
  for (const key of Object.keys(draft) as FieldName[]) {
    const edit = draft[key];
    if (!edit) continue;
    const value = key === 'description' ? edit.value : edit.value.trim();
    if (key === 'acceptanceCriteria') {
      const criteria = splitLines(value);
      if (sameArray(criteria, task.acceptanceCriteria)) continue;
      patch.acceptanceCriteria = criteria;
    } else {
      if (value === current[key]) continue;
      patch[key] = value;
    }
    if (edit.before !== current[key]) conflicts.push(key);
  }
  const dirty = Object.keys(patch).length > 0;
  const canSave = dirty && !locked && !conflicts.length && patch.title !== '' && !mutation.isPending;
  const canRun = (card: TaskView) => card.stage === 'human_review' && card.stageReason !== 'design_options'
    && (review ? board.aiReview && !card.skipAiReview : !!card.threadId);
  const save = (start = false) => {
    if (!canSave || saving.current) return;
    saving.current = true;
    mutation.mutate({ task, patch: { ...patch, expectedInstructionsVersion: task.instructionsVersion }, silent: true }, {
      onSuccess: (updated) => {
        onClose();
        if (start && canRun(updated)) {
          if (review) void run(updated, 'rerun-review');
          else void run(updated, 'request-changes', { text: 'Apply the revised requirements above and verify the updated work.' });
          return;
        }
        let description: string | undefined;
        if (canRun(updated)) {
          description = review ? 'Choose Re-run AI review to check the new instructions.' : 'Use Request changes to send the revised task.';
        } else if (updated.activeRun?.instructionUpdate?.target !== target) {
          description = deliveryHint({ task: updated, board }, target);
        }
        toast.success(review ? `Saved reviewer instructions for #${task.number}` : `Updated task #${task.number}`, { description });
      },
      onSettled: () => { saving.current = false; },
    });
  };
  const dismiss = async () => {
    if (saving.current) return;
    if (!dirty || await confirm({ title: 'Discard your edits?', confirmLabel: 'Discard', variant: 'destructive' })) onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && void dismiss()}>
      <DialogContent className="max-w-xl" showClose={!mutation.isPending} onKeyDown={(e) => e.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>{review ? 'Guide AI reviewer for' : 'Edit task'} #{task.number}</DialogTitle>
          <DialogDescription>
            {review ? 'Only the AI reviewer receives these notes. Use them to override earlier criteria or share decisions made in T3 Code.'
              : 'The executor and AI reviewer use these instructions. They take priority over conflicting task details.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid min-w-0 gap-4"
          onSubmit={(e) => { e.preventDefault(); save(); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              save();
            }
          }}
        >
          <fieldset className="grid min-w-0 gap-3" disabled={mutation.isPending}>
            <Field label={labels[note]} htmlFor={`edit-${note}`} hint={current[note] ? 'Clear this field to remove the saved instructions.' : undefined}>
              <Textarea {...bind(note)} autoFocus rows={review ? 7 : 3} maxLength={MAX_INSTRUCTIONS_LENGTH}
                placeholder={review ? 'What should the reviewer check? Which acceptance criteria have changed?'
                  : 'What should the executor change or do differently?'} />
            </Field>
            {review && (
              <details className="text-xs">
                <summary className="cursor-pointer font-medium text-muted-foreground">Current task requirements</summary>
                <div className="mt-2 max-h-36 space-y-2 overflow-y-auto [overflow-wrap:anywhere] scrollbar-thin">
                  <p className="font-medium">{task.title}</p>
                  {task.taskInstructions && <p className="whitespace-pre-wrap">{task.taskInstructions}</p>}
                  {task.description && <p className="whitespace-pre-wrap">{task.description}</p>}
                  <ul className="list-disc space-y-1 pl-5">
                    {task.acceptanceCriteria.map((item, index) => <li key={index}>{item}</li>)}
                  </ul>
                </div>
              </details>
            )}
            {!review && (
              <>
                <Field label="Title" htmlFor="edit-title">
                  <Input {...bind('title')} required maxLength={120} />
                </Field>
                <Field label="Description" htmlFor="edit-description">
                  <Textarea {...bind('description')} rows={4} />
                </Field>
                <Field label="Acceptance criteria" htmlFor="edit-acceptanceCriteria" hint="One per line.">
                  <Textarea {...bind('acceptanceCriteria')} rows={3} />
                </Field>
              </>
            )}
          </fieldset>
          {conflicts.map((key) => (
            <div key={key} role="alert" className="grid gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs">
              <p>Someone else updated “{labels[key]}”. The latest saved value is shown below.</p>
              <p className="max-h-24 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{current[key] || '(cleared)'}</p>
              <div className="flex gap-2">
                <Button size="xs" variant="secondary" onClick={() => editField(key, undefined)}>Use saved text</Button>
                <Button size="xs" variant="outline" onClick={() => editField(key, { ...draft[key]!, before: current[key] })}>Keep my edit</Button>
              </div>
            </div>
          ))}
          {mutation.isError && !conflicts.length && <p role="alert" className="text-xs text-destructive">{errorMessage(mutation.error)}</p>}
          <p role="status" className="text-xs text-muted-foreground">{locked ?? deliveryHint({ task, board }, target)}</p>
          <DialogFooter className="sm:items-center">
            {!canRun(task) && <span className="mr-auto hidden text-2xs text-muted-foreground sm:block"><Kbd>Ctrl</Kbd> <Kbd>Enter</Kbd> to save</span>}
            <Button variant="ghost" disabled={mutation.isPending} onClick={() => void dismiss()}>Cancel</Button>
            <Button type="submit" variant={canRun(task) ? 'secondary' : 'default'} disabled={!canSave}>
              {mutation.isPending && <Spinner className="size-3.5 text-primary-foreground" />}
              {review ? 'Save reviewer instructions' : 'Save task'}
            </Button>
            {canRun(task) && (
              <Button disabled={!canSave} onClick={() => save(true)}>
                {review ? 'Save & re-run review' : 'Save & request changes'}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function InstructionStatus({ task }: { task: TaskView }) {
  const update = task.activeRun?.instructionUpdate;
  if (!update) return null;
  const who = update.target === 'review' ? 'reviewer' : 'executor';
  const label = update.target === 'task' && task.stage === 'ai_review'
    ? 'The executor will receive your changes after this review.'
    : {
        pending: `Saved. Waiting to send your update to the ${who}.`,
        sending: `Sending your update to the ${who}…`,
        sent: `Update sent. Waiting for the ${who} to confirm.`,
        deferred: `The ${who} will get your update in the next turn.`,
      }[update.state];
  return (
    <p role="status" className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground">
      <Info className="size-3.5 shrink-0 text-info" /> {label}
    </p>
  );
}
