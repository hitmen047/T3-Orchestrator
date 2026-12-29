import type { AgentRunSnapshot, AgentSelection, RunView } from '@t3-orchestra/shared';
import { RUN_KIND_LABELS } from '@/lib/stage';
import { relativeTime } from '@/lib/time';
import { cn } from '@/lib/utils';

const STATUS: Record<AgentRunSnapshot['status'], string> = {
  requested: 'Requested',
  prepared: 'Prepared',
  sending: 'Sending',
  sent: 'Sent',
  blocked: 'Blocked before send',
  uncertain: 'Delivery unconfirmed',
};

function selection(s: AgentSelection) {
  const effort = s.effort === undefined ? 'effort unreported' : s.effort
    ? s.effortKey ? `${s.effortKey}=${s.effort}` : `reasoning ${s.effort}`
    : 'provider effort default';
  return [s.provider ?? 'project provider', s.model ?? 'default model', effort].join(' · ');
}

/** History uses only the stored run. Model and board changes never affect these labels. */
export function AgentRunDetails({ snapshot }: { snapshot: AgentRunSnapshot }) {
  const { action, requested, sent, confirmed, status, subagents, reason } = snapshot;
  const warning = status === 'blocked' || status === 'uncertain' || snapshot.mismatch || snapshot.interleaved;
  const advisory = subagents?.mode === 'instruction' || subagents?.mode === 'ask-off';
  return (
    <div className="mt-2 grid gap-1 rounded-md border border-border bg-surface px-2.5 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      <p className={cn('font-medium text-foreground', warning && 'text-warning')}>
        {requested.role === 'review' ? 'AI reviewer' : 'Executor'} · {STATUS[status]}
        {action === 'continue' ? ' · keep thread selection' : action === 'configure' ? ' · configure before send' : ' · first turn'}
      </p>
      <p>{action === 'continue' ? 'Saved defaults' : 'Requested'} · {selection(requested)}</p>
      {snapshot.backgroundMode && (
        <p>Background mode · {status === 'sent' ? 'Included in the prompt' : 'Requested'} · desktop isolation unverified</p>
      )}
      {sent && <p>{status === 'sent' || action === 'configure' ? 'Passed to T3' : 'Attempted'} · {selection(sent)}</p>}
      {snapshot.configureTarget && !confirmed && <p>Configuration unconfirmed · {selection(snapshot.configureTarget)}</p>}
      {snapshot.delivery && status === 'sending' && (
        <p>{snapshot.delivery === 'queued' ? 'Queued in T3. Waiting for the turn to start.' : 'Waiting for T3 to identify the turn.'} Do not resend.</p>
      )}
      {action === 'start' && !requested.provider && !requested.model && status === 'sent' && (
        <p>Project default · no model flags</p>
      )}
      {confirmed ? (
        <p className="text-foreground">T3 confirmed · {selection(confirmed)}</p>
      ) : status === 'sent' && <p>T3 did not report the applied settings.</p>}
      {advisory && (
        <p>
          Subagents · {status === 'sent' ? 'Advisory text' : 'Requested text'} ·{' '}
          {subagents.mode === 'ask-off' ? 'work alone' : [
            subagents.maxSubagents && `up to ${subagents.maxSubagents} total`,
            subagents.provider, subagents.model, subagents.effort, subagents.roles,
          ].filter(Boolean).join(' · ') || 'as needed'}.
          {' '}Actual count unknown. Account and model unconfirmed.
        </p>
      )}
      {subagents?.mode === 'default' && <p>Subagents · no instruction · actual count unknown</p>}
      {reason && <p className="text-warning">{reason}</p>}
    </div>
  );
}

export function LastAgentRuns({ runs }: { runs: RunView[] }) {
  const latest = runs.at(-1);
  const previous = (['task', 'review'] as const).map((role) =>
    runs.findLast((r) => r.threadRole === role && r.agentRun?.status === 'sent'),
  );
  if (!latest) return null;
  return (
    <div className="mt-4 border-t border-border pt-3">
      <h4 className="text-xs font-semibold">Last actual runs</h4>
      {latest.agentRun && latest.agentRun.status !== 'sent' && (
        <p className="mt-1 text-xs text-warning [overflow-wrap:anywhere]">
          Latest attempt · {STATUS[latest.agentRun.status]} · {latest.agentRun.reason || latest.error || 'See Activity for details.'}
        </p>
      )}
      {previous.map((run) => run?.agentRun && (
        <div key={run.id} className="mt-2">
          <p className="text-xs text-muted-foreground">
            {RUN_KIND_LABELS[run.kind]} · {relativeTime(run.startedAt)}
          </p>
          <AgentRunDetails snapshot={run.agentRun} />
        </div>
      ))}
      {!previous.some(Boolean) && <p className="mt-1 text-xs text-muted-foreground">No delivered run with recorded settings yet.</p>}
    </div>
  );
}
