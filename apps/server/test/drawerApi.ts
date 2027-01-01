import type { HealthView } from '@t3-orchestra/shared';

/** In-process test boundary: keep Node's server globals out of the browser TypeScript project. */
export interface DrawerApi {
  id: string;
  slug: string;
  firstDeferred: string;
  health: HealthView;
  cursor: () => string;
  request: (path: string, init: RequestInit) => Promise<Response>;
  subscribe: (send: (event: string, data: unknown, cursor: string) => void) => () => void;
  reportActivity: (count: number) => void;
  deferToSeventhTask: (findingId: string) => void;
  advanceHead: () => Promise<void>;
  close: () => void;
}
