import type { BoardView, MilestoneView, TaskBoardView, TaskView } from '@t3-orchestra/shared';
import { createContext, useContext, type ReactNode } from 'react';
import type { selectBoardTasks } from '@/api/tasks';
import type { useTaskActions } from '@/components/tasks/useTaskActions';

export type DrawerTab = 'overview' | 'activity' | 'review';

/** One page of a task's design options. */
export interface DesignOptionRef {
  round: number;
  file: string;
}

/** The board's views; every one but 'board' (the Kanban) has its own path segment, /b/:slug/<view>. */
export const BOARD_MODES = ['board', 'plans', 'overview', 'roadmap', 'insights', 'ideas', 'marketing', 'security', 'context'] as const;
export type BoardMode = (typeof BOARD_MODES)[number];

export function boardModeFrom(segment: string | undefined): BoardMode {
  return BOARD_MODES.find((m) => m !== 'board' && m === segment) ?? 'board';
}

/** Base path of a board view: /b/:slug or /b/:slug/<view>. */
export function boardModePath(slug: string, mode: BoardMode): string {
  return mode === 'board' ? `/b/${slug}` : `/b/${slug}/${mode}`;
}

export interface BoardContextValue extends BoardControls {
  board: BoardView;
  tasks: TaskView[];
  /** Full task data is only for views which need the whole list. */
  activeTasks: TaskView[];
  activeCount: number;
}

export interface BoardControls {
  board: TaskBoardView;
  pauseAll: boolean;
  /** The board's milestones in order. */
  milestones: MilestoneView[];
  openTask: (task: Pick<TaskView, 'number'>, tab?: DrawerTab, findingId?: string) => void;
  /** Opens the task's design options full screen, optionally at one option. */
  openDesigns: (task: TaskView, at?: DesignOptionRef) => void;
  /** Opens the plan composer, optionally with a prepared prompt. */
  openPlanComposer: (prompt?: string) => void;
  run: ReturnType<typeof useTaskActions>['run'];
  runMany: ReturnType<typeof useTaskActions>['runMany'];
}

export const BoardContext = createContext<BoardContextValue | null>(null);

type BoardData = ReturnType<typeof selectBoardTasks>;
export const BoardControlsContext = createContext<BoardControls | null>(null);
export const TaskDirectoryContext = createContext<BoardData['directory']>([]);
export const ActiveSlotsContext = createContext<BoardData['slots']>([]);

export function BoardProvider({ controls, data, value, children }: {
  controls: BoardControls;
  data: BoardData;
  value: BoardContextValue;
  children: ReactNode;
}) {
  return (
    <BoardControlsContext.Provider value={controls}>
      <ActiveSlotsContext.Provider value={data.slots}>
        <TaskDirectoryContext.Provider value={data.directory}>
          <BoardContext.Provider value={value}>{children}</BoardContext.Provider>
        </TaskDirectoryContext.Provider>
      </ActiveSlotsContext.Provider>
    </BoardControlsContext.Provider>
  );
}

export function useTaskDirectory() {
  return useContext(TaskDirectoryContext);
}

/** Some card controls are also used outside the board. */
export function useOptionalBoardControls() {
  return useContext(BoardControlsContext);
}

export function useBoardControls() {
  const ctx = useOptionalBoardControls();
  if (!ctx) throw new Error('useBoardControls must be used inside a board');
  return ctx;
}

/** "M2" for a milestone. */
export const milestoneKey = (m: Pick<MilestoneView, 'number'>) => `M${m.number}`;

export function useBoardContext(): BoardContextValue {
  const ctx = useContext(BoardContext);
  if (!ctx) throw new Error('useBoardContext must be used inside a board');
  return ctx;
}
