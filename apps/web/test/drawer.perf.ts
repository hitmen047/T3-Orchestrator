import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Locator, type Page } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import type { DrawerApi } from '../../server/test/drawerApi';
import { installProbe, timeNextInteraction } from './browserProbe';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const origin = 'http://orchestra.test';
const executablePath = [
  process.env.T3ORCHESTRA_CHROMIUM,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', chromium.executablePath(),
].find((p) => p && fs.existsSync(p));

async function measure(page: Page, trigger: Locator, tab: string) {
  await page.evaluate(timeNextInteraction, tab);
  await trigger.click();
  return Math.round((await page.evaluate(() => window.probe.elapsed)) ?? 5000);
}

it('keeps a large drawer interactive and isolates live updates', async () => {
  if (!executablePath) throw new Error('Set T3ORCHESTRA_CHROMIUM to a local Chromium-based browser executable.');
  const { openDrawerApi } = await vi.importActual<{ openDrawerApi: (webDistDir: string) => Promise<DrawerApi> }>(
    '../../server/test/drawerFixture.ts',
  );
  const app = await openDrawerApi(dist);
  const { id, firstDeferred } = app;
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const errors: string[] = [];
    let expectStale = false;
    let supplementalPending: Promise<void> | undefined;
    let drawerPending: Promise<void> | undefined;
    let activityChars = 0;
    const requests: string[] = [];
    const workers: string[] = [];
    const patches: { chars: number; rows: number }[] = [];
    page.on('worker', (worker) => workers.push(worker.url()));
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(installProbe, { health: app.health, initial: app.cursor() });

    // No HTTP listener, running Orchestra, user profile or outbound traffic.
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      const name = url.pathname + url.search;
      const isApi = name.startsWith('/api/');
      if (isApi) requests.push(name);
      if (supplementalPending && /\?view=(links|stat)$/.test(name)) await supplementalPending;
      if (drawerPending && name.endsWith('?view=drawer')) await drawerPending;
      const response = await app.request(name, {
        method: request.method(), body: request.postData() ?? undefined,
        headers: { ...request.headers(), host: '127.0.0.1:4417' },
      });
      if (!response.ok && !(expectStale && response.status === 409 && url.searchParams.get('view') === 'patch')) {
        errors.push(name + ' ' + response.status);
      }
      const body = Buffer.from(await response.arrayBuffer());
      if (name.endsWith('?view=activity')) activityChars = body.toString().length;
      if (url.searchParams.get('view') === 'patch' && response.ok) {
        const { patch } = JSON.parse(body.toString()) as { patch: string };
        patches.push({ chars: patch.length, rows: patch.split('\n').length });
      }
      return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body });
    });

    const board = origin + '/b/' + app.slug;
    const unsubscribe = app.subscribe((event, data, cursor) => {
      void page.evaluate((m) => window.probe.stream.send(m.event, m.data, m.cursor),
        { event, data, cursor }).catch((err) => errors.push(String(err)));
    });
    const card = page.getByTitle('Inspect the large change', { exact: true });
    const tab = (name: string) => page.getByRole('tab', { name: new RegExp('^' + name) });
    const btn = (name: string) => page.getByRole('button', { name, exact: true });
    const files = page.getByRole('list', { name: 'changed files' });
    const diff = page.getByRole('region', { name: 'Unified diff' });
    await page.goto(board);
    await card.waitFor();
    // Measure the first opening on a loaded board, after the initial route
    // fetches and page rasterization. No drawer resources are warmed up.
    await page.waitForLoadState('networkidle');
    expect(requests.some((r) => /view=(drawer|links|stat|patch)/.test(r))).toBe(false);
    await page.evaluate(() => { window.probe.longTasks = []; });
    const open = [await measure(page, card, 'Review')];
    const shell = await page.evaluate(() => window.probe.frame);
    await files.waitFor();
    await page.waitForFunction(() => window.probe.filesReady !== undefined);
    const { filesReady, maxOpeningFrameGap } = await page.evaluate(() => ({
      filesReady: window.probe.filesReady, maxOpeningFrameGap: window.probe.maxOpeningFrameGap,
    }));
    expect(await files.locator('li').count()).toBe(25);
    expect(await page.getByText('+15022', { exact: true }).count()).toBeGreaterThan(0);
    expect(await page.getByText('−2158', { exact: true }).count()).toBeGreaterThan(0);
    expect(await page.locator('[id^="finding-"]').count()).toBe(6);
    expect(requests.some((r) => /view=(full|activity|patch|finding-history)/.test(r))).toBe(false);
    expect(requests).toContain('/api/tasks/' + id + '/diff?view=stat');
    const mounted = await page.evaluate(() => window.probe.renders);
    expect(Object.keys(mounted).filter((k) => k.startsWith('card-')).length).toBe(40);
    expect(Object.keys(mounted).filter((k) => k.startsWith('sortable-')).length).toBe(40);
    expect(mounted.drawer).toBeGreaterThan(0);
    expect(mounted.body).toBeGreaterThan(0);
    expect(mounted.review).toBeGreaterThan(0);
    expect(mounted.finding).toBeGreaterThan(0);
    const initialDom = await page.locator('*').count();

    await page.evaluate(() => { window.probe.renders = {}; });
    app.reportActivity(1234);
    const cursor = app.cursor();
    await page.getByText('1234 events', { exact: true }).waitFor();
    const renders = await page.evaluate(() => window.probe.renders);
    expect(Object.keys(renders).sort()).toEqual(['card-34', 'sortable-34']);

    const switches: number[] = [];
    for (let i = 0; i < 3; i++) {
      switches.push(await measure(page, tab('Deferred'), 'Deferred'));
      expect(await page.locator('[id^="finding-"]').count()).toBe(2);
      switches.push(await measure(page, tab('Active'), 'Active'));
    }
    const history = page.locator('summary').filter({ hasText: 'Addressed and dismissed' });
    await history.click();
    await page.locator('#finding-past-00').waitFor();
    expect(await page.locator('[id^="finding-past-"]').count()).toBe(10);
    await history.click();
    await page.locator('#finding-past-00').waitFor({ state: 'detached' });

    const tabs: number[] = [];
    for (const name of ['Activity', 'Overview', 'Review']) {
      tabs.push(await measure(page, tab(name), name));
      if (name === 'Activity') {
        const timeline = page.getByRole('list', { name: 'Task activity' });
        expect(activityChars).toBeGreaterThan(0);
        expect(activityChars).toBeLessThan(100_000);
        expect(await timeline.locator(':scope > li').count()).toBe(12);
        await page.getByRole('button', { name: /Show older activity/ }).click();
        expect(await timeline.locator(':scope > li').count()).toBe(24);
        expect(requests.some((r) => r.includes('/runs/') && r.endsWith('/text'))).toBe(false);
        const previous = timeline.locator(':scope > li').filter({ hasText: 'Previous run' }).first();
        await previous.getByRole('button', { name: 'Prompt sent' }).click();
        await previous.getByText(/Historical prompt/).waitFor();
        await previous.getByRole('button', { name: 'Full last message' }).click();
        await previous.getByText(/Historical result/).waitFor();
        expect(requests.filter((r) => r.includes('/runs/') && r.endsWith('/text'))).toHaveLength(1);
      }
    }
    await files.waitFor();
    for (let i = 0; i < 2; i++) {
      await btn('Close').click();
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      open.push(await measure(page, card, 'Review'));
      await files.waitFor();
    }

    await files.getByRole('button').first().click();
    await diff.waitFor();
    expect(patches).toHaveLength(1);
    expect(patches[0]!.rows).toBeLessThan(150);
    await btn('View full diff').click();
    await page.getByText('All changes', { exact: true }).waitFor();
    await diff.waitFor();
    const full = patches[1]!;
    expect(full.rows).toBe(22_874);
    expect(full.chars).toBeLessThan(1_500_000);
    expect(full.chars).toBeGreaterThan(1_000_000);
    expect(workers.some((u) => u.includes('diff.worker'))).toBe(true);
    await diff.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await diff.getByText(/changes to file 190/).first().waitFor();
    const rowCount = await diff.locator('.diff-line').count();
    expect(rowCount).toBeLessThan(40);
    const fullDom = await page.locator('*').count();
    expect(fullDom - initialDom).toBeLessThan(300);
    await btn('Split').click();
    const after = page.getByRole('region', { name: 'After changes' });
    await after.waitFor();
    await after.getByText(/changes to file 190/).first().waitFor();
    await after.evaluate((el) => { el.scrollTop = el.scrollHeight / 2; });
    await page.waitForFunction(() => {
      const panes = document.querySelectorAll('.diff-pane');
      return panes.length === 2 && panes[0]!.scrollTop > 0 && panes[0]!.scrollTop === panes[1]!.scrollTop;
    });
    expect(await page.locator('.diff-line').count()).toBeLessThan(80);
    await btn('Unified').click();
    await diff.waitFor();
    expect(await diff.evaluate((el) => el.scrollTop / el.scrollHeight)).toBeGreaterThan(0.4);

    const before = requests.length;
    await page.evaluate((c) => window.probe.stream.reconnect(c), cursor);
    await page.waitForTimeout(550);
    expect(requests.slice(before)).toEqual([]);
    await page.evaluate(() => {
      window.probe.stream.reconnect('new:1');
      window.probe.stream.reconnect('new:2');
    });
    await page.waitForTimeout(650);
    const refreshed = requests.slice(before);
    expect(refreshed.filter((r) => r.endsWith('?view=drawer'))).toHaveLength(1);
    expect(refreshed.some((r) => r.includes('view=patch') || r.includes('/t3/models'))).toBe(false);
    expect(patches).toHaveLength(2);
    const longTasks = await page.evaluate(() => window.probe.longTasks);
    console.log({ open, shell, filesReady, maxOpeningFrameGap, tabs, switches, activityChars, renders, full, initialDom, fullDom, rowCount, longTasks });

    // External commit between reading the list and requesting another file.
    // Refresh must close the old patch and leave the new one opt-in.
    await app.advanceHead();
    expectStale = true;
    await files.getByRole('button').nth(1).click();
    await btn('Refresh files').click();
    expectStale = false;
    await page.getByText('1–25 of 192', { exact: true }).waitFor();
    expect(patches).toHaveLength(2);
    const filter = page.getByRole('searchbox', { name: 'Filter changed files' });
    await filter.fill('late.ts');
    await files.getByRole('button', { name: /late.ts/ }).click();
    await diff.getByText(/newRevision = true/).waitFor();
    expect(patches).toHaveLength(3);

    await page.goto(board + '/t/8?tab=review&finding=past-66');
    await page.locator('#finding-past-66').waitFor();
    expect(requests.some((r) => r.endsWith('view=finding-history&page=6'))).toBe(true);
    await page.goto(board + '/t/8?tab=review&finding=' + firstDeferred);
    await page.locator('#finding-' + firstDeferred).waitFor();
    expect(await tab('Deferred').getAttribute('aria-selected')).toBe('true');
    // Exercise the real create/defer mutation with the server's task + board
    // pushes. Neither links nor updated board counts should refresh Git.
    await files.waitFor();
    await tab('Active').click();
    const activeId = async () => (await page.locator('li[id^="finding-"]').first().getAttribute('id'))!.slice('finding-'.length);
    const toDismiss = await activeId();
    // Neither a slow Git command nor a slow link snapshot can block the review.
    let release!: () => void;
    supplementalPending = new Promise<void>((resolve) => { release = resolve; });
    await page.goto(board + '/t/8?tab=review&finding=' + toDismiss);
    const focused = page.locator('#finding-' + toDismiss);
    try {
      await focused.getByRole('button', { name: 'Dismiss' }).waitFor();
    } finally {
      supplementalPending = undefined;
      release();
    }
    const beforeDismiss = requests.length;
    await focused.getByRole('button', { name: 'Dismiss' }).click();
    await page.getByRole('tab', { name: /Active.*5/ }).waitFor();
    expect(await history.evaluate((el) => (el.parentElement as HTMLDetailsElement).open)).toBe(false);
    expect(requests.slice(beforeDismiss).some((r) => r.includes('view=finding-history'))).toBe(false);
    const toDefer = await activeId();
    await page.goto(board + '/t/8?tab=review&finding=' + toDefer);
    await files.waitFor();
    await page.locator('#finding-' + toDefer).getByRole('button', { name: 'Create task' }).click();
    await btn('Create in Backlog').waitFor();
    await page.evaluate(() => { window.probe.renders = {}; });
    const beforeCreate = requests.length;
    await btn('Create in Backlog').click();
    await page.getByRole('tab', { name: /Deferred.*3/ }).waitFor();
    expect(await tab('Active').getAttribute('aria-selected')).toBe('true');
    await tab('Deferred').click();
    await page.getByText('Deferred to #41', { exact: false }).waitFor();
    const createRenders = await page.evaluate(() => window.probe.renders);
    expect(Object.keys(createRenders).filter((k) => k.startsWith('card-')).sort()).toEqual(['card-41', 'card-8']);
    expect(requests.slice(beforeCreate).some((r) => r.includes('/diff?'))).toBe(false);
    await page.getByText('Deferred to #41', { exact: false }).click();
    await page.getByText('Finding from', { exact: true }).waitFor();
    await page.getByRole('button', { name: /#8 Inspect the large change/ }).click();
    await page.getByText('Deferred to #41', { exact: false }).waitFor();
    // While the source drawer is closed, a different client transfers an
    // open finding. The link must wait for the fresh list before choosing
    // its tab even though the old list is still present in the query cache.
    await tab('Active').click();
    const remoteFinding = await activeId();
    await btn('Close').click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    app.deferToSeventhTask(remoteFinding);
    await page.getByTitle('Sample card 7', { exact: true }).click();
    await page.getByText('Finding from', { exact: true }).waitFor();
    drawerPending = new Promise<void>((resolve) => { release = resolve; });
    try {
      await page.getByRole('button', { name: /#8 Inspect the large change/ }).click();
      await page.waitForURL('**/t/8?*finding=*');
      await page.getByRole('dialog').getByRole('tab', { name: /^Review/, selected: true }).waitFor();
    } finally {
      drawerPending = undefined;
      release();
    }
    await page.getByText('Deferred to #7', { exact: false }).waitFor();
    expect(await tab('Deferred').getAttribute('aria-selected')).toBe('true');

    // A different review on the same board, with a 26-file change.
    await btn('Close').click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    const beforeMedium = requests.length;
    const medium = await measure(page, page.getByTitle('Sample card 24', { exact: true }), 'Review');
    await page.getByText('1–25 of 26', { exact: true }).waitFor();
    expect(requests.slice(beforeMedium).some((r) => /view=(patch|full)/.test(r))).toBe(false);
    await btn('Next changed files').click();
    expect(await files.locator('li').count()).toBe(1);
    await btn('View full diff').click();
    await diff.waitFor();
    const mediumDiff = patches.at(-1)!;
    console.log({ medium, mediumDiff });
    expect(medium).toBeLessThan(200);
    expect(mediumDiff.rows).toBe(4_200);
    const beforeTick = requests.length;
    await page.evaluate(() => { window.probe.renders = {}; });
    app.reportActivity(2345);
    await page.getByText('2345 events', { exact: true }).waitFor();
    expect(await page.evaluate(() => Object.keys(window.probe.renders).sort())).toEqual(['card-34', 'sortable-34']);
    expect(requests.slice(beforeTick).some((r) => r.includes('/diff?'))).toBe(false);

    // Backlog cards still support selection, opening and editing manual
    // context. These operations should never read or invalidate Git.
    await btn('Close').click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    const beforeBacklog = requests.length;
    const select = (n: number) => page.getByRole('checkbox', { name: 'Select #' + n, exact: true });
    await select(4).click();
    await select(6).click({ modifiers: ['Shift'] });
    await page.getByText('3 selected', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByText('3 selected', { exact: true }).waitFor({ state: 'detached' });
    const backlog = await measure(page, page.getByTitle('Sample card 6', { exact: true }), 'Overview');
    await page.getByText('No linked tasks.', { exact: true }).waitFor();
    await btn('Add context').click();
    await btn('Add context task').click();
    await page.getByPlaceholder('Search tasks…').fill('Inspect the large change');
    await page.getByRole('button', { name: /#8.*Inspect the large change/ }).click();
    await page.keyboard.press('Escape');
    const note = 'Verify ordering on the source branch';
    await page.getByPlaceholder('What should the agents check? (optional)').fill(note);
    await btn('Save context').click();
    await page.getByText(note, { exact: true }).waitFor();
    await btn('Edit context').waitFor();
    expect(requests.slice(beforeBacklog).some((r) => r.includes('/diff?'))).toBe(false);
    console.log({ backlog });
    expect(backlog).toBeLessThan(200);
    // With workers blocked, small files still work. A large patch must be
    // available to download without parsing it on the UI thread.
    await page.addInitScript(() => {
      Object.defineProperty(window, 'Worker', { value: class { constructor() { throw new Error('Blocked'); } } });
    });
    await page.goto(board + '/t/8');
    await files.getByRole('button').first().click();
    await diff.waitFor();
    await btn('View full diff').click();
    await btn('Download patch').waitFor();
    expect(await page.locator('.diff-line').count()).toBe(0);
    unsubscribe();
    expect(errors).toEqual([]);
    expect(Math.max(...open)).toBeLessThan(200);
    expect(Math.max(...tabs)).toBeLessThan(100);
    expect(Math.max(...switches)).toBeLessThan(50);
    expect(maxOpeningFrameGap).toBeLessThan(200);
    expect(Math.max(0, ...longTasks)).toBeLessThan(500);
  } finally {
    app.close();
    await browser?.close();
  }
}, 90_000);
