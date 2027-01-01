import type { FindingView, TaskActivityView, TaskDetailView, TaskDrawerData, TaskLinkView } from '@t3-orchestra/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { Bus } from '../src/bus.ts';
import { createApp } from '../src/http/app.ts';
import { seedDrawer } from './drawerFixture.ts';
import { setup, type Harness } from './harness.ts';

let h: Harness;
afterEach(() => h?.cleanup());

describe('drawer reads', () => {
  it('serves compact review data and independent histories without changing the full API', async () => {
    h = await setup({ board: { aiReview: true, maxFixRounds: 0, mergeStrategy: 'manual' } });
    const { id } = await seedDrawer(h);
    const app = createApp({ engine: h.engine, port: 4417 });
    const get = (query = '') => app.request('/api/tasks/' + id + query, { headers: { host: 'localhost:4417' } });
    const legacy = await (await get()).json() as TaskDetailView;
    const drawer = await (await get('?view=drawer')).json() as TaskDrawerData;
    const activity = await (await get('?view=activity')).json() as TaskActivityView;
    const links = await (await get('?view=links')).json() as TaskLinkView[];
    expect(legacy.stage).toBe('human_review');
    expect(legacy.findingsList).toHaveLength(78);
    expect(legacy.runs).toHaveLength(31);
    expect(drawer.findingsList.filter((f) => f.status === 'open')).toHaveLength(6);
    expect(drawer.findingsList.filter((f) => f.status === 'deferred')).toHaveLength(2);
    expect(drawer.historyIds).toHaveLength(70);
    expect(drawer.runs).toHaveLength(31);
    expect(drawer.runs.every((r) => !('promptText' in r || 'resultRaw' in r || 'resultJson' in r))).toBe(true);
    expect(drawer).not.toHaveProperty('links');
    expect(drawer).not.toHaveProperty('events');
    expect(drawer.lastResult).toEqual(legacy.lastResult);
    expect(JSON.stringify(drawer).length).toBeLessThan(JSON.stringify(legacy).length / 10);
    expect(activity.events).toEqual(legacy.events);
    expect(activity.runs).toEqual(legacy.runs.map(({ resultJson, resultRaw, promptText, instructionUpdates, ...run }) => ({
      ...run, hasPrompt: !!promptText, hasResult: !!resultRaw,
      instructionUpdates: (instructionUpdates ?? []).map(({ id, target }) => ({ id, target })),
    })));
    expect(JSON.stringify(activity).length).toBeLessThan(JSON.stringify(legacy).length / 10);
    const historical = legacy.runs.find((r) => r.id === 'run-28')!;
    expect(await (await get('/runs/run-28/text')).json()).toEqual({
      promptText: historical.promptText, resultRaw: historical.resultRaw,
    });
    const other = h.newTask({ title: 'Another task' });
    expect((await app.request('/api/tasks/' + other.id + '/runs/run-28/text', { headers: { host: 'localhost:4417' } })).status).toBe(404);
    expect(links).toEqual(legacy.links);
    const archived = await (await get('?view=finding-history&page=6')).json() as FindingView[];
    expect(archived.map((f) => f.id)).toEqual(drawer.historyIds.slice(60));
    expect((await get('?view=finding-history&page=-1')).status).toBe(400);
    expect(await (await get('?view=finding-history&page=7')).json()).toEqual([]);
  });

  it('identifies missed events and server restarts through the SSE handshake', async () => {
    h = await setup();
    const app = createApp({ engine: h.engine, port: 4417 });
    const handshake = async () => {
      const res = await app.request('/api/stream', { headers: { host: 'localhost:4417' } });
      const reader = res.body!.getReader();
      const message = new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      expect(message).toContain('event: health');
      return /^id: (.+)$/m.exec(message)?.[1];
    };
    const start = await handshake();
    expect(start).toBe(h.ctx.bus.cursor);
    expect(await handshake()).toBe(start);
    h.newTask({ title: 'While disconnected' });
    expect(await handshake()).not.toBe(start);
    expect(new Bus().cursor).not.toBe(start);
  });
});
