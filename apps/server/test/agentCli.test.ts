import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CliT3Client } from '../src/t3/CliT3Client.ts';
import { normalizeModelCatalog } from '../src/t3/T3Client.ts';
import { cliCapabilities, modelEffort, parseThreadSelection, selectionArgs, verifySelection } from '../src/t3/agentOptions.ts';
import { buildArgs, type Launcher } from '../src/t3/launcher.ts';

const descriptor = {
  type: 'select', id: 'reasoningEffort',
  options: [{ id: 'high' }, { id: 'low' }, { id: 'text-only' }, { id: '--flag' }],
  promptInjectedValues: ['text-only'],
};

it('reads direct and profiled reasoning choices without leaking account details or prompt-only modes', () => {
  const catalog = normalizeModelCatalog({
    providers: [
      { instanceId: 'work', displayName: 'Codex', status: 'ready', auth: { status: 'authenticated', secret: 'do-not-return' },
        models: [
          { slug: 'a', capabilities: { optionProfileId: 'p' } },
          { slug: 'b', capabilities: { optionDescriptors: [{ ...descriptor, id: 'my_thinking', role: 'reasoning' }] } },
          { slug: 'c', capabilities: { optionProfileId: 'missing' } },
        ] },
      { instanceId: 'other', displayName: 'Codex', status: 'ready', auth: { status: 'unauthenticated' }, models: [] },
      { instanceId: 'hidden', enabled: false, models: [] },
    ],
    modelCapabilityProfiles: { p: [{ ...descriptor, id: 'serviceTier' }, descriptor] },
  });
  expect(catalog.providers.map((p) => [p.id, p.status])).toEqual([['work', 'ready'], ['other', 'unavailable']]);
  expect(catalog.providers[0]!.models.map((m) => m.effort)).toEqual([
    { id: 'reasoningEffort', values: ['high', 'low'] }, { id: 'my_thinking', values: ['high', 'low'] }, undefined,
  ]);
  expect(JSON.stringify(catalog)).not.toContain('do-not-return');
  expect(modelEffort({ optionDescriptors: [{ ...descriptor, role: 'mode' }] }, null)).toBeUndefined();
  expect(modelEffort({ optionDescriptors: [{ ...descriptor, id: 'effort' }] }, null)?.id).toBe('effort');
});

it('distinguishes missing flags, missing commands and unknown capabilities', () => {
  const help = 't3 thread start\r\n  --provider string\r\n  --model string\r\n  --json\r\n';
  expect(cliCapabilities(help, null, '  start   Start\n  send    Send')).toEqual({ startOptions: false, configure: false, configureOptions: false });
  expect(cliCapabilities(null, null, null)).toEqual({ startOptions: null, configure: null, configureOptions: null });
  expect(cliCapabilities(help + '--option string', help.replace('start', 'configure'), null)).toEqual({
    startOptions: true, configure: true, configureOptions: false,
  });
});

it('rejects ambiguous option data and detects a failed reset', () => {
  const wire = { instanceId: 'foo', model: 'a', options: { effort: 'high', fastMode: false } };
  const parsed = parseThreadSelection({ modelSelection: wire });
  expect(parsed.options).toEqual([{ id: 'effort', value: 'high' }, { id: 'fastMode', value: false }]);
  expect(() => verifySelection({ ...parsed, options: [parsed.options[1]!] }, parsed)).toThrow(/confirm/);
  expect(() => selectionArgs({ ...parsed, provider: '--wait' })).toThrow();
  expect(() => selectionArgs({ ...parsed, options: [{ id: '--env', value: 'x' }] })).toThrow();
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
  console.log('t3 thread ' + args[1] + '\n  --provider string\n  --model string\n  --option string\n  --json');
  process.exit(0);
}
fs.appendFileSync(file('calls'), JSON.stringify({ args, text }) + '\n');
if (args.includes('--provider')) {
  const options = args.flatMap((flag, i) => {
    if (flag !== '--option') return [];
    const [id, value] = args[i+1].split('=');
    return [{ id, value }];
  });
  if (!fs.existsSync(file('stuck'))) fs.writeFileSync(file('selection'), JSON.stringify({ instanceId: arg('--provider'), model: arg('--model'), options }));
}
if (args[1] === 'configure') console.log(fs.readFileSync(file('selection'), 'utf8'));
else if (args[1] === 'send') console.log(JSON.stringify({ runId: 'r2' }));
else if (args[1] === 'start') console.log(JSON.stringify({ threadId: 'mcp:abc', runId: 'r1' }));
else process.exit(2);
`;

describe('installed CLI launcher contract with a disposable replacement', () => {
  let dir: string;
  afterEach(() => fs.rmSync(dir, { force: true, recursive: true, maxRetries: 3 }));

  it('passes the first turn once, verifies configure and uses stdin for every prompt', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'оркестр cli '));
    const script = path.join(dir, 'test cli.mjs');
    fs.writeFileSync(script, fixture, { mode: 0o755 });
    const shim = path.join(dir, 't3.cmd');
    fs.writeFileSync(shim, `@"echo" off\r\n"${process.execPath}" "${script}" %*\r\n`);
    const client = new CliT3Client({ t3Home: dir, cliPath: () => process.platform === 'win32' ? shim : script });
    expect(client.getLauncher()?.kind).toBe('direct');
    expect(await client.capabilities()).toEqual({ startOptions: true, configure: true, configureOptions: true });
    const project = path.join(dir, 'проект с пробелами', 'папка/'.repeat(60), 'src');
    const message = 'Юникод & %HOME% "abc"\n--provider wrong\n' + 'з'.repeat(40_000);
    const first = { project, message, title: '#1: обзор & тест', provider: 'work:1', model: 'team/model' };
    const effort = { id: 'reasoningEffort', value: 'high' };
    const { threadId } = await client.startThread({ ...first, effort, worktree: { baseRef: 'main', branch: 'task/1' } });
    const current = await client.threadSelection(threadId);
    expect(current).toEqual({ provider: first.provider, model: first.model, options: [effort] });
    await client.configureThread(threadId, { provider: 'review', model: 'small', options: [{ id: 'effort', value: 'medium' }] });
    await client.send(threadId, 'Проверить изменения\n--wait');
    const calls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map((s) => JSON.parse(s));
    expect(calls().map((c) => c.args[1])).toEqual(['start', 'configure', 'configure', 'configure', 'send']);
    expect(calls()[0]).toEqual({
      args: ['thread', 'start', '--json', '--title', first.title, '--provider', 'work:1', '--model', 'team/model',
        '--option', 'reasoningEffort=high', '--worktree', 'main', '--branch', 'task/1', project, '-'], text: message,
    });
    expect(calls()[2].args).toEqual(['thread', 'configure', '--json', '--provider', 'review', '--model', 'small', '--option', 'effort=medium', threadId]);
    expect(calls()[4]).toEqual({ args: ['thread', 'send', '--json', threadId, '-'], text: 'Проверить изменения\n--wait' });
    fs.writeFileSync(path.join(dir, 'stuck'), '1');
    await expect(client.configureThread(threadId, { provider: 'review', model: 'small', options: [] })).rejects.toThrow(/confirm/);
    expect(calls().filter((c) => c.args[1] === 'send')).toHaveLength(1);
    await client.startThread(first);
    expect(calls().at(-1).args).not.toContain('--option');
  });
});
