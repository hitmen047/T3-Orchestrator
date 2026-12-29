// These processes only exchange text. Orchestra owns the workspace and all tool execution.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

export interface CliAccount {
  driver: 'codex' | 'claudeAgent';
  binary: string;
  home: string;
  email: string;
  workspace?: string;
  /** Obtained privately from T3 for the selected account, never from the card. */
  workspaceId?: string;
}

export function validCliModel(driver: CliAccount['driver'], model: string): boolean {
  if (!/^[a-z0-9][a-z0-9._-]{1,199}$/.test(model) || /(^|-)(auto|latest|default)($|-)/.test(model)) return false;
  return driver === 'codex' ? /^(?:gpt-|o\d|codex-)/.test(model) : /^claude-(?=.*\d)/.test(model);
}

interface Selection {
  model: string;
  effort?: string;
}

interface Request extends Selection {
  prompt: string;
  signal: AbortSignal;
}
type Invocation = Request | Selection;

type Process = ChildProcessByStdio<Writable, Readable, null>;
type RecordValue = Record<string, unknown>;
const record = (x: unknown): RecordValue => x && typeof x === 'object' && !Array.isArray(x) ? x as RecordValue : {};
const emptyList = (x: unknown) => Array.isArray(x) && !x.length;
const MAX_BYTES = 16 * 1024 * 1024;
const IDENTITY = 'Strict CLI could not confirm the selected subscription. Check the login, account and workspace.';
const ISOLATION = 'Strict CLI could not verify a tool-free session. Check your CLI version and managed settings.';
const MODEL = 'Strict CLI did not confirm the selected model and reasoning effort.';

// Only fixed diagnostics may cross this boundary. Raw stdout, stderr and filesystem errors can contain credentials.
class CliError extends Error {}
function requireThat(condition: unknown, message = ISOLATION): asserts condition {
  if (!condition) throw new CliError(message);
}

async function verifyIdentity(account: CliAccount, home: unknown, email: unknown, workspace: unknown) {
  requireThat(typeof home === 'string' && await realpath(home) === await realpath(account.home) &&
    typeof email === 'string' && email.toLowerCase() === account.email.toLowerCase() &&
    (account.workspace === undefined || workspace === account.workspace), IDENTITY);
}

function environment(account: CliAccount, cwd: string): NodeJS.ProcessEnv {
  // Do not inherit API keys, MCP settings, model aliases, proxy overrides, PATH or NODE_OPTIONS.
  const env: NodeJS.ProcessEnv = {
    HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd, APPDATA: cwd, LOCALAPPDATA: cwd,
    PATH: '/usr/bin:/bin',
  };
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot!;
    Object.assign(env, { SystemRoot: root, WINDIR: root, PATH: path.join(root, 'System32') });
  }
  return account.driver === 'codex' ? { ...env, CODEX_HOME: account.home } : {
    ...env, CLAUDE_CONFIG_DIR: account.home, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1', CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
    CLAUDE_CODE_MAX_RETRIES: '0',
  };
}

async function* output(child: Process) {
  let bytes = 0;
  for await (const chunk of child.stdout.setEncoding('utf8')) {
    bytes += Buffer.byteLength(chunk);
    requireThat(bytes <= MAX_BYTES, 'Strict CLI response exceeded the size limit.');
    yield String(chunk);
  }
}

async function* messages(child: Process) {
  let buffer = '';
  for await (const chunk of output(child)) {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line) yield record(JSON.parse(line));
    }
  }
  if (buffer.trim()) yield record(JSON.parse(buffer));
}

type Launch = <T>(args: string[], handle: (child: Process) => Promise<T>) => Promise<T>;

function launcher(account: CliAccount, cwd: string, signal: AbortSignal): Launch {
  return async (args, handle) => {
    signal.throwIfAborted();
    const child = spawn(account.binary, args, {
      shell: false, windowsHide: true, cwd, env: environment(account, cwd), stdio: ['pipe', 'pipe', 'ignore'],
    });
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    const stop = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.pid && child.exitCode === null && !child.killed) child.kill('SIGKILL');
    };
    child.on('error', stop);
    child.stdin.on('error', stop);
    signal.addEventListener('abort', stop, { once: true });
    try {
      const result = await handle(child);
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
      await closed;
    }
  };
}

function send(child: Process, value: RecordValue) {
  requireThat(child.stdin.writable);
  child.stdin.write(JSON.stringify(value) + '\n');
}

async function codex(launch: Launch, account: CliAccount, cwd: string, request?: Invocation) {
  // --no-subagents alone can be overridden by multi_agent_v2. Require the server's explicit
  // isolatedDynamicTools acknowledgement before ever sending turn/start, even on old builds.
  const disabled = ['multi_agent', 'multi_agent_v2', 'chatgpt_account_switching', 'shell_tool', 'unified_exec',
    'apps', 'plugins', 'hooks', 'image_generation', 'browser_use', 'computer_use', 'code_mode'];
  return launch(['app-server', '--stdio', '--forced-login-method', 'chatgpt', '-c', 'web_search="disabled"',
    ...disabled.flatMap((name) => ['--disable', name])], async (child) => {
    const input = messages(child);
    let id = 0;
    async function call(method: string, params: RecordValue) {
      send(child, { id: ++id, method, params });
      for (;;) {
        const { value: msg } = await input.next();
        // App-server announces the initial account before returning account/read. Once the
        // identity is pinned, a later account change invalidates the entire request.
        requireThat(msg && !msg.error && msg.method !== 'error' && msg.method !== 'model/rerouted' &&
          (method === 'account/read' || msg.method !== 'account/updated') &&
          msg.method !== 'item/started' && msg.method !== 'item/completed');
        if (msg.id === undefined) continue;
        requireThat(msg.id === id && !msg.method && msg.result);
        return record(msg.result);
      }
    }
    const initialized = await call('initialize', {
      clientInfo: { name: 'orchestra', title: 'Orchestra', version: '0.1.0' }, capabilities: { experimentalApi: true },
    });
    send(child, { method: 'initialized' });
    const login = await call('account/read', { refreshToken: false });
    const identity = record(login.account);
    requireThat(identity.type === 'chatgpt' && (!account.workspaceId ||
      record(login.workspaceRouting).chatgptAccountId === account.workspaceId), IDENTITY);
    await verifyIdentity(account, initialized.codexHome, identity.email, identity.workspaceName);
    const started = await call('thread/start', {
      cwd, modelProvider: 'openai', model: request?.model, allowProviderModelFallback: false,
      ...(request?.effort && { config: { model_reasoning_effort: request.effort } }),
      approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'read-only', ephemeral: true,
      isolatedDynamicTools: true, dynamicTools: [], environments: [],
      baseInstructions: 'Answer the request using only the supplied context.',
      developerInstructions: 'Return the requested text. No tools are available.',
    });
    const thread = record(started.thread);
    const sandbox = record(started.sandbox);
    requireThat(started.isolatedDynamicTools === true && thread.ephemeral === true && typeof thread.id === 'string' &&
      emptyList(started.instructionSources) && sandbox.type === 'readOnly' && sandbox.networkAccess === false &&
      started.approvalPolicy === 'never' && started.approvalsReviewer === 'user');
    requireThat(started.modelProvider === 'openai' && thread.modelProvider === 'openai' &&
      (!request || (started.model === request.model && (!request.effort || started.reasoningEffort === request.effort))), MODEL);
    if (!request || !('prompt' in request)) return '';
    const turn = record((await call('turn/start', {
      threadId: thread.id, input: [{ type: 'text', text: request.prompt }],
    })).turn);
    requireThat(typeof turn.id === 'string' && turn.id);
    let answer = '';
    for await (const msg of input) {
      requireThat(msg.id === undefined && !msg.error && msg.method !== 'model/rerouted' &&
        msg.method !== 'error' && msg.method !== 'account/updated');
      const params = record(msg.params);
      requireThat(!params.threadId || params.threadId === thread.id);
      if (msg.method === 'item/completed' || msg.method === 'item/started') {
        const item = record(params.item);
        requireThat(params.threadId === thread.id && params.turnId === turn.id &&
          (item.type === 'userMessage' || item.type === 'reasoning' || item.type === 'agentMessage'));
        if (msg.method === 'item/completed' && item.type === 'agentMessage' && typeof item.text === 'string') answer = item.text;
      } else if (msg.method === 'turn/completed') {
        const completed = record(params.turn);
        requireThat(params.threadId === thread.id && completed.id === turn.id &&
          completed.status === 'completed' && !completed.error && answer.trim(), 'Strict Codex turn did not complete.');
        return answer;
      }
    }
    throw new CliError('Strict Codex session ended before completion.');
  });
}

async function claude(launch: Launch, account: CliAccount, request?: Invocation) {
  // --bare would silently exclude subscription logins. Safe and restricted modes retain
  // Claude login while disabling user plugins, commands, hooks and project configuration.
  const base = ['--safe-mode', '--restricted', '--strict-mcp-config'];
  await launch([...base, 'auth', 'status', '--json'], async (child) => {
    const success = new Promise<boolean>((resolve) => child.once('close', (code) => resolve(code === 0)));
    child.stdin.end();
    let text = '';
    for await (const chunk of output(child)) text += chunk;
    const status = record(JSON.parse(text));
    requireThat(await success && status.loggedIn === true && status.authMethod === 'claude.ai' &&
      status.apiProvider === 'firstParty' && (!account.workspaceId || status.orgId === account.workspaceId), IDENTITY);
    await verifyIdentity(account, status.configDirectory, status.email, status.orgName);
  });
  return launch([...base, '--disable-slash-commands', '--tools', '', '--disallowedTools', 'Agent', 'Task', 'mcp__*',
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--no-session-persistence', '--max-turns', '1',
    '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    ...(request ? ['--model', request.model] : []), ...(request?.effort ? ['--effort', request.effort] : []),
  ], async (child) => {
    const input = messages(child);
    async function control(subtype: string) {
      send(child, { type: 'control_request', request_id: subtype, request: { subtype } });
      for (;;) {
        const { value: msg } = await input.next();
        requireThat(msg);
        if (msg.type === 'system' && msg.subtype === 'ui_invalidate') continue;
        const reply = record(msg.response);
        requireThat(msg.type === 'control_response' && reply.request_id === subtype && reply.subtype === 'success');
        return record(reply.response);
      }
    }
    const init = await control('initialize');
    const identity = record(init.account);
    requireThat(identity.apiProvider === 'firstParty' && typeof identity.email === 'string' &&
      identity.email.toLowerCase() === account.email.toLowerCase() &&
      (account.workspace === undefined || identity.organization === account.workspace) &&
      (!identity.apiKeySource || identity.apiKeySource === 'none'), IDENTITY);
    // Refuse versions prior to support for disabling access-based model substitution.
    const [major = 0, minor = 0, patch = 0] = String(init.claude_code_version).split('.').map(Number);
    requireThat(major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 285))));
    requireThat(init.current_permission_mode === 'dontAsk' && emptyList(init.commands) &&
      emptyList((await control('mcp_status')).mcpServers));
    const settings = await control('get_settings');
    const applied = record(settings.applied);
    requireThat(settings.effective && typeof settings.effective === 'object' && !Array.isArray(settings.effective) &&
      Object.keys(settings.effective).length === 0 &&
      applied.apiProvider === 'firstParty' && applied.advisor === null && applied.ultracode === false);
    if (!request) return '';
    requireThat(applied.model === request.model && (!request.effort || applied.effort === request.effort), MODEL);
    if (!('prompt' in request)) return '';
    send(child, { type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: request.prompt } });
    for await (const msg of input) {
      requireThat(msg.type !== 'control_request' && msg.type !== 'tool_use');
      if (msg.type === 'system' && msg.subtype === 'init') {
        requireThat(msg.model === request.model && emptyList(msg.mcp_servers) && Array.isArray(msg.tools) &&
          msg.tools.every((tool) => tool === 'EndConversation'));
      } else if (msg.type === 'assistant') {
        const message = record(msg.message);
        requireThat(message.model === request.model && Array.isArray(message.content) &&
          message.content.every((part) => ['text', 'thinking', 'redacted_thinking'].includes(String(record(part).type))));
      } else if (msg.type === 'result') {
        const models = Object.keys(record(msg.modelUsage));
        requireThat(models.length === 1 && models[0] === request.model, MODEL);
        requireThat(msg.subtype === 'success' && msg.is_error === false && msg.num_turns === 1 &&
          typeof msg.result === 'string' && msg.result.trim(), 'Strict Claude turn did not complete.');
        return msg.result;
      }
    }
    throw new CliError('Strict Claude session ended before completion.');
  });
}

async function invoke(account: CliAccount, request?: Invocation) {
  const turn = request && 'signal' in request;
  const timeout = AbortSignal.timeout(turn ? 300_000 : 20_000);
  const signal = turn ? AbortSignal.any([timeout, request.signal]) : timeout;
  let cwd: string | undefined;
  try {
    signal.throwIfAborted();
    requireThat((account.driver === 'codex' || account.driver === 'claudeAgent') && account.email?.trim() &&
      path.isAbsolute(account.binary) && path.isAbsolute(account.home) &&
      (process.platform !== 'win32' || /\.exe$/i.test(account.binary)) &&
      (await stat(account.binary)).isFile() && (await stat(account.home)).isDirectory(), 'Check the strict CLI account, binary and profile paths.');
    if (request) {
      requireThat(validCliModel(account.driver, request.model) &&
        (request.effort === undefined || /^[a-z0-9][a-z0-9_-]{0,31}$/.test(request.effort)), MODEL);
    }
    cwd = await mkdtemp(path.join(os.tmpdir(), 'orchestra-strict-'));
    const launch = launcher(account, cwd, signal);
    return account.driver === 'codex' ? await codex(launch, account, cwd, request) : await claude(launch, account, request);
  } catch (error) {
    if (signal.aborted) throw new CliError(timeout.aborted ? 'Strict CLI timed out.' : 'Strict CLI cancelled.');
    if (error instanceof CliError) throw error;
    throw new CliError('Strict CLI failed. Check the provider installation and profile.');
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  }
}

export async function checkCli(account: CliAccount, selection?: Selection): Promise<void> {
  // A preflight never sends user input, even if the caller passes a full Request object.
  await invoke(account, selection && { model: selection.model, effort: selection.effort });
}

export function runCli(account: CliAccount, request: Request): Promise<string> {
  return invoke(account, request);
}
