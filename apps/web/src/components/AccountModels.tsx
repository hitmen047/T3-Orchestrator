import { CatalogId, STRICT_MODEL, type T3ModelCatalogView, type T3ProviderView } from '@t3-orchestra/shared';
import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { useMoreAgentModels } from '@/api/settings';
import { providerLabel } from '@/components/ModelSelect';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** The ACP transport is never a user-selectable model. The strict list is complete, so
 * free-text search must not expand it with ordinary T3 models. */
export function pickerCatalog(catalog: T3ModelCatalogView | undefined, strict: boolean) {
  if (!catalog) return;
  const providers = catalog.providers.filter((p) => !(
    (p.driverKind === 'acpRegistry' || p.id === catalog.strict?.provider) && p.models.some((m) => m.slug === STRICT_MODEL)
  ));
  if (!strict) return { ...catalog, providers };
  return {
    ...catalog,
    defaultProvider: null,
    providers: providers.flatMap((p) => {
      const account = catalog.strict?.accounts.find((a) => a.provider === p.id);
      if (!account?.models.length) return [];
      const models = p.models.filter((m) => account.models.includes(m.slug));
      return models.length ? [{ ...p, models, omittedModels: undefined }] : [];
    }),
  };
}

/** MCP has search but no pagination. A shared prefix is a search term, never a model choice. */
function modelFamily(account: T3ProviderView) {
  const counts = new Map<string, number>();
  for (const model of account.models) {
    if (model.hidden || model.unavailable) continue;
    const prefix = model.slug.match(/^[a-z]{2,40}(?=[-_.:/\d])/i)?.[0]?.toLowerCase();
    if (prefix) counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  return [...counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** Only expand a shortlist when the user actually opens this account's model picker. */
export function useAccountModels(account?: T3ProviderView) {
  const [lookup, setLookup] = useState<{ account: string; term: string; manual: boolean }>();
  const canSearch = account?.status === 'ready' && !!account.omittedModels;
  const current = canSearch && lookup?.account === account.id ? lookup : undefined;
  const query = useMoreAgentModels(current?.term ?? null);
  const extra = current && !query.isError
    ? query.data?.providers.find((p) => p.id === current.account && p.status === 'ready') : undefined;
  const listed = account?.models ?? [];
  const ids = new Set(listed.map((m) => m.slug));
  const models = [...listed, ...(extra?.models ?? []).filter((m) => !ids.has(m.slug))];

  return {
    models,
    canSearch,
    remaining: Math.max(0, (account?.omittedModels ?? 0) - (models.length - listed.length)),
    searching: !!current && query.isFetching,
    failed: !!current && query.isError,
    searched: current?.manual ? current.term : null,
    expand() {
      if (!canSearch || current) return;
      const term = modelFamily(account);
      if (term) setLookup({ account: account.id, term, manual: false });
    },
    search(term: string) {
      if (!canSearch) return;
      if (current?.term === term && !query.isFetching) void query.refetch();
      setLookup({ account: account.id, term, manual: true });
    },
  };
}

export function MoreModels({ account, list, onSelect }: {
  account: T3ProviderView;
  list: ReturnType<typeof useAccountModels>;
  onSelect: (model: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const term = text.trim();
  const valid = CatalogId.safeParse(term).success;
  const matches = list.models.filter((m) => !m.hidden && !m.unavailable &&
    [m.name, m.slug].some((v) => v.toLowerCase().includes(term.toLowerCase())));
  const name = providerLabel(account);
  if (!open && !list.remaining) return null;
  return (
    <div className="col-span-full grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5 text-xs">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex max-w-full min-w-0 items-center gap-1 justify-self-start text-primary hover:underline">
        <ChevronDown className={open ? 'size-3 shrink-0' : 'size-3 shrink-0 -rotate-90'} />
        <span className="truncate">{list.searching ? 'Loading more models…' : `Find more models for ${name}`}</span>
      </button>
      {open && (
        <>
          <div className="flex min-w-0 items-center gap-1.5">
            <Input className="h-7 min-w-0" aria-label={`Search models for ${name}`} placeholder="Filter by name or ID" maxLength={200}
              value={text} onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                if (valid && !list.searching) list.search(term);
              }} />
            <Button size="xs" variant="outline" disabled={!valid || list.searching} onClick={() => list.search(term)}>Search T3</Button>
          </div>
          <div role="status" className="text-muted-foreground empty:hidden">
            {list.searching ? 'Looking for more models…'
              : list.failed ? 'Could not load more models. The original choices are still available.'
              : !term ? 'T3 sent a short list for this account. Search T3 to find other models.'
              : !matches.length && list.searched === term ? 'No matching models on this account. Try a different name or ID.'
              : !matches.length ? 'No local match. Search T3 to check the full catalog.' : null}
          </div>
          {term && (
            <div className="grid max-h-36 min-w-0 grid-cols-[minmax(0,1fr)] overflow-y-auto scrollbar-thin">
              {matches.map((m) => (
                <button key={m.slug} type="button" className="truncate rounded px-2 py-1.5 text-left hover:bg-accent focus-visible:bg-accent"
                  onClick={() => { onSelect(m.slug); setOpen(false); setText(''); }}>
                  {m.name}{m.slug !== m.name && <span className="ml-2 text-muted-foreground">{m.slug}</span>}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
