import type { DiffFile, DiffView } from '@t3-orchestra/shared';
import { ChevronLeft, ChevronRight, Columns2, FileDiff, GitBranch, RefreshCw, Rows2, TriangleExclamationPoint, X } from 'lucide-react';
import { memo, useMemo, useState, type ReactNode } from 'react';
import { errorMessage, isApiError } from '@/api/client';
import { useTaskDiff, useTaskPatch } from '@/api/tasks';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/spinner';
import { readString, writeString } from '@/lib/storage';
import { cn } from '@/lib/utils';
import { VirtualPatch } from './VirtualPatch';

const PAGE_SIZE = 25;

function fileLabel(file: DiffFile | string) {
  if (typeof file === 'string') return file;
  return file.previousPath ? `${file.previousPath} → ${file.path}` : file.path;
}

function FileList<T extends string | DiffFile>({ files, label, children }: {
  files: T[];
  label: string;
  children: (file: T) => ReactNode;
}) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const paged = files.length > PAGE_SIZE;
  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim();
    return q && paged ? files.filter((file) => fileLabel(file).toLowerCase().includes(q)) : files;
  }, [files, paged, search]);
  const last = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1);
  const current = Math.min(page, last);
  const start = current * PAGE_SIZE;
  return (
    <div className="overflow-hidden rounded-md border border-border">
      {paged && (
        <div className="flex items-center gap-1.5 border-b border-border px-2 py-1 text-xs text-muted-foreground">
          <Input type="search" value={search} aria-label={`Filter ${label}`} placeholder="Filter by path"
            className="h-6 flex-1 text-xs" onChange={(e) => { setSearch(e.target.value); setPage(0); }} />
          <span className="tabular">{filtered.length ? `${start + 1}–${Math.min(filtered.length, start + PAGE_SIZE)} of ${filtered.length}` : 'No matches'}</span>
          <Button variant="ghost" size="icon-xs" aria-label={`Previous ${label}`} disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft /></Button>
          <Button variant="ghost" size="icon-xs" aria-label={`Next ${label}`} disabled={current === last} onClick={() => setPage(current + 1)}><ChevronRight /></Button>
        </div>
      )}
      <ul key={current + ':' + search} aria-label={label} className="max-h-56 divide-y divide-border overflow-y-auto scrollbar-thin">
        {filtered.slice(start, start + PAGE_SIZE).map((file) => (
          <li key={typeof file === 'string' ? file : file.path}>{children(file)}</li>
        ))}
      </ul>
    </div>
  );
}

function Patch({ taskId, baseSha, head, path, refresh, close }: {
  taskId: string;
  baseSha: string;
  head: string;
  path: string | null;
  refresh: () => void;
  close: () => void;
}) {
  const query = useTaskPatch(taskId, baseSha, head, path);
  const [split, setSplit] = useState(() => readString('diffFormat') === 'side-by-side');
  const changeFormat = (next: boolean) => {
    writeString('diffFormat', next ? 'side-by-side' : 'line-by-line');
    setSplit(next);
  };
  const stale = isApiError(query.error, 'ILLEGAL_TRANSITION');
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-1 text-xs">
        <span className="min-w-0 flex-1 truncate font-mono" title={path ?? undefined}>{path ?? 'All changes'}</span>
        <Button size="xs" variant={!split ? 'secondary' : 'ghost'} onClick={() => changeFormat(false)} aria-pressed={!split}>
          <Rows2 /> Unified
        </Button>
        <Button size="xs" variant={split ? 'secondary' : 'ghost'} onClick={() => changeFormat(true)} aria-pressed={split}>
          <Columns2 /> Split
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label="Close diff" onClick={close}><X /></Button>
      </div>
      {query.isLoading && <Skeleton variant="static" className="h-36" />}
      {query.isError && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          {errorMessage(query.error)}
          <Button size="xs" variant="secondary" onClick={stale ? refresh : () => void query.refetch()}>
            <RefreshCw /> {stale ? 'Refresh files' : 'Retry'}
          </Button>
        </p>
      )}
      {query.data && (query.data.patch
        ? <VirtualPatch patch={query.data.patch} split={split} />
        : <p className="text-xs text-muted-foreground">No changes to display.</p>)}
      {query.data?.truncated && (
        <p className="text-xs text-muted-foreground">
          The server truncated this patch. Open an individual file or run Git in the worktree to see the rest.
        </p>
      )}
    </div>
  );
}

function Changes({ data, taskId, refresh }: { data: DiffView; taskId: string; refresh: () => void }) {
  // undefined = collapsed, null = explicitly requested all files.
  const [selected, select] = useState<string | null | undefined>();
  return (
    <>
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        Select a file to inspect changes.
        <Button size="xs" variant="secondary" aria-expanded={selected === null}
          onClick={() => select(selected === null ? undefined : null)}>
          {selected === null ? 'Hide full diff' : 'View full diff'}
        </Button>
      </div>
      <FileList files={data.files} label="changed files">
        {(file) => (
          <button type="button" aria-pressed={selected === file.path}
            onClick={() => select(selected === file.path ? undefined : file.path)}
            className="flex w-full items-center gap-2 px-2.5 py-1 text-left hover:bg-accent aria-pressed:bg-accent">
            <FileDiff className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]" title={fileLabel(file)}>{fileLabel(file)}</span>
            {file.binary ? <span className="text-2xs text-muted-foreground">binary</span> : (
              <span className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular">
                <span className="text-success">+{file.added}</span>
                <span className="text-destructive">−{file.removed}</span>
                <ChangeBar added={file.added} removed={file.removed} />
              </span>
            )}
          </button>
        )}
      </FileList>
      {selected !== undefined && data.baseSha && data.head && (
        <Patch key={JSON.stringify(selected)} taskId={taskId} baseSha={data.baseSha} head={data.head}
          path={selected} close={() => select(undefined)} refresh={refresh} />
      )}
    </>
  );
}

export const DiffViewer = memo(function DiffViewer({ taskId, branch, enabled }: {
  taskId: string;
  branch: string | null;
  enabled: boolean;
}) {
  const diff = useTaskDiff(taskId, enabled);
  if (!enabled) {
    return <p className="text-[13px] text-muted-foreground">No branch yet — the diff appears once the task has started.</p>;
  }
  if (diff.isLoading) return <Skeleton variant="static" className="h-40" />;
  const refresh = () => void diff.refetch();
  if (diff.isError) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-border p-3 text-[13px] text-muted-foreground">
        <TriangleExclamationPoint className="size-4 text-warning" />
        <span className="min-w-0 flex-1">Could not load the diff: {errorMessage(diff.error)}</span>
        <Button size="xs" variant="ghost" onClick={refresh}><RefreshCw />Retry</Button>
      </div>
    );
  }
  const d = diff.data;
  if (!d) return null;
  const added = d.files.reduce((s, f) => s + f.added, 0);
  const removed = d.files.reduce((s, f) => s + f.removed, 0);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
        <span className="flex items-center gap-1 font-mono text-muted-foreground">
          <GitBranch className="size-3.5" />
          {d.base}
          <span className="text-muted-foreground/60">…</span>
          {d.branch ?? branch ?? 'HEAD'}
          {d.head && <span className="text-muted-foreground/60">@{d.head.slice(0, 8)}</span>}
        </span>
        <span className="font-mono tabular">
          <span className="text-success">+{added}</span> <span className="text-destructive">−{removed}</span>
          <span className="text-muted-foreground"> · {d.files.length} files</span>
        </span>
        {d.behindBy > 0 && (
          <span className="rounded border border-warning/35 bg-warning/10 px-1.5 py-px text-warning">
            behind {d.base} by {d.behindBy} {d.behindBy === 1 ? 'commit' : 'commits'}
          </span>
        )}
        <Button className="ml-auto" size="icon-xs" variant="ghost" aria-label="Refresh changes" title="Refresh changes"
          onClick={refresh} disabled={diff.isFetching}>
          <RefreshCw className={cn(diff.isFetching && 'animate-spin')} />
        </Button>
      </div>
      {d.uncommitted.length > 0 && (
        <div className="flex flex-col gap-1.5 rounded-md border border-warning/35 bg-warning/10 p-2.5 text-xs">
          <p className="flex items-center gap-1.5 font-medium text-warning">
            <TriangleExclamationPoint className="size-3.5" />
            {d.uncommitted.length} uncommitted {d.uncommitted.length === 1 ? 'change' : 'changes'} in the worktree
          </p>
          <p className="text-muted-foreground">They are not part of the diff below and would block a local merge.</p>
          <FileList files={d.uncommitted} label="uncommitted files">
            {(path) => <p title={path} className="truncate px-2 font-mono text-[11px] text-muted-foreground">{path}</p>}
          </FileList>
        </div>
      )}
      {d.files.length === 0 ? (
        <p className="rounded-md border border-dashed border-border p-4 text-center text-[13px] text-muted-foreground">
          No committed changes on the branch yet.
        </p>
      ) : (
        <Changes key={`${taskId}:${d.baseSha}:${d.head}`} data={d} taskId={taskId} refresh={refresh} />
      )}
    </div>
  );
});

function ChangeBar({ added, removed }: { added: number; removed: number }) {
  const total = added + removed;
  const blocks = 5;
  const green = total === 0 ? 0 : Math.round((added / total) * blocks);
  return (
    <span className="flex gap-px" aria-hidden>
      {Array.from({ length: blocks }, (_, i) => (
        <span
          key={i}
          className={cn('size-1.5 rounded-[1px]', total === 0 ? 'bg-border' : i < green ? 'bg-success' : 'bg-destructive')}
        />
      ))}
    </span>
  );
}
