import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/http/app.ts';
import { CliT3Client } from '../src/t3/CliT3Client.ts';
import { reply, serve } from './catalogServer.ts';
import { cliCapabilities, modelEffort, observedSelection, parseThreadSelection, selectionArgs, verifySelection } from '../src/t3/agentOptions.ts';
import { buildArgs, type Launcher } from '../src/t3/launcher.ts';
import { implDone, setup } from './harness.ts';

it('keeps only advertised levels of one known reasoning control', () => {
  const reasoning = { id: 'reasoningEffort', values: ['high', 'xtra', 'high', true, '--flag'] };
  const speed = { id: 'serviceTier', values: ['fast'] };
  expect(modelEffort([speed, reasoning])).toEqual({ id: 'reasoningEffort', values: ['high', 'xtra'] });
  expect(modelEffort([speed])).toBeUndefined();
  const snakeCase = { id: 'reasoning_effort', values: ['medium', 'high'] };
  expect(modelEffort([snakeCase])).toEqual(snakeCase);
  expect(modelEffort([snakeCase, reasoning])).toBeUndefined();
  expect(modelEffort([{ ...reasoning, id: 'custom-option' }])).toBeUndefined();
  expect(modelEffort([reasoning, { ...reasoning, id: 'effort' }])).toBeUndefined();
});

it('distinguishes missing flags, missing commands and unknown capabilities', () => {
  const help = 't3 thread start\r\n  --provider string\r\n  --model string\r\n  --json\r\n';
  expect(cliCapabilities(help, null, '  start   Start\n  send    Send')).toEqual({ startSelection: true, startOptions: false, configure: false, configureOptions: false });
  expect(cliCapabilities(null, null, null)).toEqual({ startSelection: null, startOptions: null, configure: null, configureOptions: null });
  expect(cliCapabilities(help + '--option string', help.replace('start', 'configure'), null)).toEqual({
    startSelection: true, startOptions: true, configure: true, configureOptions: false,
  });
  expect(cliCapabilities(help.replace('--model', '--other') + '--option string', null, null)).toMatchObject({
    startSelection: false, startOptions: false,
  });
});

it('detects colored T3 flags without treating examples or missing flags as support', () => {
  const help = (command: string, flags: string[]) => [
    '  \x1b[36mt3 thread ' + command + ' [flags]\x1b[0m',
    ...flags.map((flag) => '  \x1b[32m--' + flag + '\x1b[0m \x1b[2mstring\x1b[0m'),
    '  Example: t3 thread start --option reasoningEffort=high',
  ].join('\r\n');
  const flags = ['provider', 'model', 'json'];
  const start = help('start', [...flags, 'option']);
  expect(cliCapabilities(start, help('configure', flags), null)).toEqual({
    startSelection: true, startOptions: true, configure: true, configureOptions: false,
  });
  expect(cliCapabilities(start, null, '  \x1b[32mstart\x1b[0m  Start')).toMatchObject({ configure: false });
});

it('rejects ambiguous option data and detects a failed reset', () => {
  const wire = { instanceId: 'foo', model: 'a', options: { effort: 'high', fastMode: false } };
  const parsed = parseThreadSelection({ modelSelection: wire });
  expect(parsed.options).toEqual([{ id: 'effort', value: 'high' }, { id: 'fastMode', value: false }]);
  expect(() => verifySelection({ ...parsed, options: [parsed.options[1]!] }, parsed)).toThrow(/confirm/);
  expect(() => selectionArgs({ ...parsed, provider: '--wait' })).toThrow();
  expect(() => selectionArgs({ ...parsed, options: [{ id: '--env', value: 'x' }] })).toThrow();
  expect(() => selectionArgs({ ...parsed, options: [{ id: 'mode', value: 'false' }] })).toThrow(/type/);
  expect(selectionArgs({ ...parsed, options: [{ id: 'fastMode', value: false }] })).toContain('fastMode=false');
  expect(() => observedSelection({ ...parsed, options: [...parsed.options, { id: 'reasoningEffort', value: 'low' }] })).toThrow(/ambiguous/);
  expect(() => parseThreadSelection({ ...wire, options: [{ id: 'a', value: 'x' }, { id: 'a', value: 'y' }] })).toThrow();
  const cmd: Launcher = { kind: 'cmd', command: 'cmd.exe', prefixArgs: [], cliPath: 'C:\\Путь со знаком\\t3.cmd', env: {} };
  expect(buildArgs(cmd, [...selectionArgs(parsed), 'C:\\Репа с пробелами', '-'])[3]).toContain('--option effort=high --option fastMode=false "C:\\Репа с пробелами"');
  for (const argument of ['%TOKEN%', 'evil&more', 'a|b', 'a"b', 'x\ny', '!cmd!', 'a>dest']) {
    expect(() => buildArgs(cmd, [argument])).toThrow();
  }
});

// A real child process, solely in a temp dir. On Windows this is the same direct .cmd parsing
// path as the desktop launcher. Never resolve a real T3 instance, even on failure.
const fixture = String.raw`#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const file = (name) => path.join(import.meta.dirname, name);
const args = process.argv.slice(2);
const text = fs.readFileSync(0, 'utf8');
const arg = (flag) => args[args.indexOf(flag) + 1];
if (args.includes('--help')) {
  console.log('t3 thread ' + args[1] + '\n  --provider string\n  --model string\n  \x1b[32m--option\x1b[0m string\n  --json');
  process.exit(0);
}
fs.appendFileSync(file('calls'), JSON.stringify({ args, text }) + '\n');
if (fs.existsSync(file('private-error'))) {
  console.error('private account details');
  process.exit(1);
}
if (args.includes('--provider')) {
  const options = args.flatMap((flag, i) => {
    if (flag !== '--option') return [];
    const [id, value] = args[i+1].split('=');
    return [{ id, value: value === 'true' ? true : value === 'false' ? false : value }];
  });
  if (!fs.existsSync(file('stuck'))) fs.writeFileSync(file('selection'), JSON.stringify({ instanceId: arg('--provider'), model: arg('--model'), options }));
}
if (args[0] === 'auth' && args[2] === 'issue') console.log(JSON.stringify({ token: 'not-a-live-token', sessionId: 'test-only' }));
else if (args[0] === 'auth' && args[2] === 'revoke') console.log('ok');
else if (args[1] === 'configure') console.log(fs.readFileSync(file('selection'), 'utf8'));
else if (args[1] === 'show') {
  const selection = JSON.parse(fs.readFileSync(file('selection'), 'utf8'));
  const thread = {
    threadId: 'mcp:abc', latestRunId: 'r1', runCount: 1, itemCount: 2, status: 'completed',
    providerInstanceId: selection.instanceId, model: selection.model,
    branch: 'feature/1', worktreePath: file('test worktree'),
  };
  const messages = [{ role: 'assistant', runId: 'r1', text: fs.readFileSync(file('result'), 'utf8') }];
  console.log(JSON.stringify({ thread, messages }));
}
else if (args[1] === 'send') console.log(fs.existsSync(file('receipt')) ? fs.readFileSync(file('receipt'), 'utf8') : JSON.stringify({ runId: 'r2' }));
else if (args[1] === 'start') console.log(JSON.stringify({ threadId: 'mcp:abc', runId: 'r1' }));
else process.exit(2);
`;

describe('installed CLI launcher contract with a disposable replacement', () => {
  let dir: string;
  let client: CliT3Client;
  const calls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map((s) =>
    JSON.parse(s) as { args: string[]; text: string });
  afterEach(() => fs.rmSync(dir, { force: true, recursive: true, maxRetries: 3 }));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'оркестр cli '));
    const script = path.join(dir, 'test cli.mjs');
    fs.writeFileSync(script, fixture, { mode: 0o755 });
    const shim = path.join(dir, 't3.cmd');
    fs.writeFileSync(shim, `@"echo" off\r\n"${process.execPath}" "${script}" %*\r\n`);
    client = new CliT3Client({ t3Home: dir, cliPath: () => process.platform === 'win32' ? shim : script });
    expect(client.getLauncher()?.kind).toBe('direct');
  });

  async function mockRuntime(failedSearch?: string) {
    let fail = false;
    const { origin, requests } = await serve(({ id, params }, res) => {
      if (fail || (failedSearch && params?.arguments.search === failedSearch)) return res.writeHead(403).end('private details');
      const providers = ['codex-work', 'codex'].map((providerInstanceId) => ({
        providerInstanceId, canRunChildTask: true, constraints: [], models: [
          { id: 'gpt-5.5', options: [{ id: 'reasoningEffort', values: ['high', 'medium'] }] },
          { id: 'gpt-6.3-astra', options: [
            { id: 'reasoningEffort', values: providerInstanceId === 'codex' ? ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] : ['medium'] },
            { id: 'serviceTier', values: ['fast'] },
          ] },
        ],
      }));
      res.setHeader('Content-Type', 'application/json');
      res.end(reply(id, { structuredContent: { providers } }));
    });
    fs.mkdirSync(path.join(dir, 'userdata'));
    fs.writeFileSync(path.join(dir, 'userdata', 'server-runtime.json'), JSON.stringify({ origin }));
    return { requests, reject: () => { fail = true; } };
  }

  it('isolates the selected model from a concurrent failed shortlist search', async () => {
    await mockRuntime('gpt');
    const [optional, exact, repeated] = await Promise.allSettled([
      client.agentCatalog(false, ['gpt']),
      client.agentCatalog(false, ['gpt-6.3-astra']),
      client.agentCatalog(false, ['gpt-6.3-astra']),
    ]);
    expect(optional.status).toBe('rejected');
    expect(exact).toMatchObject({ status: 'fulfilled', value: { capabilities: { startOptions: true } } });
    expect(repeated).toEqual(exact);
    expect(calls().filter((c) => c.args[2] === 'issue')).toHaveLength(2);
    expect(calls().filter((c) => c.args[2] === 'revoke')).toHaveLength(2);
  });

  it('uses a short-lived read-only CLI session for the public catalog and revokes it even after errors', async () => {
    const runtime = await mockRuntime();
    const catalog = await client.agentCatalog(false, ['gpt-5.5']);
    expect(catalog.capabilities?.startOptions).toBe(true);
    expect(catalog.providers).toHaveLength(2);
    expect(catalog.providers.map((p) => p.models.find((m) => m.slug === 'gpt-6.3-astra')?.effort)).toEqual([
      { id: 'reasoningEffort', values: ['medium'] },
      { id: 'reasoningEffort', values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] },
    ]);
    expect(await client.agentCatalog(false, ['gpt-5.5'])).toBe(catalog);
    expect(await client.agentCatalog(false, [])).toBe(catalog);
    expect(runtime.requests.map((r) => r.body?.method)).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    expect(runtime.requests.at(-1)?.body?.params?.name).toBe('orchestrator_capabilities');
    const session = [
      ['auth', 'session', 'issue', '--scope', 'orchestration:read', '--ttl', '5m', '--label', 'T3 Orchestra', '--subject', 'mcp-client', '--json'],
      ['auth', 'session', 'revoke', 'test-only'],
    ];
    expect(calls().map((c) => c.args)).toEqual(session);
    runtime.reject();
    await expect(client.agentCatalog(true, ['gpt-5.5'])).rejects.toThrow(/MCP model catalog/);
    expect(calls().map((c) => c.args)).toEqual([...session, ...session]);
    expect(JSON.stringify(catalog)).not.toContain('not-a-live-token');
  }, 15_000);

  it('passes the first turn once, verifies configure and uses stdin for every prompt', async () => {
    expect(await client.capabilities()).toEqual({ startSelection: true, startOptions: true, configure: true, configureOptions: true });
    const project = path.join(dir, 'проект с пробелами', 'папка/'.repeat(60), 'src');
    const message = 'Юникод & %HOME% "abc"\n--provider wrong\n' + 'з'.repeat(40_000);
    const first = { project, message, title: '#1: обзор & тест', provider: 'work:1', model: 'team/model' };
    const effort = { id: 'reasoningEffort', value: 'high' };
    const { threadId } = await client.startThread({ ...first, effort, worktree: { baseRef: 'main', branch: 'task/1' } });
    const current = await client.threadSelection(threadId);
    expect(current).toEqual({ provider: first.provider, model: first.model, options: [effort] });
    await client.configureThread(threadId, { provider: 'review', model: 'small', options: [{ id: 'effort', value: 'medium' }] });
    await client.send(threadId, 'Проверить изменения\n--wait');
    expect(calls().map((c) => c.args[1])).toEqual(['start', 'configure', 'configure', 'configure', 'send']);
    expect(calls()[0]).toEqual({
      args: ['thread', 'start', '--json', '--title', first.title, '--provider', 'work:1', '--model', 'team/model',
        '--option', 'reasoningEffort=high', '--worktree', 'main', '--branch', 'task/1', project, '-'], text: message,
    });
    expect(calls()[2]!.args).toEqual(['thread', 'configure', '--json', '--provider', 'review', '--model', 'small', '--option', 'effort=medium', threadId]);
    expect(calls()[4]).toEqual({ args: ['thread', 'send', '--json', threadId, '-'], text: 'Проверить изменения\n--wait' });
    fs.writeFileSync(path.join(dir, 'stuck'), '1');
    await expect(client.configureThread(threadId, { provider: 'review', model: 'small', options: [] })).rejects.toThrow(/confirm/);
    expect(calls().filter((c) => c.args[1] === 'send')).toHaveLength(1);
    await client.startThread(first);
    expect(calls().at(-1)!.args).not.toContain('--option');
    for (const model of ['vendor/model[1m]', '@team/model', 'legacy|model']) {
      await client.startThread({ ...first, model });
      expect(calls().at(-1)!.args).toContain(model);
    }
    for (const model of ['--wait', ' --env', 'a\n--flag', 'a\0b']) {
      await expect(client.startThread({ ...first, model })).rejects.toThrow(/Invalid T3/);
    }
  });

  it('never substitutes a different active or latest turn for a missing send receipt', async () => {
    for (const delivery of ['started', 'queued']) {
      fs.writeFileSync(path.join(dir, 'receipt'), JSON.stringify({ delivery, activeRunId: 'another', latestRunId: 'latest' }));
      expect(await client.send('t1', 'check')).toEqual({ delivery, runId: undefined });
    }
    fs.writeFileSync(path.join(dir, 'receipt'), JSON.stringify({ latestRunId: 'old-fallback' }));
    expect(await client.send('t1', 'check')).toEqual({ delivery: 'unconfirmed', runId: 'old-fallback' });
  });

  it('keeps account diagnostics out of errors that could reach Activity or logs', async () => {
    fs.writeFileSync(path.join(dir, 'private-error'), '1');
    const failed = client.startThread({
      title: 'private', project: dir, message: 'go', provider: 'one', model: 'big', effort: { id: 'effort', value: 'high' },
    });
    await expect(failed).rejects.toMatchObject({ message: expect.not.stringContaining('private account'), stdout: '', stderr: '' });
    await expect(client.startThread({ title: 'private', project: dir, message: 'go', provider: 'one', model: 'big' }))
      .rejects.toMatchObject({ message: expect.not.stringContaining('private account'), stderr: '' });
    await expect(client.send('test', 'go')).rejects.toMatchObject({ message: expect.not.stringContaining('private account'), stderr: '' });
    await expect(client.threadSelection('test')).rejects.toMatchObject({ message: expect.not.stringContaining('private account'), stderr: '' });
  });

  it('drives the CLI from REST and withholds send until it has verified an effort reset', async () => {
    const h = await setup({ board: { aiReview: false, agentSettings: { executorProvider: 'codex', executorModel: 'gpt-5.5' } } });
    try {
      // Only the disposable CLI and loopback MCP server receive calls from this REST test.
      await mockRuntime();
      vi.spyOn(h.fake, 'agentCatalog').mockImplementation(client.agentCatalog.bind(client));
      fs.writeFileSync(path.join(dir, 'result'), implDone());
      vi.spyOn(h.fake, 'startThread').mockImplementation(client.startThread.bind(client));
      vi.spyOn(h.fake, 'show').mockImplementation(client.show.bind(client));
      vi.spyOn(h.fake, 'threadSelection').mockImplementation(client.threadSelection.bind(client));
      vi.spyOn(h.fake, 'configureThread').mockImplementation(client.configureThread.bind(client));
      vi.spyOn(h.fake, 'send').mockImplementation(client.send.bind(client));
      const app = createApp({ engine: h.engine, port: 49374 });
      const request = async (method: string, route: string, body: object) => {
        const response = await app.request('/api/' + route, {
          method, headers: { host: '127.0.0.1:49374', 'x-t3orchestra': '1', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(response.ok).toBe(true);
        return await response.json() as { id: string };
      };
      const task = await request('POST', 'boards/' + h.board.id + '/tasks', {
        title: 'Проверка', agentSettings: { executorProvider: 'codex-work', executorModel: 'gpt-5.5', executorEffort: 'high', backgroundMode: true },
      });
      const route = 'tasks/' + task.id;
      await request('POST', route + '/actions/start', {});
      await h.tick();
      expect(h.task(task.id).stage).toBe('human_review');
      expect(calls().find((c) => c.args[1] === 'start')!.args).toEqual(expect.arrayContaining(['codex-work', 'gpt-5.5', 'reasoningEffort=high']));
      await request('PATCH', route, { agentSettings: { executorEffort: '$default' } });
      fs.writeFileSync(path.join(dir, 'stuck'), '1');
      await request('POST', route + '/actions/request-changes', { text: 'Обратная связь' });
      expect(h.task(task.id)).toMatchObject({ stage: 'failed', threadId: 'mcp:abc', branch: 'feature/1' });
      expect(calls().some((c) => c.args[1] === 'send')).toBe(false);
      fs.unlinkSync(path.join(dir, 'stuck'));
      await request('POST', route + '/actions/resume', { note: 'Теперь можно продолжить.' });
      const delivered = calls().filter((c) => c.args[0] === 'thread' && c.args[1] !== 'show');
      expect(delivered.map((c) => c.args[1])).toEqual([
        'start', 'configure', // first turn, readback
        'configure', 'configure', // read, rejected reset
        'configure', 'configure', 'configure', 'send', // read, apply, verify, deliver
      ]);
      expect(delivered.at(-3)!.args).toEqual(['thread', 'configure', '--json', '--provider', 'codex-work', '--model', 'gpt-5.5', 'mcp:abc']);
      expect(delivered.at(-1)!.args).toEqual(['thread', 'send', '--json', 'mcp:abc', '-']);
      for (const turn of [delivered[0]!, delivered.at(-1)!]) {
        expect(turn.text.match(/Background mode \(this turn only\)/g)).toHaveLength(1);
        expect(turn.args.join(' ')).not.toContain('Background mode');
      }
      expect(delivered.at(-1)!.text).toContain('Теперь можно продолжить.');
      expect(h.openRun(task.id)?.agentRun?.confirmed).toMatchObject({ provider: 'codex-work', effort: null });
    } finally {
      h.cleanup();
    }
  }, 20_000);
});
