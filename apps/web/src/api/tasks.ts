import { queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { isActiveStage, type CreateTaskBody, type PatchTaskBody, type TaskView } from '@t3-orchestra/shared';
import { toast } from 'sonner';
import { applyTask } from './cache';
import { api, errorMessage, isApiError } from './client';
import { keys } from './keys';

/** Every task on a board, discarded included (the board filters client-side). */
function taskListOptions(boardId: string | undefined) {
  return {
    queryKey: keys.tasks(boardId ?? ''),
    queryFn: () => api.boardTasks(boardId as string),
    enabled: Boolean(boardId),
  };
}

export function useBoardTasks(boardId: string | undefined) {
  return useQuery(taskListOptions(boardId));
}

// Query's structural sharing keeps these projections referentially stable
// when a running task reports activity. Don't put run counters in either.
export function selectBoardTasks(tasks: TaskView[]) {
  return {
    tasks,
    slots: tasks.filter((t) => isActiveStage(t.stage)).map(({ number, touches }) => ({ number, touches })),
    directory: tasks.map(({ id, number, title, stage, stageReason, prUrl, deps, followUpOf, followUpText }) => ({
      id, number, title, stage, stageReason, prUrl, deps, followUpOf, followUpText,
    })),
  };
}

export function useBoardPageTasks(boardId: string | undefined) {
  return useQuery({ ...taskListOptions(boardId), select: selectBoardTasks });
}

function drawerOptions(taskId: string) {
  return queryOptions({
    queryKey: keys.task(taskId),
    queryFn: ({ signal }) => api.taskDrawer(taskId, signal),
  });
}

function linkOptions(taskId: string) {
  return queryOptions({
    queryKey: keys.links(taskId),
    queryFn: ({ signal }) => api.taskLinks(taskId, signal),
  });
}

export function useTaskDetail(taskId: string) {
  return useQuery(drawerOptions(taskId));
}

export function useTaskLinks(taskId: string) {
  return useQuery(linkOptions(taskId));
}

export function useTaskActivity(taskId: string) {
  return useQuery({
    queryKey: keys.activity(taskId),
    queryFn: ({ signal }) => api.taskActivity(taskId, signal),
  });
}

export function useTaskRunText(taskId: string, runId: string) {
  return useQuery({
    queryKey: [...keys.activity(taskId), runId],
    queryFn: ({ signal }) => api.taskRunText(taskId, runId, signal),
    staleTime: 15_000,
    gcTime: 60_000,
  });
}

export function useFindingHistory(taskId: string, page: number, open: boolean) {
  return useQuery({
    queryKey: [...keys.history(taskId), page],
    queryFn: ({ signal }) => api.findingHistory(taskId, page, signal),
    enabled: open,
  });
}

function diffOptions(taskId: string) {
  return queryOptions({
    queryKey: keys.diff(taskId),
    queryFn: ({ signal }) => api.taskDiff(taskId, signal),
    staleTime: 15_000,
    retry: false,
  });
}

export function useTaskDiff(taskId: string, enabled: boolean) {
  return useQuery({ ...diffOptions(taskId), enabled });
}

export function defaultTaskTab(task: TaskView) {
  return task.stage === 'human_review' || task.stage === 'done' ? 'review' : 'overview';
}

export function hasTaskDiff(task: TaskView) {
  return Boolean(task.branch || task.worktreePath || task.threadId);
}

/** Start the same reads on navigation intent so React can mount the drawer
 * while they are in flight. No hover requests or speculative patch reads. */
export function prefetchDrawer(qc: QueryClient, boardId: string, number: number, tab?: string) {
  const task = qc.getQueryData<TaskView[]>(keys.tasks(boardId))?.find((t) => t.number === number);
  if (!task) return;
  void qc.prefetchQuery(drawerOptions(task.id));
  void qc.prefetchQuery(linkOptions(task.id));
  if ((tab ?? defaultTaskTab(task)) === 'review' && hasTaskDiff(task)) void qc.prefetchQuery(diffOptions(task.id));
}

export function useTaskPatch(taskId: string, baseSha: string, head: string, path: string | null) {
  return useQuery({
    queryKey: keys.patch(taskId, baseSha, head, path),
    queryFn: ({ signal }) => api.taskPatch(taskId, baseSha, head, path, signal),
    // Commit pairs are immutable. Keep a short window for toggling between files.
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
  });
}

export function useCreateTask(boardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateTaskBody) => api.createTask(boardId, body),
    onSuccess: (task) => applyTask(qc, task),
  });
}

/** Optimistic list update for the simple scalar fields of a PATCH. */
function optimisticPatch(task: TaskView, patch: PatchTaskBody): TaskView {
  const { dependsOn: _deps, contextLinks: _links, ...rest } = patch;
  return { ...task, ...rest };
}

type TaskPatchRequest = { task: TaskView; patch: PatchTaskBody; silent?: boolean };
const taskPatchKey = ['patch-task'] as const;

/** Consult the shared mutation cache even when the card that started the save has unmounted. */
export function savingAgentSettings(qc: QueryClient, taskId: string) {
  return qc.isMutating({
    mutationKey: taskPatchKey,
    predicate: ({ state }) => {
      const request = state.variables as TaskPatchRequest | undefined;
      return request?.task.id === taskId && request.patch.agentSettings !== undefined;
    },
  }) > 0;
}

export function usePatchTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: taskPatchKey,
    mutationFn: ({ task, patch }: TaskPatchRequest) => api.patchTask(task.id, patch),
    onMutate: async ({ task, patch }) => {
      await qc.cancelQueries({ queryKey: keys.tasks(task.boardId), exact: true });
      // Settings are sparse and instruction edits can conflict. Only show the validated server view.
      if (patch.agentSettings !== undefined || patch.contextLinks !== undefined || patch.expectedInstructionsVersion !== undefined) return;
      // A drawer component can pass its merged view here. Keep prompt/history
      // data out of the board list and roll back to the exact cached task.
      const key = keys.tasks(task.boardId);
      const previous = qc.getQueryData<TaskView[]>(key)?.find((t) => t.id === task.id);
      if (!previous) return;
      applyTask(qc, optimisticPatch(previous, patch));
      const optimistic = qc.getQueryData<TaskView[]>(key)?.find((t) => t.id === task.id);
      return { optimistic, task: previous };
    },
    onError: (err, { silent, task, patch }, ctx) => {
      if (patch.expectedInstructionsVersion !== undefined && isApiError(err) && err.status === 409) {
        void qc.invalidateQueries({ queryKey: keys.tasks(task.boardId), exact: true });
      }
      if (ctx) {
        // Roll back only if nothing newer (an SSE push) replaced the optimistic copy.
        const current = qc.getQueryData<TaskView[]>(keys.tasks(ctx.task.boardId))?.find((t) => t.id === ctx.task.id);
        if (current === ctx.optimistic) applyTask(qc, ctx.task);
      }
      if (!silent) toast.error(`Could not update #${task.number}`, { description: errorMessage(err) });
    },
    onSuccess: (task) => applyTask(qc, task, { refreshActivity: true }),
  });
}

export function useAddFollowUp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, text }: { taskId: string; text: string }) => api.addFollowUp(taskId, text),
    onSuccess: (task) => {
      applyTask(qc, task);
      toast.success(`Added #${task.number} to Backlog`, { description: task.title });
    },
    onError: (err) => toast.error('Could not add the follow-up', { description: errorMessage(err) }),
  });
}
