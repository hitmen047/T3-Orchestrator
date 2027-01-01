import {
  AUTO_MODEL, DEFAULT_STRICT_SUBAGENTS, STRICT_MODEL, isStrictMode,
  type AgentRunSnapshot, type AgentSelection, type RunHeader, type SubagentTarget,
} from '@t3-orchestra/shared';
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

function TargetChoices({ targets }: { targets?: SubagentTarget[] }) {
  return targets?.map((target, i) => (
    <span key={i} className="block pl-2">
      {target.provider} · {target.model === AUTO_MODEL ? 'Auto per subtask' : target.model + ' · ' +
        (target.variant ? 'variant ' + target.variant : target.effort ?? 'provider default')}
    </span>
  ));
}

const CALL_ROLE = { executor: 'Executor', worker: 'Worker', reviewer: 'AI reviewer', 'review-helper': 'Review helper' };
const STRICT_STATUS = { waiting: 'Waiting for ACP', running: 'Running', completed: 'Completed', failed: 'Failed' };

function StrictRunDetails({ snapshot }: { snapshot: AgentRunSnapshot }) {
  const { strict, subagents } = snapshot;
  if (!subagents) return null;
  const label = snapshot.requested.role === 'review' ? 'Review helpers' : 'Workers';
  const started = strict?.calls.filter((c) => c.status !== 'denied' && (c.role === 'worker' || c.role === 'review-helper')).length;
  const denied = strict?.calls.filter((c) => c.status === 'denied').length;
  return (
    <div className="grid min-w-0 gap-1 border-t border-border pt-1.5">
      <p className={cn('font-medium text-foreground', strict?.status === 'failed' && 'text-warning')}>
        Strict mode{strict && ` · ${STRICT_STATUS[strict.status]}`}
        {started !== undefined && subagents.mode === 'managed' && ` · ${started} ${started === 1 ? 'helper' : 'helpers'} started`}
        {!!denied && ` · ${denied} denied`}
      </p>
      {subagents.mode === 'off' ? <p>{label} · delegation blocked</p> : (
        <details>
          <summary className="cursor-pointer">{label} · allowed choices · up to {subagents.maxSubagents ?? DEFAULT_STRICT_SUBAGENTS} per turn</summary>
          <TargetChoices targets={subagents.targets} />
          {subagents.roles && <p>{subagents.roles}</p>}
        </details>
      )}
      {!!strict?.calls.length && (
        <ol aria-label="Orchestra calls" className="grid gap-1">
          {strict.calls.map((call, i) => (
            <li key={i} className={cn(call.role !== 'executor' && call.role !== 'reviewer' && 'border-l border-border pl-2',
              (call.status === 'denied' || call.status === 'failed') && 'text-warning')}>
              <span className="font-medium">{CALL_ROLE[call.role]} · {call.status}</span>
              {[call.provider, call.model, call.effort].filter((value) => value && value !== '—').map((value) => ` · ${value}`).join('')}
              {call.reason && <span className="block">{call.reason}</span>}
            </li>
          ))}
        </ol>
      )}
      {strict?.error && strict.error !== snapshot.reason && !strict.calls.some((c) => c.reason === strict.error) &&
        <p className="text-warning">{strict.error}</p>}
    </div>
  );
}

/** History uses only the stored run. Model and board changes never affect these labels. */
export function AgentRunDetails({ snapshot }: { snapshot: AgentRunSnapshot }) {
  const { action, requested, sent, confirmed, status, subagents, reason } = snapshot;
  const warning = status === 'blocked' || status === 'uncertain' || snapshot.mismatch || snapshot.interleaved;
  const advisory = subagents?.mode === 'instruction' || subagents?.mode === 'ask-off';
  const strict = isStrictMode(subagents?.mode);
  const describe = (s: AgentSelection) => strict && s.provider && s.model === STRICT_MODEL
    ? `ACP transport · ${s.provider} · ${s.model}` : selection(s);
  const confirmedTransport = strict && confirmed && sent && confirmed.provider === sent.provider && confirmed.model === sent.model;
  return (
    <div className="mt-2 grid gap-1 rounded-md border border-border bg-surface px-2.5 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      <p className={cn('font-medium text-foreground', warning && 'text-warning')}>
        {requested.role === 'review' ? 'AI reviewer' : 'Executor'} · {STATUS[status]}
        {action === 'continue' ? (strict ? ' · continue via ACP' : ' · keep thread selection') : action === 'configure' ? ' · configure before send' : ' · first turn'}
      </p>
      <p>{!strict && action === 'continue' ? 'Saved defaults' : 'Requested'} · {selection(requested)}</p>
      {snapshot.backgroundMode && (
        <p>Background mode · {status === 'sent' ? 'Included in the prompt' : 'Requested'} · desktop isolation unverified</p>
      )}
      {sent && !confirmedTransport && <p>{status === 'sent' || action === 'configure' ? 'Passed to T3' : 'Attempted'} · {describe(sent)}</p>}
      {snapshot.configureTarget && !confirmed && <p>Configuration unconfirmed · {describe(snapshot.configureTarget)}</p>}
      {snapshot.delivery && status === 'sending' && (
        <p>{snapshot.delivery === 'queued' ? 'Queued in T3. Waiting for the turn to start.' : 'Waiting for T3 to identify the turn.'} Do not resend.</p>
      )}
      {action === 'start' && !requested.provider && !requested.model && status === 'sent' && (
        <p>Project default · no model flags</p>
      )}
      {confirmed ? (
        <p className="text-foreground">T3 confirmed · {describe(confirmed)}</p>
      ) : status === 'sent' && <p>T3 did not report the applied settings.</p>}
      {advisory && (
        <p>
          {requested.role === 'review' ? 'Reviewer' : 'Worker'} subagents · {status === 'sent' ? 'Advisory text' : 'Requested text'} ·{' '}
          {subagents.mode === 'ask-off' ? 'work alone' : [
            subagents.maxSubagents && `up to ${subagents.maxSubagents} total`,
            subagents.provider, subagents.model, subagents.effort, subagents.roles,
          ].filter(Boolean).join(' · ') || 'as needed'}.
          {subagents.mode === 'instruction' && <TargetChoices targets={subagents.targets} />}
          {' '}Actual count unknown. Account and model unconfirmed.
        </p>
      )}
      {strict && <StrictRunDetails snapshot={snapshot} />}
      {subagents?.mode === 'default' && <p>Subagents · no instruction · actual count unknown</p>}
      {reason && <p className="text-warning">{reason}</p>}
    </div>
  );
}

export function LastAgentRuns({ runs }: { runs: RunHeader[] }) {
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
