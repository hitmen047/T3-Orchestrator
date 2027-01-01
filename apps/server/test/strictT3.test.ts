// Opt-in Windows integration test. Uses the installed T3 executable, an empty T3 home,
// a disposable Git project and scripted subscription replies. Never starts a paid model.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execa } from 'execa';
import { expect, it, vi } from 'vitest';
import { AUTO_MODEL, STRICT_MODEL, type FindingDraftView, type T3ModelCatalogView, type TaskView } from '@t3-orchestra/shared';
import { taskDetailView } from '../src/db/views.ts';
import { Engine } from '../src/engine/engine.ts';
import { runAction } from '../src/engine/actions.ts';
import { patchTask } from '../src/engine/tasks.ts';
import { createApp } from '../src/http/app.ts';
import { adapterCommand } from '../src/strict/accounts.ts';
import * as cli from '../src/strict/cli.ts';
import { CliT3Client, readServerRuntime } from '../src/t3/CliT3Client.ts';
import { defaultCliPath } from '../src/t3/launcher.ts';
import { setup } from './harness.ts';

it.runIf(process.platform === 'win32' && process.env.T3ORCHESTRA_ACP_SMOKE === '1')(
  'runs a strict card through stock T3, the compiled local ACP command and a real Git worktree', async () => {
    const h = await setup({ board: { aiReview: true, autoApproveBelow: null } });
    const { binary, entry } = adapterCommand();
    const provider = 'orchestra-test';
    const cliPath = defaultCliPath(h.ctx.config.t3Home);
    const home = path.join(h.tmp, 'isolated-t3');
    const user = path.join(home, 'userdata');
    fs.mkdirSync(user, { recursive: true });
    const disabled = ['codex', 'claudeAgent', 'cursor', 'opencode', 'githubCopilot', 'antigravity', 'fx', 'kiro', 'pi', 'muse'];
    const providerInstances = {
      ...Object.fromEntries(disabled.map((driver) => [driver, { driver, enabled: false, config: {} }])),
      [provider]: { driver: 'acpRegistry', displayName: 'Orchestra', enabled: true,
        config: { source: 'local', commandPath: binary, commandArgs: [entry] } },
    };
    fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({
      providerInstances, defaultModelSelection: { instanceId: provider, model: STRICT_MODEL },
      enableProviderUpdateChecks: false, autoUpdateProviders: false, telemetryEnabled: false,
    }), { flag: 'wx' });
    vi.stubEnv('T3CODE_HOME', home);
    const api = new CliT3Client({ t3Home: home, cliPath: () => cliPath });
    const launcher = api.getLauncher();
    let stop: (() => Promise<void>) | undefined;
    let engine: Engine | undefined;
    try {
      if (!fs.existsSync(entry) || launcher?.kind !== 'direct' || launcher.env.T3CODE_HOME !== home) {
        throw new Error('Build the ACP entry and install the T3 desktop CLI before running the isolated check.');
      }
      const git = (...args: string[]) => execa('git', ['-C', h.repo, ...args]);
      await git('config', 'user.name', 'Test');
      await git('config', 'user.email', 'test@example.invalid');
      const gitPath = path.dirname((await execa('where.exe', ['git.exe'])).stdout.split(/\r?\n/)[0]!);
      const picker = net.createServer().listen(0, '127.0.0.1');
      await once(picker, 'listening');
      const address = picker.address();
      picker.close();
      if (!address || typeof address === 'string') throw new Error('Missing test port.');
      const proc = spawn(launcher.command, [...launcher.prefixArgs, 'serve', '--base-dir', home,
        '--port', String(address.port), '--host', '127.0.0.1', '--no-browser', h.repo], {
        cwd: h.repo, windowsHide: true, stdio: 'ignore',
        env: { ...launcher.env, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC,
          TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: h.tmp, HOME: h.tmp, APPDATA: h.tmp, LOCALAPPDATA: h.tmp,
          PATH: [path.join(process.env.SystemRoot!, 'System32'), gitPath, path.dirname(process.execPath)].join(';'),
          CODEX_HOME: path.join(h.tmp, '.codex'), CLAUDE_CONFIG_DIR: path.join(h.tmp, '.claude'),
          GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL' },
      });
      const closed = once(proc, 'close');
      stop = async () => { if (proc.exitCode === null) proc.kill(); await closed; };
      await vi.waitFor(() => {
        const runtime = readServerRuntime(home);
        expect(runtime?.pid).toBe(proc.pid);
        expect(runtime?.origin).toBe(`http://127.0.0.1:${address.port}`);
      }, { timeout: 20_000, interval: 200 });
      let catalog = await api.agentCatalog(true);
      for (let n = 0; n < 8 && !catalog.providers.some((p) => p.models.some((m) => m.slug === STRICT_MODEL)); n++) {
        await delay(1000);
        catalog = await api.agentCatalog(true, [STRICT_MODEL]);
      }
      expect(catalog.providers.filter((p) => p.status === 'ready').map((p) => p.id)).toEqual([provider]);
      const { adapters } = await api.strictProfiles();
      expect(adapters).toContainEqual({ provider, binary, entry });
      await api.addProject(h.repo);
      // Keep the actual ACP identity and T3 commands. Supply only synthetic model accounts.
      const profile = { provider: 'local-test', driver: 'codex' as const, email: 'test@example.invalid', models: ['gpt-test'] };
      fs.writeFileSync(path.join(h.tmp, 'strict-agents.json'), JSON.stringify({ provider, accounts: [{ ...profile, binary, home }] }));
      vi.spyOn(api, 'agentCatalog').mockResolvedValue({ ...catalog, providers: [
        ...catalog.providers, { id: profile.provider, driverKind: profile.driver, name: 'Local test', status: 'ready',
          models: [{ slug: 'gpt-test', name: 'Script', hidden: false, isDefault: false }] },
      ] });
      vi.spyOn(api, 'strictProfiles').mockResolvedValue({ adapters, accounts: [profile] });
      vi.spyOn(cli, 'checkCli').mockResolvedValue();
      const script: unknown[] = [
        { action: 'delegate', choice: 1, task: 'Create the file.' },
        { action: 'create', path: 'proof.txt', content: 'orchestra\n' },
        { action: 'finish', result: 'Created proof.txt' },
        { action: 'finish', result: { status: 'done', summary: 'Implemented' } },
        { action: 'finish', result: { verdict: 'changes_requested', summary: 'One change', findings: [{ severity: 'major', title: 'Update proof' }] } },
        { action: 'finish', result: { status: 'done', summary: 'Corrected' } },
        { action: 'finish', result: { verdict: 'pass', summary: 'Reviewed',
          findings: [{ severity: 'nit', title: 'Check the original documentation', file: 'README.md' }] } },
      ];
      engine = new Engine({ db: h.db, t3: api, config: { ...h.ctx.config, fakeT3: false, t3Home: home } });
      engine.ctx.kick = () => {};
      await engine.ctx.health.check();
      const app = createApp({ engine, port: 48472 });
      const headers = { host: '127.0.0.1:48472', 'content-type': 'application/json', 'x-t3orchestra': '1' };
      const choices = await app.request('/api/t3/agent-models?refresh=1', { headers });
      expect(choices.status).toBe(200);
      const menu = await choices.json() as T3ModelCatalogView;
      expect(menu.strict).toEqual({ provider, accounts: [{ provider: profile.provider, models: ['gpt-test'] }] });
      const agentSettings = {
        executorProvider: profile.provider, executorModel: 'gpt-test', subagentMode: 'managed',
        subagentTargets: [{ provider: profile.provider, model: AUTO_MODEL }],
        reviewerProvider: profile.provider, reviewerModel: 'gpt-test', reviewerSubagentMode: 'off',
      };
      const created = await app.request(`/api/boards/${h.board.id}/tasks`, {
        method: 'POST', headers, body: JSON.stringify({ title: 'Strict ACP integration', complexity: 'medium', agentSettings }),
      });
      expect(created.status).toBe(201);
      const task = await created.json() as TaskView;
      expect(task.agentSettings).toEqual(agentSettings);
      // Race the first model response at each stage with a card edit. Neither stale
      // action should be executed, and the independent reviewer keeps its own note.
      const corrected = 'Keep the proof file in the project root.';
      const reviewer = 'Review the proof file location explicitly.';
      const prompts: string[] = [];
      const { ctx, reconciler } = engine;
      vi.spyOn(cli, 'runCli').mockImplementation(async (_, input) => {
        prompts.push(input.prompt);
        if (prompts.length === 1) {
          patchTask(ctx, task.id, { taskInstructions: corrected });
          return JSON.stringify({ action: 'create', path: 'obsolete.txt', content: 'obsolete' });
        }
        if (prompts.length === 6) {
          patchTask(ctx, task.id, { reviewInstructions: reviewer });
          return JSON.stringify({ action: 'finish', result: { verdict: 'pass', findings: [], summary: 'Obsolete' } });
        }
        return JSON.stringify(script.shift());
      });
      const execute = async (id: string) => {
        await runAction(ctx, id, 'start', {});
        for (let i = 0; i < 30 && h.openRun(id); i++) {
          await delay(300);
          await reconciler.tick();
        }
      };
      await execute(task.id);
      const history = h.runsOf(task.id);
      expect(history.map((r) => [r.kind, r.status, r.agentRun?.strict?.status, r.error])).toEqual(
        ['implement', 'review', 'fix', 'review'].map((kind) => [kind, 'completed', 'completed', null]),
      );
      expect(script).toHaveLength(0);
      expect(prompts[1]).toContain(corrected);
      expect(prompts[5]).toContain(corrected);
      expect(prompts[6]).toContain(reviewer);
      expect(prompts[7]).not.toContain(reviewer);
      expect(prompts[8]).toContain(reviewer);
      for (const row of history.slice(0, 2)) {
        const update = row.instructionUpdates?.at(-1);
        expect(update?.state).toBe('sent');
        expect(JSON.parse(row.resultRaw!).appliedUpdate).toBe(update!.id);
      }
      expect(h.task(task.id).stage).toBe('human_review');
      expect(fs.existsSync(path.join(h.task(task.id).worktreePath!, 'obsolete.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(h.task(task.id).worktreePath!, 'proof.txt'), 'utf8')).toBe('orchestra\n');

      // Transfer the non-blocking finding into its own real worktree. Both ACP roles
      // must be able to return evidence without creating a commit or a merge.
      const finding = taskDetailView(h.db, task.id, { staleAfterMinutes: 15 })!.findingsList.find((f) => f.status === 'open')!;
      const url = `/api/tasks/${task.id}/findings/${finding.id}`;
      const proposal = await app.request(url + '/draft', { headers });
      expect(proposal.status).toBe(200);
      const { draft } = await proposal.json() as FindingDraftView;
      const transfer = await app.request(url + '/defer', {
        method: 'POST', headers, body: JSON.stringify({ action: 'create', draft }),
      });
      expect(transfer.status).toBe(201);
      const { target } = await transfer.json() as { target: TaskView };
      expect(target.stage).toBe('backlog');
      patchTask(ctx, target.id, { agentSettings: task.agentSettings! });
      script.push(
        { action: 'finish', result: { summary: 'Verified on base',
          checks: [{ findingId: finding.id, status: 'already_fixed', evidence: 'README.md already documents it' }] } },
        { action: 'finish', result: { verdict: 'pass', summary: 'Checked the original report',
          resolution: { confirmed: true, evidence: 'Independent check on the base' } } },
      );
      await execute(target.id);
      expect(h.runsOf(target.id).map((r) => [r.kind, r.agentRun?.strict?.status, r.error]))
        .toEqual([['validate', 'completed', null], ['review', 'completed', null]]);
      expect(prompts.at(-2)).toContain(finding.id);
      expect(prompts.at(-1)).toContain('README.md already documents it');
      expect(h.task(target.id)).toMatchObject({ stage: 'human_review', stageReason: 'already_resolved',
        findingCheck: { review: { confirmed: true } } });
      expect((await git('rev-parse', h.task(target.id).branch!)).stdout).toBe((await git('rev-parse', h.board.baseBranch)).stdout);
    } finally {
      engine?.stop();
      await stop?.();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      h.cleanup();
    }
  }, 180_000);
