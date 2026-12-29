import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CliT3Client } from '../src/t3/CliT3Client.ts';
import { FakeT3Client } from '../src/t3/FakeT3Client.ts';

// Neither the real T3 executable nor a running server receives this test's credentials or prompts.
const cli = vi.hoisted(() => vi.fn());
vi.mock('execa', () => ({ execa: cli }));

describe('T3 steering transport', () => {
  const threadId = 'mcp:target';
  const runId = 'run:thread:mcp%3Atarget:ordinal:1';
  const messageId = randomUUID();
  const text = 'Уточнение из карточки\nKeep the old files. & %HOME%';
  const token = 'synthetic-test-token';
  let home: string;

  afterEach(() => {
    vi.unstubAllGlobals();
    cli.mockReset();
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  function setup(result: 'success' | 'failure' | 'close', origin = 'http://127.0.0.1:12345') {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-steer-'));
    fs.mkdirSync(path.join(home, 'userdata'));
    fs.writeFileSync(path.join(home, 'userdata', 'server-runtime.json'), JSON.stringify({ origin }));
    const client = new CliT3Client({ t3Home: home, cliPath: () => path.join(home, 'scripted-cli') });
    cli.mockResolvedValueOnce({ exitCode: 0, stdout: JSON.stringify({ sessionId: 'test-only', token }) })
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'ok' });
    const connections: unknown[] = [];
    const requests: unknown[] = [];
    const close = vi.fn();
    vi.stubGlobal('WebSocket', class extends EventTarget {
      constructor(url: URL, options: object) {
        super();
        connections.push([url.href, options]);
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      send(json: string) {
        const request = JSON.parse(json);
        requests.push(request);
        const reason = token + ' ' + text;
        if (result === 'close') {
          this.dispatchEvent(Object.assign(new Event('close'), { reason, code: 1011 }));
          return;
        }
        const exit = result === 'success' ? { _tag: 'Success', value: { sequence: 31 } }
          : { _tag: 'Failure', cause: [{ error: { message: reason } }] };
        const data = JSON.stringify({ _tag: 'Exit', requestId: request.id, exit });
        this.dispatchEvent(Object.assign(new Event('message'), { data }));
      }
      close = close;
    });
    return { client, connections, requests, close };
  }

  const session = [
    ['auth', 'session', 'issue', '--scope', 'orchestration:read', '--scope', 'orchestration:operate',
      '--ttl', '5m', '--label', 'T3 Orchestra', '--json'],
    ['auth', 'session', 'revoke', 'test-only'],
  ];

  it('dispatches the message once with a stable command ID and a specific turn', async () => {
    const { client, connections, requests, close } = setup('success');
    await client.steer(threadId, runId, messageId, text);
    expect(cli.mock.calls.map((call) => call[1])).toEqual(session);
    expect(connections).toEqual([['ws://127.0.0.1:12345/ws?orchestrationProtocol=2', { headers: { authorization: 'Bearer ' + token } }]]);
    expect(requests).toEqual([{
      _tag: 'Request', id: '1', tag: 'orchestration.dispatchCommand', headers: [],
      payload: {
        type: 'message.dispatch', commandId: messageId, messageId, threadId, text, attachments: [],
        createdBy: 'user', creationSource: 'web', dispatchMode: { type: 'steer_active', targetRunId: runId },
      },
    }]);
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(['failure', 'close'] as const)('revokes the session and keeps %s details private without retrying', async (status) => {
    const { client, requests, close } = setup(status);
    await expect(client.steer(threadId, runId, messageId, text)).rejects.toMatchObject({
      code: 'EWS', message: 'T3 did not confirm the update to the active turn.', stdout: '', stderr: '',
    });
    expect(requests).toHaveLength(1);
    expect(close).toHaveBeenCalledOnce();
    expect(cli.mock.calls.map((call) => call[1])).toEqual(session);
  });

  it('keeps credentials and messages local even with a malformed runtime file', async () => {
    const { client, connections } = setup('success', 'http://example.invalid/');
    await expect(client.steer(threadId, runId, messageId, text)).rejects.toThrow(/did not confirm/);
    expect(connections).toEqual([]);
    expect(cli.mock.calls.map((call) => call[1])).toEqual(session);
  });
});

it('only steers the named running turn and never answers questions or queues a new fake turn', async () => {
  const client = new FakeT3Client();
  const { threadId, runId } = await client.startThread({ title: 'test', project: 'project', message: 'original' });
  const messageId = randomUUID();
  const text = 'Keep the old files.';
  const steer = () => client.steer(threadId, runId!, messageId, text);
  await expect(steer()).rejects.toThrow(); // starting
  client.setStatus(threadId, 'waiting');
  await expect(steer()).rejects.toThrow();
  client.setStatus(threadId, 'running', { pendingRequestCount: 1 });
  await expect(steer()).rejects.toThrow();
  client.setStatus(threadId, 'running', { pendingRequestCount: 0 });
  await expect(client.steer(threadId, 'other', messageId, text)).rejects.toThrow();
  await steer();
  await steer(); // the same command ID cannot insert the same turn twice
  expect(client.calls.at(-1)).toEqual({ op: 'steer', args: { threadId, runId, messageId, text } });
  expect(await client.show(threadId)).toMatchObject({
    thread: { status: 'running', activeRunId: runId, latestRunId: runId, runCount: 1 },
    messages: [{ role: 'user', runId, text: 'original' }, { role: 'user', runId, text }],
  });
  client.finishRun(threadId, 'Completed');
  await expect(client.steer(threadId, runId!, randomUUID(), text)).rejects.toThrow();
  expect(client.get(threadId).queue).toEqual([]);
  expect((await client.show(threadId)).thread).toMatchObject({ status: 'completed', latestRunId: runId, runCount: 1 });
});
