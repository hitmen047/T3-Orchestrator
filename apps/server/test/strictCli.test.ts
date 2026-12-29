import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkCli, runCli, validCliModel, type CliAccount } from '../src/strict/cli.ts';

// Use a real child process, including on Windows where test scripts cannot be spawned as executables.
// The stub only replaces the binary's implementation. No actual provider or subscription is used.
const fixture = vi.hoisted(() => ({ code: '', fault: '' }));
vi.mock('node:child_process', async (load) => {
  const api = await load<typeof import('node:child_process')>();
  return {
    ...api,
    spawn(binary: string, args: string[], options: import('node:child_process').SpawnOptions) {
      expect(binary).toBe(process.execPath);
      expect(options.shell).toBe(false);
      expect(options.windowsHide).toBe(true);
      return api.spawn(binary, ['-e', fixture.code, '--', fixture.fault, ...args], options);
    },
  };
});

fixture.code = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [fault, ...args] = process.argv.slice(1);
const env = process.env;
const isCodex = !!env.CODEX_HOME;
const home = env.CODEX_HOME || env.CLAUDE_CONFIG_DIR;
const log = x => fs.appendFileSync(path.join(home, 'calls'), JSON.stringify(x) + '\n');
const emit = x => console.log(JSON.stringify(x));
const email = fault === 'email' ? 'other@example.invalid' : 'one@example.invalid';
const workspace = fault === 'workspace' ? 'Private' : 'Work';
log({ args, cwd: process.cwd(), keys: Object.keys(env) });
if (fault === 'bad') {
  console.error('sensitive stderr'); console.log('sensitive stdout');
  process.exit(1);
}
if (fault === 'wait') setInterval(() => {}, 1000);
if (args.includes('auth')) {
  const status = {
    loggedIn: true, authMethod: fault === 'key' ? 'api_key' : 'claude.ai',
    configDirectory: home, apiProvider: 'firstParty', email, orgName: workspace,
  };
  console.log(JSON.stringify(status, null, 2));
  process.exit(fault === 'exit' ? 1 : 0);
}
const model = fault === 'model' ? 'other' : isCodex ? 'gpt-test' : 'claude-test-1';
const effort = fault === 'effort' ? 'low' : 'high';
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', line => {
  if (fault === 'wait') return;
  const m = JSON.parse(line); log(m);
  if (isCodex) {
    const reply = result => emit({ id: m.id, result });
    const event = (method, params) => emit({ method, params: { threadId: 'A', turnId: 'B', ...params } });
    if (m.method === 'initialize') reply({ codexHome: fault === 'home' ? process.cwd() : home });
    if (m.method === 'account/read') {
      emit({ method: 'account/updated', params: {} });
      reply({ account: { type: fault === 'key' ? 'apiKey' : 'chatgpt', email, workspaceName: workspace },
        workspaceRouting: { chatgptAccountId: 'workspace-1' } });
    }
    if (m.method === 'thread/start') {
      if (fault === 'changed') emit({ method: 'account/updated', params: {} });
      reply({ isolatedDynamicTools: fault !== 'tools',
        thread: { id: 'A', ephemeral: true, modelProvider: 'openai' },
        model, modelProvider: fault === 'provider' ? 'oss' : 'openai', reasoningEffort: effort,
        sandbox: { type: 'readOnly', networkAccess: fault === 'network' }, instructionSources: [],
        approvalPolicy: 'never', approvalsReviewer: 'user',
      });
    }
    if (m.method === 'turn/start') {
      reply({ turn: { id: 'B' } });
      if (fault === 'reroute') event('model/rerouted', {});
      if (fault === 'spawn') event('item/started', { item: { type: 'collabAgentToolCall' } });
      if (fault === 'request') emit({ id: 5, method: 'item/tool/call', params: {} });
      event('item/completed', { item: { type: 'agentMessage', text: 'Result ✓' } });
      event('turn/completed', { turn: { id: 'B', status: fault === 'failure' ? 'failed' : 'completed' } });
    }
  } else if (m.type === 'control_request') {
    const reply = response => emit({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response } });
    if (m.request.subtype === 'initialize') {
      emit({ type: 'system', subtype: 'ui_invalidate' });
      reply({ account: { apiProvider: 'firstParty', email, organization: fault === 'changed' ? 'other' : workspace },
        claude_code_version: fault === 'older' ? '2.1.284' : '2.1.340', current_permission_mode: 'dontAsk', commands: [] });
    }
    if (m.request.subtype === 'mcp_status') reply({ mcpServers: fault === 'tools' ? ['tools'] : [] });
    if (m.request.subtype === 'get_settings') reply({
      applied: { model, effort, apiProvider: 'firstParty', ultracode: false, advisor: null },
      effective: fault === 'fallback' ? { fallbackModel: 'other' } : {},
    });
  } else if (m.type === 'user') {
    emit({ type: 'system', subtype: 'init', model, tools: [], mcp_servers: [] });
    if (fault === 'spawn') emit({ type: 'assistant', message: { model, content: [{ type: 'tool_use', name: 'Agent' }] } });
    emit({ type: 'result', subtype: 'success', num_turns: 1, is_error: false, result: 'Result ✓',
      modelUsage: { [fault === 'reroute' ? 'other' : model]: {} } });
  }
});
`;

let home: string;
beforeEach(() => {
  fixture.fault = '';
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-cli-test-'));
  vi.stubEnv('OPENAI_API_KEY', 'ignored');
  vi.stubEnv('ANTHROPIC_API_KEY', 'ignored');
  vi.stubEnv('T3_MCP_BEARER_TOKEN', 'ignored');
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'ignored');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const account = (driver: CliAccount['driver']): CliAccount => ({
  driver, home, binary: process.execPath, email: 'One@example.invalid', workspace: 'Work',
});
const request = (driver: CliAccount['driver']) => ({
  model: driver === 'codex' ? 'gpt-test' : 'claude-test-1', effort: 'high', signal: new AbortController().signal,
  prompt: 'private prompt\n" & --model another | shell $(anything)',
});
const log = () => fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

for (const driver of ['codex', 'claudeAgent'] as const) {
  it(`preflights ${driver} without a model request and applies isolation on every prompt`, async () => {
    const q = request(driver);
    await checkCli(account(driver), q);
    expect(log().filter((m) => m.method === 'turn/start' || m.type === 'user')).toHaveLength(0);
    await expect(runCli(account(driver), q)).resolves.toBe('Result ✓');
    const calls = log();
    const launches = calls.filter((m) => m.args);
    for (const { args, cwd, keys } of launches) {
      expect(args.join(' ')).not.toContain('private prompt');
      expect(keys.join(' ')).not.toMatch(/OPENAI_API_KEY|ANTHROPIC_API_KEY|T3_MCP_BEARER_TOKEN|CLAUDE_CODE_OAUTH_TOKEN/);
      expect(cwd).not.toBe(process.cwd());
      expect(fs.existsSync(cwd)).toBe(false);
    }
    const argv = launches.at(-1).args;
    if (driver === 'codex') {
      expect(argv).toEqual(expect.arrayContaining(['--forced-login-method', 'chatgpt', 'multi_agent', 'multi_agent_v2', 'hooks']));
      expect(calls.filter((m) => m.method === 'thread/start').at(-1).params).toMatchObject({
        isolatedDynamicTools: true, ephemeral: true, allowProviderModelFallback: false, dynamicTools: [], environments: [],
        modelProvider: 'openai', model: q.model, config: { model_reasoning_effort: 'high' },
      });
      expect(calls.find((m) => m.method === 'turn/start').params.input[0].text).toBe(q.prompt);
    } else {
      expect(argv).toEqual(expect.arrayContaining(['--restricted', '--safe-mode', '--strict-mcp-config',
        '--disable-slash-commands', '--disallowedTools', 'mcp__*', 'Agent', '--no-session-persistence', q.model, 'high']));
      expect(argv[argv.indexOf('--tools') + 1]).toBe('');
      expect(calls.find((m) => m.type === 'user').message.content).toBe(q.prompt);
    }
  });

  it(`${driver} rejects the wrong reasoning level even on a prompt-free preflight`, async () => {
    fixture.fault = 'effort';
    await expect(checkCli(account(driver), request(driver))).rejects.toThrow(/reasoning/);
    expect(log().some((m) => m.method === 'turn/start' || m.type === 'user')).toBe(false);
  });

  it.each(['key', 'email', 'workspace', 'model', 'effort', 'tools', ...(driver === 'codex'
    ? ['home', 'provider', 'network', 'changed'] : ['fallback', 'changed', 'older', 'exit'])])(`${driver} refuses %s before submitting text`, async (fault) => {
    fixture.fault = fault;
    await expect(runCli(account(driver), request(driver))).rejects.toThrow(/Strict CLI/);
    expect(log().some((m) => m.method === 'turn/start' || m.type === 'user')).toBe(false);
  });

  it.each(['spawn', 'reroute', ...(driver === 'codex' ? ['request', 'failure'] : [])])(
    `${driver} refuses a result with unexpected %s`, async (fault) => {
      fixture.fault = fault;
      await expect(runCli(account(driver), request(driver))).rejects.toThrow(/Strict/);
    },
  );

  it(`redacts raw ${driver} errors and refuses automatic model aliases`, async () => {
    fixture.fault = 'bad';
    await expect(runCli(account(driver), { ...request(driver), model: 'auto' })).rejects.toThrow(/model/);
    expect(fs.existsSync(path.join(home, 'calls'))).toBe(false);
    await expect(checkCli(account(driver))).rejects.toThrow(/^Strict CLI failed\./);
  });
}

it('pins the exact ChatGPT workspace even when two logins share an email address', async () => {
  await expect(checkCli({ ...account('codex'), workspaceId: 'workspace-1' })).resolves.toBeUndefined();
  await expect(runCli({ ...account('codex'), workspaceId: 'workspace-2' }, request('codex'))).rejects.toThrow(/subscription/);
  expect(log().some((m) => m.method === 'turn/start')).toBe(false);
});

it('accepts explicit model IDs only for their configured CLI', () => {
  expect(validCliModel('codex', 'gpt-6.3-astra')).toBe(true);
  expect(validCliModel('claudeAgent', 'claude-opus-5-5')).toBe(true);
  for (const id of ['claude-opus-5-5', 'auto', 'gpt-auto', 'gpt-6-latest', 'gpt-1 --help']) expect(validCliModel('codex', id)).toBe(false);
  for (const id of ['gpt-6', 'sonnet', 'claude-opus', 'claude-auto-1']) expect(validCliModel('claudeAgent', id)).toBe(false);
});

it('bounds an unresponsive process and honours cancellation before launch', async () => {
  fixture.fault = 'wait';
  await expect(runCli(account('codex'), { ...request('codex'), signal: AbortSignal.abort() })).rejects.toThrow(/cancelled/);
  expect(fs.existsSync(path.join(home, 'calls'))).toBe(false);
  const timeout = AbortSignal.timeout(300);
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout);
  await expect(checkCli(account('codex'))).rejects.toThrow(/timed out/);
});
