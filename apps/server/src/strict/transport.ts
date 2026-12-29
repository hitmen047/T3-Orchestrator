// Each turn gets a single-use pipe. There is no permanent HTTP endpoint for starting agents.
// The path is derived locally, never supplied as a URL or command by T3 or the model.
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { STRICT_MODEL } from '@t3-orchestra/shared';

const ticketPattern = new RegExp(`\\[\\[${STRICT_MODEL}:([a-f0-9]{64})\\]\\]`, 'g');
export function messageDigest(message: string) {
  return createHash('sha256').update(message.trim()).digest('hex');
}
function pipe(key: string) {
  const name = 'orchestra-' + messageDigest(key).slice(0, 32);
  return process.platform === 'win32' ? '\\\\.\\pipe\\' + name : path.join(os.tmpdir(), name + '.sock');
}

function receive(socket: net.Socket, maxBytes: number, callback: (message: unknown) => void) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', function onData(data: string) {
    buffer += data;
    if (buffer.length > maxBytes) return socket.destroy();
    if (!buffer.includes('\n')) return;
    socket.off('data', onData);
    try { callback(JSON.parse(buffer)); } catch { socket.destroy(); }
  });
}

export async function submitStrictTurn(input: { cwd: string; prompt: string; signal: AbortSignal }): Promise<string> {
  const tickets = [...input.prompt.matchAll(ticketPattern)];
  const key = tickets[0]?.[1];
  if (tickets.length !== 1 || !key) throw new Error('Start this turn from an Orchestra card.');
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(90 * 60_000)]);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipe(key));
    const abort = () => { socket.destroy(); };
    signal.addEventListener('abort', abort, { once: true });
    socket.once('connect', () => socket.write(JSON.stringify({ key, cwd: input.cwd }) + '\n'));
    socket.on('error', abort);
    socket.once('close', () => {
      signal.removeEventListener('abort', abort);
      reject(new Error('Orchestra did not confirm this turn.'));
    });
    receive(socket, 2_000_000, (response) => {
      if (response && typeof response === 'object' && 'text' in response && typeof response.text === 'string') {
        resolve(response.text);
      }
      socket.end();
    });
  });
}

export interface Ticket {
  message: string;
  cancel: () => void;
  done: Promise<void>;
}

export async function listenForTurn(
  execute: (cwd: string, signal: AbortSignal) => Promise<string>,
  timeoutMs = 120_000,
): Promise<Ticket> {
  const key = randomBytes(32).toString('hex');
  const controller = new AbortController();
  const clients = new Set<net.Socket>();
  let resolve!: () => void;
  const done = new Promise<void>((finish) => { resolve = finish; });
  let claimed = false;
  const server = net.createServer((socket) => {
    clients.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => clients.delete(socket));
    socket.setTimeout(5_000, () => socket.destroy());
    receive(socket, 16_384, (request) => {
      if (claimed || !request || typeof request !== 'object' || !('key' in request) || request.key !== key ||
          !('cwd' in request) || typeof request.cwd !== 'string' || !path.isAbsolute(request.cwd)) {
        socket.destroy();
        return;
      }
      claimed = true;
      server.close();
      clearTimeout(timer);
      socket.setTimeout(0);
      for (const other of clients) if (other !== socket) other.destroy();
      socket.once('close', () => controller.abort());
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(89 * 60_000)]);
      void execute(request.cwd, signal)
        .then((text) => socket.end(JSON.stringify({ text }) + '\n'), () => socket.destroy())
        .finally(resolve);
    });
  });
  server.maxConnections = 4;
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(pipe(key), () => { server.off('error', reject); ready(); });
  });
  server.unref();
  const cancel = () => {
    clearTimeout(timer);
    if (server.listening) server.close();
    for (const socket of clients) socket.destroy();
    controller.abort();
    if (!claimed) resolve();
  };
  server.on('error', cancel);
  const timer = setTimeout(cancel, timeoutMs);
  timer.unref();
  return { message: `[[${STRICT_MODEL}:${key}]]`, cancel, done };
}
