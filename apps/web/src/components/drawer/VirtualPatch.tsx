import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { diffLine, indexDiff, MAX_LINE_CHARS, ROW_HEIGHT, VISIBLE_ROWS, switchLayoutTop, visibleRows, type DiffIndex } from './diffIndex';

type Pane = 'unified' | 'left' | 'right';

function Rows({ patch, index, split }: { patch: string; index: DiffIndex; split: boolean }) {
  const [top, setTop] = useState(0);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const count = split ? index.left.length : index.before.length;
  const { start, end } = visibleRows(top, count);
  const previousSplit = useRef(split);
  useLayoutEffect(() => {
    if (previousSplit.current === split || !left.current) return;
    previousSplit.current = split;
    left.current.scrollTop = switchLayoutTop(index, top, split);
    // Let the browser clamp the offset on the last page.
    if (right.current) right.current.scrollTop = left.current.scrollTop;
    setTop(left.current.scrollTop);
  }, [index, split, top]);

  function pane(side: Pane) {
    const lines = side === 'unified' ? null : index[side];
    const rows = [];
    for (let i = start; i < end; i++) {
      const line = lines?.[i] ?? i;
      const before = index.before[line];
      const after = index.after[line];
      const text = diffLine(patch, index, line);
      const kind = line < 0 ? 'empty' : before && after ? 'context' : before ? 'removed' : after ? 'added'
        : text.startsWith('diff --git ') ? 'file' : 'info';
      rows.push(
        <div className="diff-line" data-kind={kind} key={i} style={{ height: ROW_HEIGHT, lineHeight: `${ROW_HEIGHT}px` }}>
          {side !== 'right' && <span className="diff-number">{before || ''}</span>}
          {side !== 'left' && <span className="diff-number">{after || ''}</span>}
          <span className="px-2">{text}</span>
        </div>,
      );
    }
    return (
      <div
        ref={side === 'right' ? right : left}
        role="region"
        tabIndex={0}
        aria-label={side === 'unified' ? 'Unified diff' : side === 'left' ? 'Before changes' : 'After changes'}
        className="diff-pane scrollbar-thin"
        style={{ height: Math.min(count, VISIBLE_ROWS) * ROW_HEIGHT + 12, overflowX: split ? 'scroll' : 'auto' }}
        onScroll={(event) => {
          const offset = event.currentTarget.scrollTop;
          const other = side === 'right' ? left.current : right.current;
          if (other && other.scrollTop !== offset) other.scrollTop = offset;
          setTop(offset);
        }}
      >
        <div style={{ height: count * ROW_HEIGHT, paddingTop: start * ROW_HEIGHT, minWidth: '100%', width: 'max-content' }}>
          {rows}
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 divide-x overflow-hidden rounded-md border border-border bg-card font-mono text-xs">
      {pane(split ? 'left' : 'unified')}
      {split && pane('right')}
    </div>
  );
}

function download(patch: string) {
  const url = URL.createObjectURL(new Blob([patch], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.download = 'changes.diff';
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function VirtualPatch({ patch, split }: { patch: string; split: boolean }) {
  const [index, setIndex] = useState<DiffIndex | 'failed' | null>(null);
  useEffect(() => {
    setIndex(null);
    let worker: Worker | undefined;
    const fallback = () => {
      worker?.terminate();
      // Even if workers are blocked, never parse a large patch on the UI thread.
      setIndex(patch.length <= 32_768 ? indexDiff(patch) : 'failed');
    };
    try {
      worker = new Worker(new URL('./diff.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }: MessageEvent<DiffIndex>) => {
        worker?.terminate();
        setIndex(data);
      };
      worker.onerror = fallback;
      worker.onmessageerror = fallback;
      worker.postMessage(patch);
    } catch {
      fallback();
    }
    return () => worker?.terminate();
  }, [patch]);

  if (!index) return <p className="flex items-center gap-2 text-xs text-muted-foreground"><Spinner />Preparing changes…</p>;
  return (
    <>
      {index !== 'failed' && <Rows patch={patch} index={index} split={split} />}
      {(index === 'failed' || index.clipped) && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {index === 'failed' ? 'The diff worker could not start.' : `Lines longer than ${MAX_LINE_CHARS} characters are clipped.`}
          <Button size="xs" variant="secondary" onClick={() => download(patch)}>Download patch</Button>
        </div>
      )}
    </>
  );
}
