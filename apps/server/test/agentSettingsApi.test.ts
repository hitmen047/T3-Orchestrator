import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { T3ModelCatalogView } from '@t3-orchestra/shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/client.ts';
import { boards, runs, settings, tasks } from '../src/db/schema.ts';
import { boardView, taskDetailView } from '../src/db/views.ts';
import { createApp } from '../src/http/app.ts';
import { SettingsStore } from '../src/settings.ts';
import { implDone, setup, type Harness } from './harness.ts';

const executor = { executorProvider: 'codex', executorModel: 'gpt-5.5', executorEffort: 'high' };
const reviewer = { reviewerProvider: 'claudeAgent', reviewerModel: 'claude-opus-5-5', reviewerEffort: 'medium' };

/** Build a real pre-feature database using the released migrations and Drizzle's own ledger. */
function oldDatabase(tmp: string, version: number) {
  const source = path.resolve(import.meta.dirname, '../drizzle');
  const migrationsFolder = path.join(tmp, 'drizzle');
  const journal = JSON.parse(fs.readFileSync(path.join(source, 'meta/_journal.json'), 'utf8'));
  journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= version);
  expect(journal.entries.at(-1).tag).toBe(['0015_plan_specs', '0016_orchestra_agent_settings', '0017_task_instructions'][version - 15]);
  fs.mkdirSync(path.join(migrationsFolder, 'meta'), { recursive: true });
  fs.writeFileSync(path.join(migrationsFolder, 'meta/_journal.json'), JSON.stringify(journal));
  for (const { tag } of journal.entries) {
    fs.copyFileSync(path.join(source, `${tag}.sql`), path.join(migrationsFolder, `${tag}.sql`));
  }
  const file = path.join(tmp, 'old.sqlite');
  const old = new Database(file);
  try {
    migrate(drizzle(old), { migrationsFolder });
    old.exec(`
      INSERT INTO boards (id, name, slug, short, project_path, base_branch, default_provider, default_model,
        planner_model, reviewer_model, next_task_number, created_at, updated_at)
      VALUES ('b', 'Old board', 'old', 'abcd', 'project', 'main', 'old-account', 'old-model',
        'planner', 'reviewer', 8, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      INSERT INTO tasks (id, board_id, number, title, position, stage, thread_id, branch, worktree_path,
        provider_override, model_override, skip_ai_review, created_at, updated_at)
      VALUES ('t', 'b', 7, 'Old task', 100, 'human_review', 'old-thread', 'topic', 'work tree',
        'other-account', 'other-model', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      INSERT INTO runs (id, board_id, task_id, kind, thread_role, thread_id, status, prompt_text, launch, started_at)
      VALUES ('r', 'b', 't', 'implement', 'task', 'old-thread', 'completed', 'Old prompt',
        '{"project":"project","title":"Old task","provider":"other-account","model":"other-model"}', CURRENT_TIMESTAMP);
      INSERT INTO settings (key, value) VALUES ('boardDefaults', '{"maxParallel":4,"plannerModel":"custom-planner"}');
      INSERT INTO review_findings (id, task_id, run_id, round, severity, title, status)
      VALUES ('f', 't', 'r', 1, 'major', 'Old finding', 'open'), ('closed', 't', 'r', 1, 'nit', 'Old nit', 'dismissed');
    `);
  } finally {
    old.close();
  }
  return file;
}

it.each([15, 16, 17])('migrates 00%d in place and reopens it without losing selections, instructions, thread links or run history', (version) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra old db '));
  try {
    const file = oldDatabase(tmp, version);
    for (let i = 0; i < 2; i++) {
      const db = openDb(file);
      try {
        expect(db.$client.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.$client.pragma('foreign_key_check')).toEqual([]);
        expect(boardView(db, db.select().from(boards).get()!)).toMatchObject({
          defaultProvider: 'old-account', defaultModel: 'old-model', plannerModel: 'planner', reviewerModel: 'reviewer',
          agentSettings: i === 0 ? null : executor, nextTaskNumber: 8, findingsAssistant: null,
        });
        expect(taskDetailView(db, 't', { staleAfterMinutes: 15 })).toMatchObject({
          number: 7, stage: 'human_review', threadId: 'old-thread', branch: 'topic', worktreePath: 'work tree',
          taskInstructions: i ? 'Shared' : '', reviewInstructions: i ? 'Reviewer' : '', instructionsVersion: i,
          providerOverride: 'other-account', modelOverride: 'other-model', skipAiReview: true, agentSettings: null,
          runs: [{ status: 'completed', promptText: 'Old prompt', agentRun: null }],
          links: [], originNumbers: [], findingCheck: null, findings: { open: { major: 1 }, deferred: 0 },
          findingsList: expect.arrayContaining([expect.objectContaining({ id: 'f', status: 'open' }), expect.objectContaining({ id: 'closed', status: 'dismissed' })]),
        });
        expect(db.select().from(runs).get()!.launch).toMatchObject({ provider: 'other-account', model: 'other-model' });
        expect(new SettingsStore(db).get().boardDefaults).toMatchObject({ maxParallel: 4, plannerModel: 'custom-planner' });
        expect(db.select().from(runs).get()!.instructionUpdates).toBeNull();
        if (i === 0) {
          db.update(boards).set({ agentSettings: executor }).run();
          db.update(tasks).set({ taskInstructions: 'Shared', reviewInstructions: 'Reviewer', instructionsVersion: 1 }).run();
        }
      } finally {
        db.$client.close();
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
});

function client(h: Harness) {
  // Hono in-process only. No port is opened and no requests reach a running Orchestra.
  const port = 48472;
  const app = createApp({ engine: h.engine, port });
  return async (method: string, url: string, body?: unknown, status = method === 'POST' ? 201 : 200) => {
    const res = await app.request(url, {
      method,
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'x-t3orchestra': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = JSON.parse(await res.text());
    expect(res.status, `${method} ${url} ${JSON.stringify(body)}: ${result.error?.message ?? res.status}`).toBe(status);
    return result;
  };
}

describe('agent settings API', () => {
  let h: Harness;
  let call: ReturnType<typeof client>;
  let board: string;
  beforeEach(async () => {
    h = await setup();
    call = client(h);
    board = `/api/boards/${h.board.id}`;
  });
  afterEach(() => h?.cleanup());

  it('refreshes per-account model options and withholds adapter errors from the client', async () => {
    const read = vi.spyOn(h.ctx.t3, 'agentCatalog');
    await call('GET', '/api/t3/models');
    expect(read).not.toHaveBeenCalled();
    const catalog: T3ModelCatalogView = await call('GET', '/api/t3/agent-models?refresh=1&model=gpt-5.5&model=custom%2Flarge');
    expect(read).toHaveBeenCalledWith(true, ['gpt-5.5', 'custom/large']);
    await call('GET', '/api/t3/agent-models?model=--wait', undefined, 400);
    await call('GET', '/api/t3/agent-models?' + 'model=x&'.repeat(7), undefined, 400);
    expect(catalog.capabilities).toMatchObject({ startSelection: true, startOptions: true, configure: true, configureOptions: true });
    const levels = (id: string) => catalog.providers.find((p) => p.id === id)?.models.find((m) => m.slug === 'gpt-5.5')?.effort;
    expect(levels('codex')).toMatchObject({ id: 'reasoningEffort', values: expect.arrayContaining(['low', 'high']) });
    expect(levels('codex-work')).toEqual({ id: 'reasoningEffort', values: ['medium', 'high'] });
    read.mockRejectedValueOnce(new Error('private account details'));
    const failure = await call('GET', '/api/t3/agent-models?refresh=1', undefined, 503);
    expect(failure.error.code).toBe('T3_UNAVAILABLE');
    expect(JSON.stringify(failure)).not.toContain('private account details');
    read.mockRestore();
  });

  it('round-trips separate subagent lists and checks exact pairs, even for a later entry or inactive role', async () => {
    const workers = [
      { provider: 'codex', model: 'gpt-5.5', effort: 'low' },
      { provider: 'codex', model: 'gpt-5.5-mini' },
      { provider: 'claudeAgent', model: '$auto' },
    ];
    const reviewers = [{ provider: 'codex-work', model: '$auto' }, { provider: 'claudeAgent', model: 'claude-sonnet-5-5' }];
    const settings = { subagentMode: 'instruction', subagentTargets: workers, reviewerSubagentMode: 'instruction',
      reviewerSubagentTargets: reviewers, maxReviewerSubagents: 1, reviewerSubagentRoles: 'Architecture' };
    await call('PATCH', board, { agentSettings: settings });
    expect((await call('GET', board)).agentSettings).toEqual(settings);
    const created = await call('POST', `${board}/tasks`, { title: 'New card', agentSettings: settings });
    const task = `/api/tasks/${created.id}`;
    expect((await call('GET', task)).agentSettings).toEqual(settings);
    for (const bad of [
      { reviewerSubagentTargets: [...reviewers, { provider: 'codex-work', model: 'gpt-5.5', effort: 'low' }] },
      { subagentTargets: [...workers, { provider: 'codex-work', model: 'gpt-5.5-mini' }] },
      { subagentTargets: [{ provider: 'missing', model: '$auto' }] },
      { reviewerSubagentMode: 'ask-off', reviewerSubagentTargets: [{ provider: 'missing', model: '$auto' }] },
      { reviewerSubagentMode: 'managed' },
      { subagentTargets: [{ provider: 'codex', model: '$auto', effort: 'high' }] },
    ]) await call('PATCH', task, { title: 'Invalid', agentSettings: bad }, 400);
    expect(await call('GET', task)).toMatchObject({ title: 'New card', agentSettings: settings });
    const read = vi.spyOn(h.fake, 'agentCatalog').mockRejectedValue(new Error('offline'));
    await call('PATCH', task, { agentSettings: { reviewerSubagentMode: 'ask-off' } });
    expect(read).not.toHaveBeenCalled();
    expect((await call('GET', task)).agentSettings).toEqual({ ...settings, reviewerSubagentMode: 'ask-off' });
    await call('PATCH', task, { agentSettings: { reviewerSubagentMode: 'instruction' } }, 400);
    read.mockRestore();
    await call('PATCH', task, { agentSettings: { reviewerSubagentTargets: null, subagentTargets: null } });
    expect(h.view(created.id).agentSettings).toMatchObject({ reviewerSubagentMode: 'ask-off', subagentMode: 'instruction' });
    expect(h.view(created.id).agentSettings).not.toHaveProperty('subagentTargets');
    expect(h.view(created.id).agentSettings).not.toHaveProperty('reviewerSubagentTargets');
  });

  it('persists background mode only on its task and accepts sparse edits without model discovery', async () => {
    const read = vi.spyOn(h.ctx.t3, 'agentCatalog');
    const settings = { backgroundMode: true, skipAiReview: true };
    const { id } = await call('POST', `${board}/tasks`, { title: 'Work quietly', agentSettings: settings });
    const task = `/api/tasks/${id}`;
    expect((await call('GET', task)).agentSettings).toEqual(settings);
    expect((await call('POST', `${board}/tasks`, { title: 'Other' })).agentSettings).toBeNull();
    await call('PATCH', board, { agentSettings: { backgroundMode: true } }, 400);
    await call('PATCH', task, { agentSettings: { backgroundMode: 'true' } }, 400);
    await call('PATCH', task, { priority: 'high' });
    expect(h.view(id).agentSettings).toEqual(settings);
    await call('PATCH', task, { agentSettings: { backgroundMode: false } });
    expect(h.view(id).agentSettings).toEqual({ ...settings, backgroundMode: false });
    await call('PATCH', task, { agentSettings: { backgroundMode: null } });
    expect(h.view(id).agentSettings).toEqual({ skipAiReview: true });
    expect(read).not.toHaveBeenCalled();
  });

  it('round-trips board defaults and sparse task settings, including explicit false and provider defaults', async () => {
    const defaults = { ...executor, ...reviewer, subagentMode: 'instruction', maxSubagents: 2, subagentRoles: 'Read docs' };
    const created = await call('POST', '/api/boards', { name: 'Two roles', projectPath: h.repo, agentSettings: defaults });
    expect(created.agentSettings).toEqual(defaults);
    const url = `/api/boards/${created.id}`;
    const inherited = await call('POST', `${url}/tasks`, { title: 'Old client' });
    const overrides = { executorEffort: '$default', subagentMode: 'default', skipAiReview: false };
    const own = await call('POST', `${url}/tasks`, { title: 'New client', agentSettings: overrides });
    expect(own.agentSettings).toEqual(overrides);
    await call('PATCH', url, { agentSettings: { executorEffort: 'low', reviewerEffort: null } });
    const { reviewerEffort, ...remaining } = defaults;
    expect((await call('GET', url)).agentSettings).toEqual({ ...remaining, executorEffort: 'low' });
    expect(h.task(inherited.id).agentSettings).toBeNull();
    expect(h.task(own.id).agentSettings).toEqual(overrides);
    const task = `/api/tasks/${own.id}`;
    await call('PATCH', task, { priority: 'high' });
    expect((await call('GET', task)).agentSettings).toEqual(overrides);
    await call('PATCH', task, { agentSettings: { executorEffort: null, skipAiReview: true } });
    expect(h.task(own.id)).toMatchObject({ skipAiReview: true, agentSettings: { subagentMode: 'default', skipAiReview: true } });
    expect(h.task(own.id).agentSettings).not.toHaveProperty('executorEffort');
    const reset = await call('PATCH', task, { agentSettings: null });
    expect(reset).toMatchObject({ agentSettings: null, skipAiReview: false, priority: 'high' });
    expect(h.fake.calls.filter((c) => ['start', 'configure', 'send'].includes(c.op))).toEqual([]);
  });

  it('keeps legacy fields usable alongside new options and when review is off on the board', async () => {
    await call('PATCH', board, { aiReview: false, defaultProvider: 'codex', defaultModel: 'gpt-5.5' });
    const legacy = { providerOverride: 'claudeAgent', modelOverride: 'claude-opus-5-5', skipAiReview: true };
    const old = await call('POST', `${board}/tasks`, { title: 'Legacy', ...legacy });
    expect(old).toMatchObject(legacy);
    const task = `/api/tasks/${old.id}`;
    expect(await call('PATCH', task, { agentSettings: { executorEffort: 'high' } })).toMatchObject(legacy);
    const changed = await call('PATCH', task, { skipAiReview: false, providerOverride: null, modelOverride: null });
    expect(changed).toMatchObject({ skipAiReview: false, providerOverride: null, modelOverride: null, agentSettings: { executorEffort: 'high' } });
    expect((await call('GET', board)).aiReview).toBe(false);
    await call('PATCH', task, { agentSettings: { ...executor, skipAiReview: true } });
    expect(h.task(old.id)).toMatchObject({ providerOverride: 'codex', modelOverride: 'gpt-5.5', skipAiReview: true });
    await call('PATCH', task, { agentSettings: { executorProvider: null, executorModel: null, skipAiReview: null } });
    expect(h.task(old.id)).toMatchObject({ providerOverride: null, modelOverride: null, skipAiReview: false });
  });

  it('leaves unrelated edits and a reset available when the selected account disappears', async () => {
    const created = await call('POST', `${board}/tasks`, { title: 'Keep my choice', agentSettings: executor });
    const task = `/api/tasks/${created.id}`;
    const catalog = await h.fake.modelCatalog();
    h.fake.modelCatalog = async () => ({ ...catalog, providers: catalog.providers.filter((p) => p.id !== 'codex') });
    await call('PATCH', task, { priority: 'high' });
    expect((await call('GET', task)).agentSettings).toEqual(executor);
    expect(await call('PATCH', task, { agentSettings: null })).toMatchObject({
      agentSettings: null, providerOverride: null, modelOverride: null, priority: 'high',
    });
  });

  it('can change just the advisory count or roles while inheriting an account', async () => {
    await call('PATCH', board, { agentSettings: { subagentMode: 'instruction', subagentProvider: 'codex', subagentModel: 'gpt-5.5' } });
    const task = await call('POST', `${board}/tasks`, { title: 'Inherited advice' });
    await call('PATCH', `/api/tasks/${task.id}`, { agentSettings: { maxSubagents: 2 } });
    await call('PATCH', `/api/tasks/${task.id}`, { agentSettings: { subagentRoles: 'Read docs' } });
    expect(h.task(task.id).agentSettings).toEqual({ maxSubagents: 2, subagentRoles: 'Read docs' });
  });

  it('rechecks inherited effort on a model change and accepts a simultaneous provider-default reset', async () => {
    await call('PATCH', board, { agentSettings: executor });
    const created = await call('POST', `${board}/tasks`, { title: 'Different model' });
    const task = `/api/tasks/${created.id}`;
    // Mini supports only low and medium. Haiku has no effort control in the fake catalog.
    await call('PATCH', task, { agentSettings: { executorModel: 'gpt-5.5-mini' } }, 400);
    await call('PATCH', task, { agentSettings: { executorProvider: 'claudeAgent', executorModel: 'claude-haiku-5-5' } }, 400);
    expect(h.task(created.id).agentSettings).toBeNull();
    const agentSettings = { executorModel: 'gpt-5.5-mini', executorEffort: '$default' };
    expect((await call('PATCH', task, { agentSettings })).agentSettings).toEqual(agentSettings);
    expect((await call('GET', board)).agentSettings).toEqual(executor);
  });

  it('checks legacy model fields and null resets that expose an incompatible inherited level', async () => {
    await call('PATCH', board, {
      defaultProvider: 'codex', defaultModel: 'gpt-5.5',
      agentSettings: { executorEffort: 'high', reviewerEffort: 'high' },
    });
    await call('PATCH', board, { defaultModel: 'gpt-5.5-mini' }, 400);
    await call('PATCH', board, { reviewerModel: 'gpt-5.5-mini' }, 400);
    await call('POST', `${board}/tasks`, { title: 'Bad', modelOverride: 'gpt-5.5-mini' }, 400);
    const created = await call('POST', `${board}/tasks`, { title: 'Mixed versions' });
    const task = `/api/tasks/${created.id}`;
    await call('PATCH', task, { modelOverride: 'gpt-5.5-mini' }, 400);
    await call('PATCH', task, { modelOverride: 'gpt-5.5-mini', agentSettings: { executorEffort: 'low' } });
    await call('PATCH', task, { agentSettings: { executorEffort: null } }, 400);
    expect(h.task(created.id)).toMatchObject({ agentSettings: { executorEffort: 'low' }, modelOverride: 'gpt-5.5-mini' });
    await call('PATCH', task, { modelOverride: null, agentSettings: { executorEffort: null } });
    expect(h.task(created.id).agentSettings).toBeNull();
    expect(await call('GET', board)).toMatchObject({ defaultModel: 'gpt-5.5', reviewerModel: null });
  });

  it('resolves inherited model IDs for searches and validates the command that will actually run', async () => {
    await call('PATCH', board, { aiReview: false, agentSettings: executor });
    const task = await call('POST', `${board}/tasks`, { title: 'Existing thread' });
    const route = `/api/tasks/${task.id}`;
    await call('POST', route + '/actions/start', {}, 200);
    await h.finish(task.id, implDone());
    const catalog = await h.fake.agentCatalog();
    const read = vi.spyOn(h.fake, 'agentCatalog').mockResolvedValue({
      ...catalog, capabilities: { startSelection: true, startOptions: false, configure: true, configureOptions: true },
    });
    await call('PATCH', route, { agentSettings: { executorEffort: 'medium' } });
    expect(read).toHaveBeenCalledWith(false, ['gpt-5.5']);
    await call('POST', `${board}/tasks`, { title: 'New thread', agentSettings: { executorEffort: 'medium' } }, 400);
    read.mockResolvedValue({ ...catalog, capabilities: { startSelection: true, startOptions: true, configure: true, configureOptions: false } });
    await call('PATCH', route, { agentSettings: { executorEffort: 'low' } }, 400);
    expect(h.task(task.id).agentSettings?.executorEffort).toBe('medium');
    await call('POST', route + '/actions/request-changes', { text: 'Blocked' }, 200);
    expect(h.task(task.id).stage).toBe('failed');
    await call('PATCH', route, { agentSettings: { executorEffort: 'low' } });
    expect(h.task(task.id).agentSettings?.executorEffort).toBe('low');
    expect(h.fake.calls.filter((c) => c.op === 'send')).toHaveLength(0);
  });

  it('rejects invalid types, unsupported controls and incompatible selections without partial writes', async () => {
    await call('PATCH', board, { agentSettings: executor });
    const created = await call('POST', `${board}/tasks`, { title: 'Valid', agentSettings: reviewer });
    for (const agentSettings of [
      { maxSubagents: 0 }, { maxSubagents: 21 }, { maxSubagents: 1.5 }, { subagentRoles: 'x'.repeat(301) },
      { skipAiReview: 'false' }, { executorProvider: '--wait' }, { executorEffort: ['high'] }, { option: 'mode=full-access' },
      { subagentMode: 'off' }, { subagentMode: 'managed' }, { executorProvider: 'gone' },
      { executorModel: 'claude-opus-5-5' }, { executorEffort: 'invented' }, { reviewerEffort: 'invented' },
      { subagentMode: 'instruction', subagentProvider: 'codex', subagentModel: 'gpt-5.5', subagentEffort: 'invented' },
    ]) {
      const result = await call('PATCH', `/api/tasks/${created.id}`, { title: 'Do not save', agentSettings }, 400);
      expect(result.error.code).toBe('VALIDATION');
    }
    await call('POST', `${board}/tasks`, { title: 'Bad', agentSettings: { executorEffort: 'invented' } }, 400);
    await call('PATCH', board, { name: 'Do not save', agentSettings: { executorModel: 'unknown' } }, 400);
    expect(await call('GET', board)).toMatchObject({ name: h.board.name, agentSettings: executor });
    expect(await call('GET', `${board}/tasks`)).toMatchObject([{ title: 'Valid', agentSettings: reviewer }]);
  });

  it('merges app defaults across requests and preserves settings owned by other features', async () => {
    h.db.insert(settings).values([
      { key: 'boardDefaults', value: { futurePreference: { pinned: true } } },
      { key: 'otherFeature', value: { untouched: 1 } },
    ]).run();
    await call('PATCH', '/api/settings', { boardDefaults: { agentSettings: executor } });
    await call('PATCH', '/api/settings', { boardDefaults: { maxParallel: 5, agentSettings: { executorEffort: null, ...reviewer } } });
    expect(new SettingsStore(h.db).get().boardDefaults).toMatchObject({
      maxParallel: 5, agentSettings: { executorProvider: 'codex', executorModel: 'gpt-5.5', ...reviewer },
    });
    const saved = Object.fromEntries(h.db.select().from(settings).all().map((r) => [r.key, r.value]));
    expect(saved).toMatchObject({ boardDefaults: { futurePreference: { pinned: true } }, otherFeature: { untouched: 1 } });
    expect(saved.boardDefaults).not.toHaveProperty('agentSettings.executorEffort');
  });
});
