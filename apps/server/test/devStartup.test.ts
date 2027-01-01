import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { killTree } from '../src/project-run/system.ts';

async function availablePort(host: string) {
  const server = net.createServer().listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('Could not choose a TCP port');
  return address.port;
}

// On Windows the old watcher could hang before main() only when concurrently
// piped its stdio. Starting the server in isolation does not exercise this path.
it.runIf(process.env.T3ORCHESTRA_DEV_SMOKE === '1')('serves the initial board requests through pnpm dev', async () => {
  const apiPort = await availablePort('127.0.0.1');
  const webPort = await availablePort('localhost');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-dev-'));
  const url = `http://localhost:${webPort}`;
  const dev = spawn('pnpm dev', {
    cwd: path.resolve(import.meta.dirname, '../../..'),
    shell: true, windowsHide: true, detached: process.platform !== 'win32',
    env: {
      ...process.env, NODE_ENV: 'development', T3ORCHESTRA_FAKE_T3: '1',
      T3ORCHESTRA_HOME: home, T3CODE_HOME: path.join(home, '.t3'),
      T3ORCHESTRA_PORT: String(apiPort), T3ORCHESTRA_WEB_PORT: String(webPort),
    },
  });
  let log = '';
  const collect = (chunk: Buffer) => { log = (log + chunk).slice(-4000); };
  dev.stdout.on('data', collect);
  dev.stderr.on('data', collect);
  const closed = once(dev, 'close');
  try {
    const get = (uri: string) => fetch(uri, { signal: AbortSignal.timeout(8000) });
    // As soon as Vite serves the page, issue the same requests as the UI.
    // Waiting for the API first or retrying a 502 would hide the startup race.
    await vi.waitFor(async () => {
      expect(await (await get(url)).text()).toContain('/@vite/client');
    }, { timeout: 15_000, interval: 100 });
    const api = async (route: string) => {
      const response = await get(url + '/api/' + route);
      expect(response.status, route).toBe(200);
      return response;
    };
    const [health, settings, boards, stream] = await Promise.all([
      api('health'), api('settings'), api('boards'), api('stream'),
    ]);
    expect(await health.json()).toMatchObject({ fake: true, serverReachable: true });
    expect(await settings.json()).toHaveProperty('boardDefaults');
    expect(await boards.json()).toEqual([]);
    expect(await (await api('settings/info')).json()).toMatchObject({ dataDir: home, port: apiPort, fake: true });
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      let message = '';
      while (!message.includes('\n\n')) {
        const { value, done } = await reader.read();
        if (done) break;
        message += value;
      }
      expect(message).toContain('event: health');
    } finally {
      await reader.cancel();
    }
  } catch (err) {
    throw new Error(`Development startup failed\n${log}`, { cause: err });
  } finally {
    if (dev.pid && dev.exitCode === null && dev.signalCode === null) await killTree(dev.pid);
    await closed;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}, 35_000);
