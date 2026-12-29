import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { onTestFinished } from 'vitest';

type Rpc = { jsonrpc: string; method: string; id?: number; params?: { name: string; arguments: { search?: string } } };
export const reply = (id: number | undefined, result: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result });

/** Listen only on an ephemeral loopback port. No CLI, server runtime files or provider calls. */
export async function serve(call: (body: Rpc, res: ServerResponse) => void, session = false) {
  const requests: { method?: string; url?: string; headers: IncomingHttpHeaders; body?: Rpc }[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body: Rpc | undefined = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.method === 'DELETE') return res.writeHead(405).end();
    if (!body) return res.writeHead(400).end();
    if (body.method === 'initialize') {
      if (session) res.setHeader('Mcp-Session-Id', 'test-session');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(reply(body.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} } }));
    }
    if (body.method === 'notifications/initialized') return res.writeHead(202).end();
    call(body, res);
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local TCP port.');
  return { origin: 'http://127.0.0.1:' + address.port, requests };
}
