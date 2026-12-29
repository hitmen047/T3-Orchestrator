import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { STRICT_MODEL as model } from '@t3-orchestra/shared';

const name = 'Orchestra Strict';
const configOptions = [{
  id: 'model', category: 'model', name: 'Model', type: 'select',
  currentValue: model, options: [{ value: model, name }],
}];
const setup = { configOptions, models: { currentModelId: model, availableModels: [{ modelId: model, name }] } };
const maxLine = 8 * 1024 * 1024;
type Id = string | number;
type Submit = (input: { cwd: string; prompt: string; signal: AbortSignal }) => Promise<string>;
type Session = { cwd: string; active?: { id: Id; controller: AbortController } };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * ACP v1 over newline-delimited JSON. T3 negotiates v2 first and accepts a v1 response.
 * The adapter is a text transport only. In particular, never open servers, attachments,
 * or extra roots supplied in session setup. Only the dispatcher can authorize a turn.
 */
export async function serveAcp(input: Readable, output: Writable, submit: Submit) {
  const sessions = new Map<string, Session>();
  let initialized = false;
  let closed = false;
  const send = (body: object) => {
    if (!closed) output.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
  };
  const reply = (id: Id, result: object) => send({ id, result });
  const error = (id: Id | null, code: number, message: string) => send({ id, error: { code, message } });
  const cancel = (session: Session) => {
    const turn = session.active;
    if (!turn) return;
    session.active = undefined;
    turn.controller.abort();
    reply(turn.id, { stopReason: 'cancelled' });
  };
  const shutdown = () => {
    closed = true;
    for (const session of sessions.values()) cancel(session);
    sessions.clear();
    input.destroy();
  };

  async function prompt(id: Id, sessionId: string, session: Session, text: string) {
    const controller = new AbortController();
    session.active = { id, controller };
    try {
      const answer = await submit({ cwd: session.cwd, prompt: text, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!answer.trim()) throw new Error();
      const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } };
      send({ method: 'session/update', params: { sessionId, update } });
      reply(id, { stopReason: 'end_turn' });
    } catch {
      // A backend exception may contain credentials or the private launch ticket.
      if (!controller.signal.aborted) error(id, -32000,
        "Orchestra could not run this strict turn. Check the card's Activity and the local dispatcher.");
    } finally {
      if (session.active?.controller === controller) session.active = undefined;
    }
  }

  function receive(message: unknown) {
    if (!record(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return error(null, -32600, 'Invalid JSON-RPC request.');
    }
    const { id, method, params = {} } = message;
    const sessionId = record(params) && typeof params.sessionId === 'string' ? params.sessionId : '';
    const session = sessions.get(sessionId);
    if (id === undefined) {
      if (method === 'session/cancel' && session) cancel(session);
      return; // Notifications can never initiate a turn.
    }
    if (typeof id !== 'string' && typeof id !== 'number') return error(null, -32600, 'Invalid request ID.');
    const invalid = (message: string) => error(id, -32602, message);
    if (!record(params)) return invalid('Expected an ACP parameter object.');
    if (method === 'initialize') {
      if (initialized || !Number.isSafeInteger(params.protocolVersion) || Number(params.protocolVersion) < 1) {
        return invalid('Expected one ACP initialization with a supported protocol version.');
      }
      initialized = true;
      // Resume without replay. The card and its history live in Orchestra, never on disk here.
      return reply(id, {
        protocolVersion: 1, agentInfo: { name: 'orchestra-strict', title: name, version: '1.0.0' },
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } }, authMethods: [],
      });
    }
    if (!initialized) return error(id, -32002, 'Initialize the ACP adapter first.');
    if (method === 'session/new' || method === 'session/resume') {
      const { cwd } = params;
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) return invalid('Expected an absolute working directory.');
      const resume = method === 'session/resume';
      if (resume && (!/^orchestra-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId) ||
          (session && (session.active || session.cwd !== cwd)))) return invalid('Cannot resume this Orchestra session.');
      if (sessions.size >= 64 && !(resume && session)) return error(id, -32000, 'Too many open Orchestra sessions.');
      const key = resume ? sessionId : 'orchestra-' + randomUUID();
      sessions.set(key, { cwd });
      return reply(id, resume ? setup : { sessionId: key, ...setup });
    }
    if (!session) return invalid('Unknown Orchestra session.');
    switch (method) {
      case 'session/set_model':
        return params.modelId === model ? reply(id, {}) : invalid('Only Orchestra Strict is available.');
      case 'session/set_config_option':
        return params.configId === 'model' && params.value === model ? reply(id, { configOptions })
          : invalid('Choose model settings on the Orchestra card.');
      case 'session/close':
        cancel(session);
        sessions.delete(sessionId);
        return reply(id, {});
      case 'session/prompt': {
        if (session.active) return error(id, -32000, 'An Orchestra turn is already running.');
        const blocks = params.prompt;
        if (!Array.isArray(blocks) || !blocks.every((b) => record(b) && b.type === 'text' && typeof b.text === 'string')) {
          return invalid('Orchestra Strict accepts only text requests from a card.');
        }
        // T3 can insert context, orchestration instructions and runtime hints on either side.
        const text = blocks.map((b) => b.text).join('\n');
        if (!text.trim()) return invalid('Missing Orchestra request.');
        void prompt(id, sessionId, session, text);
        return;
      }
      default:
        return error(id, -32601, 'Unsupported ACP method.');
    }
  }

  // Keep reading while a prompt is running so session/cancel can interrupt it.
  output.once('error', shutdown);
  output.once('close', shutdown);
  try {
    let buffer = '';
    input.setEncoding('utf8');
    for await (const chunk of input) {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (line.length > maxLine) return error(null, -32600, 'ACP request too large.');
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          error(null, -32700, 'Invalid ACP JSON.');
          continue;
        }
        receive(message);
      }
      if (buffer.length > maxLine) return error(null, -32600, 'ACP request too large.');
    }
  } finally {
    shutdown();
    output.off('error', shutdown);
    output.off('close', shutdown);
  }
}
