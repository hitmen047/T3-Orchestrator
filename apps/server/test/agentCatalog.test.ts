import { expect, it, onTestFinished, vi } from 'vitest';
import { readAgentCatalog } from '../src/t3/agentCatalog.ts';
import { reply, serve } from './catalogServer.ts';

const token = 'disposable-secret-token';
const account = { providerInstanceId: 'work:1', driverKind: 'codex', displayName: 'Work', canRunChildTask: true, constraints: [] };

it('negotiates MCP, reads a streamed reply before EOF and returns only public per-account choices', async () => {
  const { origin, requests } = await serve(({ id }, res) => {
    const providers = [
      { ...account, auth: { secret: token }, models: [
        { id: 'team/big', label: 'Большая', options: [
          { id: 'speed', values: ['fast'] }, { id: 'custom', role: 'reasoning', values: ['other'] },
          { id: 'reasoningEffort', values: ['high', 'high', '--flag', false, 'true', 'bad=x', ' low', token, 'max'], default: 'high' },
        ] },
        { id: 'team/big' }, { id: '--bad' }, { id: ' padded ' }, { id: 'basic', label: token },
      ] },
      { ...account, providerInstanceId: 'work:2', models: [{ id: 'team/big', options: [{ id: 'effort', values: ['low'] }] }] },
      { ...account, providerInstanceId: 'blocked', constraints: ['private diagnostic ' + token], models: [] },
      { ...account, providerInstanceId: 'offline', canRunChildTask: false, displayName: null, models: [] },
      { ...account, providerInstanceId: '--bad', models: [] },
    ];
    const packet = reply(id, { structuredContent: { providers, inheritedModel: 'team/big', accountDetails: token } });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(': heartbeat\r\n\r\ndata:\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n');
    const event = Buffer.from('event: message\r\ndata: ' + packet.replace(',"result":', ',\r\ndata: "result":') + '\r\n\r\n');
    const boundary = event.indexOf('Большая') + 1;
    res.write(event.subarray(0, boundary));
    setImmediate(() => res.write(event.subarray(boundary))); // No EOF, split in a UTF-8 character.
  }, true);
  const catalog = await readAgentCatalog(origin, token, ['team/big']);
  expect(catalog).toEqual({
    defaultProvider: null,
    providers: [
      { id: 'work:1', driverKind: 'codex', name: 'Work', status: 'ready', models: [
        { slug: 'team/big', name: 'Большая', hidden: false, isDefault: false, effort: { id: 'reasoningEffort', values: ['high', 'max'] } },
        { slug: 'basic', name: 'basic', hidden: false, isDefault: false },
      ] },
      { id: 'work:2', driverKind: 'codex', name: 'Work', status: 'ready', models: [
        { slug: 'team/big', name: 'team/big', hidden: false, isDefault: false, effort: { id: 'effort', values: ['low'] } },
      ] },
      { id: 'blocked', driverKind: 'codex', name: 'Work', status: 'unavailable', models: [] },
      { id: 'offline', driverKind: 'codex', name: 'offline', status: 'unavailable', models: [] },
    ],
  });
  expect(requests.map((r) => r.method)).toEqual(['POST', 'POST', 'POST', 'DELETE']);
  expect(requests.slice(0, 3).map((r) => r.body)).toEqual([
    { jsonrpc: '2.0', method: 'initialize', id: 1, params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: expect.any(Object) } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'tools/call', id: 2, params: { name: 'orchestrator_capabilities', arguments: {} } },
  ]);
  for (const [index, req] of requests.entries()) {
    expect(req.url).toBe('/mcp');
    expect(req.headers.authorization).toBe('Bearer ' + token);
    expect(req.headers.accept).toBe('application/json, text/event-stream');
    expect(req.headers['mcp-session-id']).toBe(index ? 'test-session' : undefined);
    if (index) expect(req.headers['mcp-protocol-version']).toBe('2025-06-18');
  }
});

it('offers named OpenCode variants only for the correct account, separately from effort', async () => {
  const { origin } = await serve(({ id }, res) => {
    const choice = { id: 'variant', values: ['t3:default', 'low', token, '--flag', 'high', 'high', false, 'fast'] };
    const models = [
      { id: 'one', options: [choice] },
      { id: 'two', options: [choice, { id: 'effort', values: ['medium'] }] },
      { id: 'three', options: [choice, choice] },
    ];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(reply(id, { structuredContent: { providers: [
      { ...account, driverKind: 'opencode', models },
      { ...account, providerInstanceId: 'other', models },
    ] } }));
  });
  const { providers } = await readAgentCatalog(origin, token);
  expect(providers[0]?.models.map((m) => m.variants)).toEqual([['low', 'high', 'fast'], undefined, undefined]);
  expect(providers[0]?.models.map((m) => m.effort?.id)).toEqual([undefined, 'effort', undefined]);
  expect(providers[1]?.models.every((m) => !m.variants)).toBe(true);
});

it('reads JSON text and augments a truncated second account even when the first offers that model', async () => {
  const { origin, requests } = await serve(({ id, params }, res) => {
    const search = params?.arguments.search;
    const providers = [
      { ...account, models: [{ id: 'found' }] },
      { ...account, providerInstanceId: 'work:2', omittedModels: search ? 12 : 2,
        models: search ? [{ id: 'found', options: [{ id: 'thought_level', values: ['brief'] }] }, { id: 'known' }] : [{ id: 'known' }] },
    ];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(reply(id, { content: [{ type: 'text', text: JSON.stringify({ providers }) }] }));
  });
  const catalog = await readAgentCatalog(origin, token, ['known', 'found', 'found', '--flag', token, 'x'.repeat(201)]);
  expect(requests.slice(2).map((r) => r.body?.params)).toEqual([
    { name: 'orchestrator_capabilities', arguments: {} },
    { name: 'orchestrator_capabilities', arguments: { search: 'found' } },
  ]);
  expect(catalog.providers[0]?.models).toHaveLength(1);
  expect(catalog.providers[1]).toMatchObject({
    omittedModels: 1, models: [{ slug: 'known' }, { slug: 'found', effort: { id: 'thought_level', values: ['brief'] } }],
  });
});

it('bounds searches for missing models and never requests a provider refresh', async () => {
  const { origin, requests } = await serve(({ id }, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(reply(id, { structuredContent: { providers: [{ ...account, models: [] }] } }));
  });
  const names = Array.from({ length: 50 }, (_, i) => 'missing-' + i);
  await readAgentCatalog(origin, token, names);
  expect(requests.slice(2).map((r) => r.body?.params?.arguments)).toEqual([{}, ...names.slice(0, 6).map((search) => ({ search }))]);
});

it.each(['redirect', 'http', 'rpc', 'tool', 'invalid', 'unrelated id', 'missing providers', 'html', 'oversized'])('rejects %s without exposing response data', async (failure) => {
  const { origin, requests } = await serve(({ id }, res) => {
    if (failure === 'redirect') return res.writeHead(307, { location: '/other' }).end(token);
    if (failure === 'http') return res.writeHead(403).end(token);
    if (failure === 'html') return res.writeHead(200, { 'content-type': 'text/html' }).end(token);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (failure === 'oversized') return res.end(reply(id, { structuredContent: { providers: [], extra: 'x'.repeat(2 * 1024 * 1024) } }));
    if (failure === 'rpc') return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -1, message: token } }));
    if (failure === 'invalid') return res.end(token);
    if (failure === 'unrelated id') return res.end(reply(999, { structuredContent: { providers: [] } }));
    if (failure === 'missing providers') return res.end(reply(id, { structuredContent: { error: token } }));
    res.end(reply(id, { isError: true, content: [{ type: 'text', text: token }], structuredContent: { providers: [] } }));
  });
  await expect(readAgentCatalog(origin, token)).rejects.toThrow(/^Could not read the T3 MCP model catalog\. Check T3 Code and refresh\.$/);
  expect(requests).toHaveLength(3);
});

it('aborts a stalled stream and still closes the assigned MCP session', async () => {
  const controller = new AbortController();
  const { origin, requests } = await serve((_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': heartbeat\n\n');
    setImmediate(() => controller.abort());
  }, true);
  const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
  onTestFinished(() => timer.mockRestore());
  await expect(readAgentCatalog(origin, token)).rejects.toThrow(/timed out/);
  expect(requests.at(-1)?.method).toBe('DELETE');
});

it('rejects external, malformed and credential-bearing origins before sending a token', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  onTestFinished(() => fetch.mockRestore());
  for (const origin of ['https://example.com', 'ftp://localhost', 'http://localhost.example', 'http://u:p@127.0.0.1', 'bad-' + token]) {
    await expect(readAgentCatalog(origin, token)).rejects.toThrow(/^The T3 model catalog requires an authenticated local T3 Code server\.$/);
  }
  expect(fetch).not.toHaveBeenCalled();
});
