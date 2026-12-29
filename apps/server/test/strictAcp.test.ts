import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { STRICT_MODEL } from '@t3-orchestra/shared';
import { expect, it, onTestFinished, vi } from 'vitest';
import { serveAcp } from '../src/strict/acp.ts';
import { listenForTurn, submitStrictTurn } from '../src/strict/transport.ts';

type Submit = Parameters<typeof serveAcp>[2];
const cwd = process.cwd();
const block = (text: string) => ({ type: 'text', text });

function client(handler: Submit = async () => 'done') {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output })[Symbol.asyncIterator]();
  const submit = vi.fn(handler);
  const serving = serveAcp(input, output, submit);
  onTestFinished(async () => {
    input.end();
    await serving;
    output.end();
  });
  const send = (id: string | number | undefined, method: string, params: object) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  };
  const read = async () => {
    const next = await lines.next();
    if (next.done) throw new Error('ACP stream closed before the response.');
    const frame = JSON.parse(next.value);
    expect(frame.jsonrpc).toBe('2.0');
    return frame;
  };
  const init = async () => {
    send(0, 'initialize', { protocolVersion: 2, clientCapabilities: {}, info: { name: 't3-code' } });
    const response = await read();
    expect(response).toMatchObject({
      id: 0, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } },
    });
    expect(response.result).not.toHaveProperty('info');
    expect(response.result.agentCapabilities).not.toHaveProperty('loadSession');
  };
  const session = async () => {
    await init();
    send(1, 'session/new', { cwd, mcpServers: [{ name: 'unused', command: 'unavailable', env: [], args: [] }] });
    const { result } = await read();
    expect(result.configOptions).toMatchObject([{
      id: 'model', category: 'model', currentValue: STRICT_MODEL, options: [{ value: STRICT_MODEL }],
    }]);
    expect(result.models.availableModels).toMatchObject([{ modelId: STRICT_MODEL }]);
    return result.sessionId as string;
  };
  return { input, serving, submit, send, read, init, session };
}

it('negotiates ACP v1, handles a fragmented UTF-8 prompt with T3 context and sends one final answer', async () => {
  const c = client(async () => 'Ответ\nline two');
  const sessionId = await c.session();
  c.send(2, 'session/set_model', { sessionId, modelId: STRICT_MODEL });
  c.send(3, 'session/set_config_option', { sessionId, configId: 'model', value: STRICT_MODEL });
  expect(await c.read()).toMatchObject({ id: 2, result: {} });
  expect(await c.read()).toMatchObject({ id: 3, result: { configOptions: [{ currentValue: STRICT_MODEL }] } });
  const prompt = ['Context', 'Карточка\n<launch>', 'Runtime hints'].map(block);
  const bytes = Buffer.from(JSON.stringify({
    jsonrpc: '2.0', id: 'ask', method: 'session/prompt', params: { sessionId, prompt },
  }) + '\r\n');
  const split = bytes.indexOf('К') + 1;
  c.input.write(bytes.subarray(0, split));
  await setImmediate();
  c.input.write(bytes.subarray(split));
  expect(await c.read()).toMatchObject({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: block('Ответ\nline two') } },
  });
  expect(await c.read()).toMatchObject({ id: 'ask', result: { stopReason: 'end_turn' } });
  expect(c.submit).toHaveBeenCalledExactlyOnceWith({
    cwd, prompt: 'Context\nКарточка\n<launch>\nRuntime hints', signal: expect.any(AbortSignal),
  });
});

it('resumes after an adapter restart with a new request and no replay or implicit launch', async () => {
  const first = client();
  const sessionId = await first.session();
  first.input.end();
  await first.serving;
  const c = client();
  await c.init();
  c.send(1, 'session/resume', { sessionId, cwd, mcpServers: [] });
  expect(await c.read()).toMatchObject({ id: 1, result: { models: { currentModelId: STRICT_MODEL } } });
  expect(c.submit).not.toHaveBeenCalled();
  c.send(2, 'session/prompt', { sessionId, prompt: [block('next')] });
  expect(await c.read()).toMatchObject({ method: 'session/update', params: { sessionId } });
  expect(await c.read()).toMatchObject({ id: 2, result: { stopReason: 'end_turn' } });
  expect(c.submit).toHaveBeenCalledTimes(1);
});

it('allows follow-up requests on the same session but never reuses a launch ticket', async () => {
  const c = client(submitStrictTurn);
  const sessionId = await c.session();
  const run = vi.fn(async (cwd: string) => 'executed in ' + cwd);
  const first = await listenForTurn(run);
  onTestFinished(first.cancel);
  const send = (id: number, text: string) => c.send(id, 'session/prompt', {
    sessionId, prompt: [block('T3 context'), block(text), block('runtime instructions')],
  });
  send(2, first.message);
  expect(await c.read()).toMatchObject({ params: { update: { content: block('executed in ' + cwd) } } });
  expect(await c.read()).toMatchObject({ id: 2, result: { stopReason: 'end_turn' } });
  await first.done;
  send(3, first.message);
  expect(await c.read()).toMatchObject({ id: 3, error: { code: -32000 } });
  expect(run).toHaveBeenCalledTimes(1);
  const next = await listenForTurn(run);
  onTestFinished(next.cancel);
  send(4, next.message);
  expect(await c.read()).toMatchObject({ method: 'session/update', params: { sessionId } });
  expect(await c.read()).toMatchObject({ id: 4, result: { stopReason: 'end_turn' } });
  expect(run).toHaveBeenCalledTimes(2);
});

it('never submits notifications, unrecognized sessions, attachments, or a different model', async () => {
  const c = client();
  c.input.write('not json\n');
  c.send(0, 'session/new', { cwd });
  expect(await c.read()).toMatchObject({ id: null, error: { code: -32700 } });
  expect(await c.read()).toMatchObject({ id: 0, error: { code: -32002 } });
  const sessionId = await c.session();
  c.send(undefined, 'session/prompt', { sessionId, prompt: [block('ignored')] });
  c.send(2, 'session/new', { cwd: '../relative' });
  c.send(3, 'session/resume', { sessionId: 'foreign', cwd });
  c.send(4, 'session/prompt', { sessionId: 'foreign', prompt: [block('test')] });
  c.send(5, 'session/prompt', { sessionId, prompt: [block('test'), { type: 'resource_link', uri: 'file:///ignored' }] });
  c.send(6, 'session/prompt', { sessionId, prompt: [block('   ')] });
  c.send(7, 'session/set_model', { sessionId, modelId: 'other' });
  c.send(8, 'session/set_config_option', { sessionId, configId: 'other', value: STRICT_MODEL });
  for (let id = 2; id <= 8; id++) expect(await c.read()).toMatchObject({ id, error: { code: -32602 } });
  c.send(9, 'tools/call', { sessionId, name: 'delegate_task' });
  expect(await c.read()).toMatchObject({ id: 9, error: { code: -32601 } });
  expect(c.submit).not.toHaveBeenCalled();
});

it('rejects overlapping prompts, cancels a pending turn and discards late results after cancellation', async () => {
  let finish!: (answer: string) => void;
  const c = client(() => new Promise((resolve) => { finish = resolve; }));
  const sessionId = await c.session();
  const params = { sessionId, prompt: [block('start')] };
  c.send(2, 'session/prompt', params);
  c.send(3, 'session/prompt', params);
  expect(await c.read()).toMatchObject({ id: 3, error: { code: -32000 } });
  expect(c.submit).toHaveBeenCalledTimes(1);
  const { signal } = c.submit.mock.calls[0]![0];
  c.send(undefined, 'session/cancel', { sessionId });
  expect(await c.read()).toMatchObject({ id: 2, result: { stopReason: 'cancelled' } });
  expect(signal.aborted).toBe(true);
  finish('late result');
  await setImmediate();
  c.send(4, 'session/close', { sessionId });
  c.send(5, 'session/prompt', params);
  expect(await c.read()).toMatchObject({ id: 4, result: {} });
  expect(await c.read()).toMatchObject({ id: 5, error: { code: -32602 } });
});

it('aborts active work when T3 closes stdin and never echoes private dispatcher errors', async () => {
  const c = client(async () => { throw new Error('private-token'); });
  const sessionId = await c.session();
  const params = { sessionId, prompt: [block('private-token')] };
  c.send(2, 'session/prompt', params);
  const failed = await c.read();
  expect(failed).toMatchObject({ id: 2, error: { code: -32000 } });
  expect(JSON.stringify(failed)).not.toContain('private-token');
  c.submit.mockImplementation(() => new Promise(() => {}));
  c.send(3, 'session/prompt', params);
  await setImmediate();
  c.input.end();
  await c.serving;
  expect(c.submit.mock.calls[1]![0].signal.aborted).toBe(true);
});
