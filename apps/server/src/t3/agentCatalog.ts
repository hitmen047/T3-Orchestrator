// Only the public MCP capability tool. The caller owns the short-lived, read-only CLI credential.
import { CatalogId, MAX_MODEL_SEARCHES, type T3ModelCatalogView, type T3ProviderView } from '@t3-orchestra/shared';
import { modelEffort } from './agentOptions.ts';

const PROTOCOL = '2025-06-18';
const MAX_SEARCH_LENGTH = 200; // T3's public "search" input is shorter than a valid model id.
const record = (v: unknown) => v && typeof v === 'object' ? v as Record<string, unknown> : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const validId = (v: unknown): v is string => typeof v === 'string' && v === v.trim() && CatalogId.safeParse(v).success;

/** A POST can stream notifications before its reply and keep the connection open afterwards. */
async function readReply(response: Response, id: number) {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const sse = type === 'text/event-stream';
  if (!response.body || (!sse && type !== 'application/json')) {
    await response.body?.cancel();
    throw new Error();
  }
  const result = (message: Record<string, unknown>) => {
    if (message.jsonrpc !== '2.0' || message.id !== id || message.error || !message.result) throw new Error();
    return record(message.result);
  };
  const decoder = new TextDecoder();
  let buffer = '';
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 2 * 1024 * 1024) throw new Error();
    buffer += decoder.decode(chunk, { stream: true });
    if (!sse) continue;
    const events = buffer.split(/\r?\n\r?\n|\r\r/);
    buffer = events.pop()!;
    for (const event of events) {
      const data = event.split(/\r\n?|\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).join('\n');
      if (!data.trim()) continue;
      const message = record(JSON.parse(data));
      if (message.id === id) return result(message);
    }
  }
  if (sse) throw new Error();
  return result(record(JSON.parse(buffer + decoder.decode())));
}

/** Merge only by exact instance and model id. Search counts refer to that query, not the original catalog. */
function addModels(providers: T3ProviderView[], result: Record<string, unknown>, token: string, search?: string) {
  if (result.isError) throw new Error();
  const text = list(result.content).map(record).find((block) => block.type === 'text')?.text;
  const raw = result.structuredContent ?? text;
  const rows = record(typeof raw === 'string' ? JSON.parse(raw) : raw).providers;
  if (!Array.isArray(rows)) throw new Error();
  const label = (v: unknown, fallback: string) =>
    typeof v === 'string' && v.trim() && v.length <= 256 && !v.includes(token) && !/[\r\n]/.test(v) ? v.trim() : fallback;
  for (const row of rows) {
    const p = record(row);
    const id = p.providerInstanceId;
    if (!validId(id) || id.includes(token) || !Array.isArray(p.models)) continue;
    const ready = p.canRunChildTask === true && Array.isArray(p.constraints) && !p.constraints.length;
    let provider = providers.find((entry) => entry.id === id);
    if (!provider) {
      if (search) continue;
      provider = { id, name: label(p.displayName, id), status: ready ? 'ready' : 'unavailable', models: [] };
      if (validId(p.driverKind) && !p.driverKind.includes(token)) provider.driverKind = p.driverKind;
      if (typeof p.omittedModels === 'number' && Number.isSafeInteger(p.omittedModels) && p.omittedModels > 0) {
        provider.omittedModels = p.omittedModels;
      }
      providers.push(provider);
    }
    if (!ready) provider.status = 'unavailable';
    const listed = new Set(provider.models.map((model) => model.slug));
    for (const model of p.models) {
      const m = record(model);
      const slug = m.id;
      if (!validId(slug) || slug.includes(token) || listed.has(slug)) continue;
      listed.add(slug);
      const options = list(m.options).map(record).map((o) => ({
        id: o.id, values: list(o.values).filter((v): v is string => validId(v) && !v.includes(token)),
      }));
      const effort = modelEffort(options);
      // OpenCode variants can set more than reasoning. Keep them separate from effort and from CLI settings.
      const variant = options.filter((o) => o.id === 'variant');
      const variants = !effort && p.driverKind === 'opencode' && variant.length === 1
        ? [...new Set(variant[0]!.values.filter((v) => v !== 't3:default' && v !== 'true' && v !== 'false'))] : [];
      provider.models.push({
        slug, name: label(m.label, slug), isDefault: false, hidden: false,
        ...(effort && { effort }), ...(variants.length && { variants }),
      });
      if (search && provider.omittedModels) {
        provider.omittedModels--;
        if (!provider.omittedModels) delete provider.omittedModels;
      }
    }
  }
}

export async function readAgentCatalog(origin: string, token: string, searches: readonly string[] = []): Promise<T3ModelCatalogView> {
  let endpoint: URL;
  try {
    endpoint = new URL('/mcp', origin);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) || !token.trim()) throw new Error();
  } catch {
    throw new Error('The T3 model catalog requires an authenticated local T3 Code server.');
  }
  const headers: Record<string, string> = {
    authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
  };
  const signal = AbortSignal.timeout(15_000);
  let nextId = 1;
  async function post(method: 'initialize' | 'notifications/initialized' | 'tools/call', params?: object) {
    const id = method === 'notifications/initialized' ? undefined : nextId++;
    const response = await fetch(endpoint, {
      method: 'POST', headers, signal, redirect: 'error', body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (!response.ok || id === undefined) {
      await response.body?.cancel();
      if (!response.ok) throw new Error();
      return {};
    }
    const session = response.headers.get('mcp-session-id');
    if (method === 'initialize' && session) headers['mcp-session-id'] = session;
    return readReply(response, id);
  }
  try {
    const { protocolVersion } = await post('initialize', {
      protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'T3 Orchestra', version: '0.1.0' },
    });
    if (typeof protocolVersion !== 'string' || !['2025-03-26', PROTOCOL, '2025-11-25'].includes(protocolVersion)) throw new Error();
    headers['mcp-protocol-version'] = protocolVersion;
    await post('notifications/initialized');
    const providers: T3ProviderView[] = [];
    const load = async (search?: string) => {
      const result = await post('tools/call', { name: 'orchestrator_capabilities', arguments: search ? { search } : {} });
      addModels(providers, result, token, search);
    };
    await load();
    let remaining = MAX_MODEL_SEARCHES;
    for (const search of new Set(searches)) {
      if (!remaining || !providers.length) break;
      if (!validId(search) || search.length > MAX_SEARCH_LENGTH || search.includes(token)) continue;
      const listed = (p: T3ProviderView) => p.models.some((m) => m.slug === search);
      if (providers.some(listed) && !providers.some((p) => p.omittedModels && !listed(p))) continue;
      await load(search);
      remaining--;
    }
    return { defaultProvider: null, providers };
  } catch {
    // Keep raw fetch/JSON errors and T3 diagnostics out of logs, the UI and Activity.
    throw new Error(signal.aborted ? 'T3 model catalog timed out. Try refreshing.' : 'Could not read the T3 MCP model catalog. Check T3 Code and refresh.');
  } finally {
    if (headers['mcp-session-id']) {
      await fetch(endpoint, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(1500) })
        .then((res) => res.body?.cancel()).catch(() => {});
    }
  }
}
