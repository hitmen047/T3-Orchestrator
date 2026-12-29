import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { STRICT_MODEL, type T3ModelCatalogView } from '@t3-orchestra/shared';
import { normalizeStrictProfiles } from '../src/t3/CliT3Client.ts';
import { normalizeModelCatalog } from '../src/t3/T3Client.ts';
import { adapterCommand, publicBindings, resolveBindings, StrictConfig } from '../src/strict/accounts.ts';
import type { EngineContext } from '../src/engine/context.ts';

const entry = adapterCommand();
const profile = { instanceId: 'work', driver: 'codex', status: 'ready',
  auth: { type: 'chatgpt', email: 'test@example.invalid', workspaceId: 'org' },
  models: [{ slug: 'gpt-1' }, { slug: 'gpt-2' }, { slug: 'gpt-3' }],
};
const transport = { driver: 'acpRegistry', status: 'ready', instanceId: 'local' };
const source = { driver: 'acpRegistry', config: { source: 'local', commandPath: entry.binary, commandArgs: [entry.entry] } };
const account = { provider: 'work', driver: 'codex' as const, binary: entry.binary, home: path.dirname(entry.entry),
  email: profile.auth.email, models: ['gpt-1', 'gpt-2', 'gpt-4'] };
const config = { provider: 'local', accounts: [account] };
const model = (slug: string) => ({ slug, name: slug, hidden: false, isDefault: false });
const catalog: T3ModelCatalogView = {
  defaultProvider: null, providers: [
    { id: 'local', name: 'Orchestra', driverKind: 'acpRegistry', status: 'ready', models: [model(STRICT_MODEL)] },
    { id: 'work', name: 'Work', driverKind: 'codex', status: 'ready', models: ['gpt-1', 'gpt-2', 'gpt-3', 'gpt-4'].map(model) },
  ],
};
const profiles = () => normalizeStrictProfiles({
  providers: [profile, transport],
  settings: { providerInstances: { local: source }, providerModelPreferences: { work: { hiddenModels: ['gpt-2'] } } },
});
const context = (value: ReturnType<typeof profiles>) => ({
  config: { fakeT3: false }, t3: { strictProfiles: vi.fn().mockResolvedValue(value) },
} as unknown as EngineContext);

it('keeps the strict bridge out of ordinary T3 pickers while preserving unrelated ACP providers', () => {
  const raw = { providers: [
    { ...transport, models: [model(STRICT_MODEL)] },
    { ...transport, instanceId: 'other', models: [model('editor')] },
  ], settings: { providerInstances: { local: source } } };
  expect(normalizeModelCatalog(raw).providers.map((p) => p.id)).toEqual(['other']);
  expect(normalizeStrictProfiles(raw).adapters).toEqual([{ provider: 'local', ...entry }]);
});

it('uses the common models of the exact provider, file bindings, visible T3 profile and public catalog', async () => {
  const verified = await resolveBindings(context(profiles()), catalog, config);
  expect(verified.accounts).toEqual([{ ...account, workspaceId: 'org', models: ['gpt-1'] }]);
  expect(publicBindings(verified, catalog)).toEqual({ provider: 'local', accounts: [{ provider: 'work', models: ['gpt-1'] }] });
  expect(publicBindings(verified, { ...catalog, providers: [catalog.providers[0]!] }).accounts).toEqual([]);
  expect(publicBindings(verified, { ...catalog, providers: [catalog.providers[1]!] }).error).toMatch(/ACP/);
});

it('does not expose anonymous, disabled, key-based, incomplete or unready Codex profiles', () => {
  const auth = profile.auth;
  const providers = [
    { ...profile, enabled: false }, { ...profile, status: 'error' }, { ...profile, auth: {} },
    { ...profile, auth: { ...auth, type: 'apiKey' } }, { ...profile, auth: { ...auth, workspaceId: '' } },
    { ...profile, auth: { ...auth, email: '' } },
  ];
  expect(normalizeStrictProfiles({ providers }).accounts).toEqual([]);
});

it('discovers the login folder of a second Codex subscription without inheriting commands or environment', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-logins-'));
  const base = path.join(home, 'user');
  const shadow = path.join(base, '.t3', 'second');
  const binary = path.join(base, '.local', 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
  fs.mkdirSync(shadow, { recursive: true });
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, 'fixture');
  const spy = vi.spyOn(os, 'homedir').mockReturnValue(base);
  onTestFinished(() => {
    spy.mockRestore();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const work = { driver: 'codex', config: { homePath: '~/.codex', shadowHomePath: '~/.t3/stale',
    binaryPath: 'other', launchArgs: '--other', env: { key: 'sensitive' } } };
  const value = normalizeStrictProfiles({
    providers: [{ ...profile, runtimePaths: { homePath: base, shadowHomePath: shadow } }, transport],
    settings: { providerInstances: { local: source, work } },
  });
  expect(value.accounts[0]?.profilePath).toBe(shadow);
  expect(JSON.stringify(value)).not.toMatch(/--other|sensitive/);
  const ctx = context(value);
  ctx.config.t3Home = path.join(base, '.t3');
  const selected = (await resolveBindings(ctx, catalog)).accounts[0];
  expect(selected).toMatchObject({ home: shadow, binary, workspaceId: 'org' });
  value.accounts[0]!.profilePath = '~/.t3/second';
  expect((await resolveBindings(ctx, catalog)).accounts[0]?.home).toBe(shadow);
  value.accounts[0]!.profilePath = home;
  expect((await resolveBindings(ctx, catalog)).accounts).toEqual([]);
  delete value.accounts[0]!.profilePath;
  expect((await resolveBindings(ctx, catalog)).accounts).toEqual([]);
});

it('rejects a duplicate adapter or a different executable and refuses provider identity changes', async () => {
  const first = profiles();
  const other = profiles();
  other.adapters[0]!.binary = path.join(path.dirname(entry.binary), 'other');
  await expect(resolveBindings(context(other), catalog, config)).rejects.toThrow(/command/);
  first.adapters.push({ ...first.adapters[0]! });
  await expect(resolveBindings(context(first), catalog, config)).rejects.toThrow(/command/);
  for (const mismatch of [{ email: 'other@example.invalid' }, { driver: 'claudeAgent' as const }, { provider: 'different' }]) {
    const value = profiles();
    Object.assign(value.accounts[0]!, mismatch);
    expect((await resolveBindings(context(value), catalog, config)).accounts).toEqual([]);
  }
  const withArgs = { ...source, config: { ...source.config, commandArgs: [entry.entry, '--extra'] } };
  expect(normalizeStrictProfiles({ providers: [transport], settings: { providerInstances: { local: withArgs } } }).adapters).toEqual([]);
});

it('refuses ambiguous local configuration and credentials in the binding file', () => {
  expect(StrictConfig.safeParse(config).success).toBe(true);
  for (const patch of [{ binary: 'codex' }, { home: '.' }, { provider: 'local' }, { models: ['auto'] },
    { driver: 'cursor' }, { token: 'sensitive' }, { models: ['claude-test-1'] }]) {
    expect(StrictConfig.safeParse({ ...config, accounts: [{ ...account, ...patch }] }).success).toBe(false);
  }
  expect(StrictConfig.safeParse({ ...config, accounts: [account, account] }).success).toBe(false);
});
