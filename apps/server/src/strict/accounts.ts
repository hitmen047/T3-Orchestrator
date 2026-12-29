// Account bindings are local administrator input. Neither a prompt nor the board API can
// specify a binary, override an environment variable, choose a login directory or widen this list.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CatalogId, STRICT_MODEL, catalogForModels, type T3ModelCatalogView } from '@t3-orchestra/shared';
import type { EngineContext } from '../engine/context.ts';
import type { StrictProfiles } from '../t3/T3Client.ts';
import { validCliModel } from './cli.ts';

const absolute = z.string().min(1).max(4096).refine((p) => path.isAbsolute(p) && !p.includes('\0'));
const account = z.strictObject({
  provider: CatalogId,
  driver: z.enum(['codex', 'claudeAgent']),
  binary: absolute,
  home: absolute,
  email: z.email().max(256).optional(),
  workspace: z.string().trim().min(1).max(256).optional(),
  // Do not let a provider's own aliases such as Auto choose a different model.
  models: z.array(CatalogId).min(1).max(40),
}).refine((a) => a.models.every((m) => validCliModel(a.driver, m)));

export const StrictConfig = z.strictObject({
  provider: CatalogId,
  accounts: z.array(account).min(1).max(20),
}).refine(({ provider, accounts }) =>
  !accounts.some((a) => a.provider === provider) && new Set(accounts.map((a) => a.provider)).size === accounts.length &&
  new Set(accounts.flatMap((a) => a.models)).size <= 60);
export type StrictConfig = z.infer<typeof StrictConfig>;
export type BoundAccount = StrictConfig['accounts'][number] & { email: string; workspaceId?: string };
export interface VerifiedBindings { provider: string; accounts: BoundAccount[] }

export function readStrictConfig(dataDir: string): StrictConfig | undefined {
  try {
    const file = path.join(dataDir, 'strict-agents.json');
    if (fs.statSync(file).size > 128 * 1024) throw new Error();
    return StrictConfig.parse(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    // Parse errors can contain snippets of login metadata. Never forward them.
    throw new Error('Check the account bindings in strict-agents.json. The file is invalid or unreadable.');
  }
}

export function adapterCommand() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const entry = path.resolve(here, path.basename(here) === 'dist' ? 'acp.js' : '../../dist/acp.js');
  return { binary: process.execPath, entry };
}

function samePath(a: string, b: string) {
  return path.isAbsolute(a) && path.isAbsolute(b) && path.relative(a, b) === '';
}

/** Only discover native executables in known installation folders. Never execute a PATH
 * match, provider-supplied executable or an arbitrary command in the project. */
function standardAccount(identity: StrictProfiles['accounts'][number], t3Home: string): BoundAccount | undefined {
  if (identity.provider !== identity.driver && !identity.profilePath) return;
  const home = os.homedir();
  const codex = identity.driver === 'codex';
  const name = codex ? 'codex' : 'claude';
  const candidates = process.platform === 'win32'
    ? [path.join(home, '.local/bin', name + '.exe'),
      ...(codex && process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Programs/OpenAI/Codex/bin/codex.exe')] : [])]
    : [path.join(home, '.local/bin', name), '/usr/local/bin/' + name, '/opt/homebrew/bin/' + name];
  const binary = candidates.find((p) => fs.existsSync(p));
  const configured = identity.profilePath ?? path.join(home, '.' + name);
  const dir = /^[~][\\/]/.test(configured) ? path.resolve(home, configured.slice(2)) : configured;
  if (!binary || !path.isAbsolute(dir) || /^[\\/]{2}/.test(dir) || dir.includes('\0')) return;
  const inside = (base: string, child: string) => {
    const rel = path.relative(base, child);
    return rel && !path.isAbsolute(rel) && !rel.startsWith('..' + path.sep) && rel !== '..';
  };
  // Automatically discover local profiles only below known roots. Other locations need
  // an explicit binding in strict-agents.json. Never follow a junction out of a root.
  try {
    if (![home, t3Home].some((base) => base && inside(base, dir) &&
      inside(fs.realpathSync.native(base), fs.realpathSync.native(dir)))) return;
    if (!fs.statSync(dir).isDirectory()) return;
  } catch { return; }
  const models = identity.models.filter((m) => validCliModel(identity.driver, m)).slice(0, 40);
  const { provider, driver, email, workspaceId } = identity;
  return { provider, driver, email, workspaceId, binary, home: dir, models };
}

export async function resolveBindings(ctx: EngineContext, catalog: T3ModelCatalogView, config?: StrictConfig): Promise<VerifiedBindings> {
  if (ctx.config.fakeT3 || !ctx.t3.strictProfiles) throw new Error('Strict mode needs a local T3 Code server with Orchestra ACP.');
  const profiles = await ctx.t3.strictProfiles().catch(() => undefined);
  if (!profiles) throw new Error('Cannot verify local T3 provider identities. Refresh and try again.');
  const command = adapterCommand();
  const adapters = profiles.adapters.filter((a) => samePath(a.binary, command.binary) && samePath(a.entry, command.entry) &&
    (!config || a.provider === config.provider) && catalog.providers.some((p) => p.id === a.provider &&
      p.driverKind === 'acpRegistry' && p.models.some((m) => m.slug === STRICT_MODEL)));
  if (adapters.length !== 1) throw new Error('Check the local Orchestra ACP command and instance ID. Refresh T3 models after discovery.');
  const accounts: BoundAccount[] = [];
  for (const identity of profiles.accounts) {
    const binding = config ? config.accounts.find((a) => a.provider === identity.provider) : standardAccount(identity, ctx.config.t3Home);
    if (!binding || binding.driver !== identity.driver ||
        (binding.email && binding.email.toLowerCase() !== identity.email.toLowerCase())) continue;
    const models = binding.models.filter((m) => identity.models.includes(m));
    if (models.length) accounts.push({ ...binding, email: identity.email, workspaceId: identity.workspaceId, models });
  }
  return { provider: adapters[0]!.provider, accounts };
}

export function publicBindings(config: StrictConfig, catalog: T3ModelCatalogView): NonNullable<T3ModelCatalogView['strict']> {
  const available = (id: string, driver: string) => catalog.providers.find((p) =>
    p.id === id && p.driverKind === driver && p.status === 'ready');
  const transport = available(config.provider, 'acpRegistry');
  if (!transport?.models.some((m) => m.slug === STRICT_MODEL && !m.unavailable)) {
    return { provider: config.provider, accounts: [], error: 'The Orchestra ACP provider is unavailable. Check its instance ID and refresh T3 models.' };
  }
  const accounts = config.accounts.flatMap(({ provider, driver, models }) => {
    const current = available(provider, driver);
    const allowed = current?.models.filter((m) => !m.hidden && !m.unavailable && models.includes(m.slug)).map((m) => m.slug);
    return allowed?.length ? [{ provider, models: allowed }] : [];
  });
  return { provider: config.provider, accounts, ...(!accounts.length && { error: 'No bound accounts and models are available for strict mode.' }) };
}

/** One verification per launch. Keep login metadata separate from the public catalog. */
export async function loadAgentCatalog(ctx: EngineContext, refresh: boolean, searches: readonly (string | null | undefined)[],
  includeBindings: boolean): Promise<{ catalog: T3ModelCatalogView; bindings?: VerifiedBindings }> {
  const read = (batch: string[]) => ctx.t3.agentCatalog(refresh, batch);
  if (!includeBindings) return { catalog: await catalogForModels(searches, read) };
  let config: StrictConfig | undefined;
  let error: string | undefined;
  try {
    config = readStrictConfig(ctx.config.dataDir);
  } catch (e) {
    error = (e as Error).message;
  }
  const extra = config ? [STRICT_MODEL, ...config.accounts.flatMap((a) => a.models)] : [];
  let catalog = await catalogForModels([...searches, ...extra], read);
  const unavailable = (error: string) => ({ catalog: {
    ...catalog, strict: { provider: config?.provider ?? null, error, accounts: [] },
  } });
  if (error) return unavailable(error);
  if (!config && !catalog.providers.some((p) => p.driverKind === 'acpRegistry' && p.models.some((m) => m.slug === STRICT_MODEL))) return { catalog };
  let bindings: VerifiedBindings;
  try {
    bindings = await resolveBindings(ctx, catalog, config);
  } catch (e) {
    return unavailable((e as Error).message);
  }
  const omitted = bindings.accounts.flatMap((a) => {
    const p = catalog.providers.find((p) => p.id === a.provider);
    return p?.omittedModels ? a.models.filter((m) => !p.models.some((entry) => entry.slug === m)) : [];
  });
  if (omitted.length && !config) {
    try {
      catalog = await catalogForModels([...searches, ...omitted], read);
    } catch {
      return unavailable('Could not verify additional strict models. Refresh T3 models and try again.');
    }
  }
  return { catalog: { ...catalog, strict: publicBindings(bindings, catalog) }, bindings };
}

/** Ordinary catalog reads keep working even when the optional local bindings are invalid. */
export async function catalogWithBindings(ctx: EngineContext, refresh: boolean, searches: readonly (string | null | undefined)[]) {
  return (await loadAgentCatalog(ctx, refresh, searches, true)).catalog;
}
