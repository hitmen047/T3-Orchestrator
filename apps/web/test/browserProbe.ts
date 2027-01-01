// Injected only in the isolated Chromium test. React's production build
// reports commits to this hook. Identify components by props, not minified names.
type Fiber = {
  child: Fiber | null;
  sibling: Fiber | null;
  memoizedProps: Record<string, unknown> | null;
  flags: number;
};

interface Probe {
  renders: Record<string, number>;
  longTasks: number[];
  elapsed?: Promise<number>;
  filesReady?: number;
  maxOpeningFrameGap?: number;
  frame?: number;
  stream: {
    send: (name: string, data: unknown, id: string) => void;
    reconnect: (cursor: string) => void;
  };
}

declare global {
  interface Window { probe: Probe }
}

export function installProbe({ health, initial }: { health: unknown; initial: string }) {
  const probe = window.probe = { renders: {}, longTasks: [] } as unknown as Probe;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) probe.longTasks.push(Math.round(entry.duration));
  }).observe({ type: 'longtask' });

  let previous = new WeakSet<Fiber>();
  function record(label: string) {
    probe.renders[label] = (probe.renders[label] ?? 0) + 1;
  }
  Object.assign(window, {
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      supportsFiber: true,
      inject: () => 1,
      onCommitFiberUnmount() {},
      onCommitFiberRoot(_id: number, root: { current: Fiber }) {
        const committed = new WeakSet<Fiber>();
        function visit(node: Fiber | null) {
          for (let f = node; f; f = f.sibling) {
            committed.add(f);
            const p = f.memoizedProps;
            // PerformedWork can survive on shared children of a skipped subtree.
            if (p && typeof p === 'object' && !previous.has(f) && (f.flags & 1)) {
              if (p.task && 'selected' in p && 'onCheck' in p) {
                const label = 'placeholder' in p ? 'card-' : 'sortable-';
                record(label + (p.task as { number: number }).number);
              }
              if ('num' in p && 'onTabChange' in p) record('edits' in p ? 'body' : 'drawer');
              if ('detail' in p && 'run' in p && 'board' in p) record('review');
              if ('finding' in p && 'focused' in p) record('finding');
            }
            visit(f.child);
          }
        }
        visit(root.current);
        previous = committed;
      },
    },
  });
  // Native EventSource isn't required: API responses are served by app.request,
  // real bus events are forwarded by the test and disconnects are deterministic.
  class Stream extends EventTarget {
    static CLOSED = 2;
    readyState = 1;
    onopen?: () => void;
    onerror?: () => void;
    constructor() {
      super();
      probe.stream = this;
      setTimeout(() => { if (this.readyState === 1) this.open(initial); }, 0);
    }
    close() { this.readyState = 2; }
    send(name: string, data: unknown, id: string) {
      this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data), lastEventId: id }));
    }
    open(cursor: string) {
      this.readyState = 1;
      this.onopen?.();
      this.send('health', health, cursor);
    }
    reconnect(cursor: string) {
      this.readyState = 0;
      this.onerror?.();
      this.open(cursor);
    }
  }
  Object.assign(window, { EventSource: Stream });
}

// From pointerdown until both the selected tab and usable content reach a
// frame. A tab title, skeleton or "Loading activity…" cannot end a measurement.
export function timeNextInteraction(tab: string) {
  const probe = window.probe;
  // A sliding sheet can already have layout while the action is still
  // outside the viewport or obscured by an overlay.
  function reachable(el: Element) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 &&
      el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }
  probe.elapsed = new Promise((resolve) => {
    document.addEventListener('pointerdown', () => {
      const start = performance.now();
      if (tab === 'Review' && probe.filesReady === undefined) {
        // Continue through the asynchronous Git listing so a stall right
        // after the first interactive frame is visible in the report too.
        let previous = start;
        function checkFiles() {
          const now = performance.now();
          probe.maxOpeningFrameGap = Math.max(probe.maxOpeningFrameGap ?? 0, Math.round(now - previous));
          previous = now;
          const file = document.querySelector('ul[aria-label="changed files"] button');
          if (file?.getBoundingClientRect().height) probe.filesReady = Math.round(performance.now() - start);
          else if (performance.now() - start < 6000) requestAnimationFrame(checkFiles);
        }
        requestAnimationFrame(checkFiles);
      }
      probe.frame = undefined;
      function check() {
        const dialog = document.querySelector('[role="dialog"]');
        const target = [...(dialog?.querySelectorAll<HTMLButtonElement>('[role="tab"][aria-selected="true"]') ?? [])]
          .find((el) => el.textContent?.startsWith(tab));
        if (target && !target.disabled && target.getBoundingClientRect().width) {
          probe.frame ??= Math.round(performance.now() - start);
          const panel = dialog!.querySelector('[role="tabpanel"][data-state="active"]');
          const ready = tab === 'Activity' ? panel?.querySelector('ol[aria-label="Task activity"] > li')
            : tab === 'Overview' ? panel?.querySelector('section .md')
            : panel?.querySelector('li[id^="finding-"] button:enabled');
          if (ready && reachable(target) && reachable(ready)) return resolve(performance.now() - start);
        }
        if (performance.now() - start > 5000) return resolve(5000);
        requestAnimationFrame(check);
      }
      requestAnimationFrame(check);
    }, { capture: true, once: true });
  });
}
