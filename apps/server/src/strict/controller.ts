import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { STRICT_MODEL, type AgentRunSnapshot, type T3ModelCatalogView } from '@t3-orchestra/shared';
import { boards, runs, tasks, type RunRow } from '../db/schema.ts';
import { emitTask, type EngineContext } from '../engine/context.ts';
import { markInstructionSent } from '../engine/instructions.ts';
import type { ThreadDetail } from '../t3/T3Client.ts';
import type { VerifiedBindings } from './accounts.ts';
import { checkSubscriptions, dispatchStrict, strictPlan, type StrictPlan } from './dispatch.ts';
import { listenForTurn, messageDigest, type Ticket } from './transport.ts';
import { openWorkspace, sameDirectory, StrictError } from './workspace.ts';

type Audit = NonNullable<AgentRunSnapshot['strict']>;

export function failedStrictAudit(audit: Audit, error: string): Audit {
  return {
    ...audit, status: 'failed', error,
    calls: audit.calls.map((c) => c.status === 'running' ? { ...c, status: 'failed', reason: error } : c),
  };
}

export async function prepareStrict(ctx: EngineContext, run: RunRow, catalog: T3ModelCatalogView, bindings?: VerifiedBindings) {
  if (!run.agentRun) throw new StrictError('Missing the strict agent selection.');
  if (ctx.config.fakeT3) throw new StrictError('Fake T3 never runs subscription CLIs.');
  if (run.kind === 'pr' || run.kind === 'rebase' || run.kind === 'options') {
    throw new StrictError('Strict mode cannot run external commands, publish PRs or write outside the task worktree.');
  }
  if (!bindings) throw new StrictError('Could not verify the local Orchestra ACP accounts.');
  const plan = strictPlan(run.agentRun, bindings, catalog);
  plan.validate = run.kind === 'validate';
  await checkSubscriptions(plan);
  return plan;
}

export function matchesRunMessage(run: RunRow, text: string) {
  const digest = run.agentRun?.strict?.messageDigest;
  const matches = (s: string) => digest ? messageDigest(s) === digest : s.trim() === run.promptText.trim();
  const title = run.launch?.title;
  return matches(text) || !!title && text.trim().startsWith(title + '\n\n') && matches(text.trim().slice(title.length + 2));
}

// The prompt can arrive before the CLI acknowledges thread start. Only a linked, active
// Orchestra run and the exact T3 turn may authorize any model request.
async function waitForLink(ctx: EngineContext, id: string, signal: AbortSignal) {
  const until = Date.now() + 60_000;
  for (;;) {
    signal.throwIfAborted();
    const row = ctx.db.select().from(runs).where(eq(runs.id, id)).get();
    if (row?.status === 'active' && row.agentRun?.strict && row.threadId && row.t3RunId && row.taskId) return row;
    if (row?.status !== 'starting' || Date.now() > until) throw new StrictError('T3 did not confirm this strict turn.');
    await delay(60, undefined, { signal });
  }
}

async function execute(ctx: EngineContext, id: string, plan: StrictPlan, cwd: string, signal: AbortSignal) {
  const row = await waitForLink(ctx, id, signal);
  const snapshot = row.agentRun!;
  const audit = snapshot.strict!;
  const save = (patch: Partial<Audit>) => {
    if (!ctx.db.$client.open) return;
    const current = ctx.db.select({ agentRun: runs.agentRun }).from(runs).where(eq(runs.id, id)).get()?.agentRun;
    if (!current?.strict || current.strict.status === 'failed') return;
    const strict = { ...current.strict, ...patch };
    ctx.db.update(runs).set({ agentRun: { ...current, strict } }).where(eq(runs.id, id)).run();
    emitTask(ctx, row.taskId!, 'detail');
  };
  const assertActive = () => {
    signal.throwIfAborted();
    const current = ctx.db.select({ status: runs.status, turn: runs.t3RunId, stage: tasks.stage, updates: runs.instructionUpdates })
      .from(runs).innerJoin(tasks, eq(tasks.id, runs.taskId)).where(eq(runs.id, id)).get();
    if (current?.status !== 'active' || current.turn !== row.t3RunId ||
        current.stage !== (plan.review ? 'ai_review' : 'implementing')) {
      throw new StrictError('The card or active turn changed during strict execution.');
    }
    // Task changes during review are for the executor's next turn, never for this reviewer.
    const update = current.updates?.at(-1);
    return update?.target === row.threadRole ? update : undefined;
  };
  try {
    if (audit.status !== 'waiting' || snapshot.interleaved || snapshot.mismatch || audit.provider !== plan.provider ||
        row.threadRole !== (plan.review ? 'review' : 'task')) throw new StrictError('The strict turn does not match the card.');
    const { thread, messages } = await ctx.t3.show(row.threadId!, { messages: 10 });
    const user = messages.filter((m) => m.role === 'user' && m.runId === row.t3RunId);
    if (thread.threadId !== row.threadId || thread.activeRunId !== row.t3RunId || thread.archived ||
        thread.providerInstanceId !== plan.provider || thread.model !== STRICT_MODEL ||
        user.length !== 1 || !matchesRunMessage(row, user[0]!.text)) {
      throw new StrictError('T3 did not confirm the expected ACP provider, model and turn reference.');
    }
    assertActive();
    const board = ctx.db.select().from(boards).where(eq(boards.id, row.boardId)).get()!;
    const task = ctx.db.select().from(tasks).where(eq(tasks.id, row.taskId!)).get()!;
    const root = plan.review ? task.worktreePath : thread.worktreePath;
    if (!root || !task.branch || !sameDirectory(cwd, plan.review ? board.projectPath : root) ||
        (!plan.review && (task.threadId !== row.threadId || task.branch !== thread.branch)) ||
        (plan.review && (task.threadId !== snapshot.reviewTarget?.threadId || task.lastT3RunId !== snapshot.reviewTarget.runId))) {
      throw new StrictError('The ACP working directory or the task checkout could not be verified.');
    }
    save({ status: 'running' });
    const workspace = await openWorkspace({
      project: board.projectPath, root, branch: task.branch, base: board.baseBranch, readOnly: plan.review || !!plan.validate, signal,
      title: `#${task.number}: ${task.title}`,
    });
    const context = row.launch ? '' : [
      ...(snapshot.taskBriefLength ? [] : [`Continuing task #${task.number}: ${task.title}`, task.description, ...task.acceptanceCriteria]),
      task.lastSummary && 'Previous result: ' + task.lastSummary, 'Current request:',
    ].filter(Boolean).join('\n') + '\n';
    const text = await dispatchStrict({
      plan, prompt: context + row.promptText, workspace, signal, assertActive,
      markInstructionSent: (updateId) => markInstructionSent(ctx, id, updateId),
      record: (calls) => save({ calls }),
    });
    assertActive();
    save({ status: 'completed', resultDigest: messageDigest(text) });
    return text;
  } catch (err) {
    const error = signal.aborted ? 'Strict turn cancelled.' : err instanceof StrictError ? err.message
      : 'Orchestra could not verify or run the strict turn. Check the task worktree and subscriptions.';
    save({ status: 'failed', error });
    throw new StrictError(error);
  }
}

export class StrictDispatcher {
  private readonly tickets = new Map<string, Ticket>();

  async register(ctx: EngineContext, run: RunRow, plan: StrictPlan): Promise<Audit> {
    if (this.tickets.has(run.id)) throw new StrictError('This turn already has an ACP request.');
    const ticket = await listenForTurn((cwd, signal) => execute(ctx, run.id, plan, cwd, signal));
    this.tickets.set(run.id, ticket);
    void ticket.done.then(() => this.tickets.delete(run.id));
    return { provider: plan.provider, status: 'waiting', calls: [], messageDigest: messageDigest(ticket.message) };
  }

  message(run: RunRow) {
    if (!run.agentRun?.strict) return run.promptText;
    const ticket = this.tickets.get(run.id);
    if (!ticket) throw new StrictError('The strict turn reference has expired.');
    return ticket.message;
  }

  cancel(id: string) { this.tickets.get(id)?.cancel(); }
  stop() { for (const ticket of this.tickets.values()) ticket.cancel(); }
}

/** A plain assistant response, manually edited turn or lost ACP session can never approve a card. */
export function strictResultIssue(ctx: EngineContext, row: RunRow, thread: ThreadDetail, texts: string[]) {
  if (!row.agentRun?.strict) return;
  ctx.strict.cancel(row.id);
  // The reconciler can have read the run before the adapter recorded its last response.
  const audit = ctx.db.select({ agentRun: runs.agentRun }).from(runs).where(eq(runs.id, row.id)).get()?.agentRun?.strict;
  if (audit) row.agentRun.strict = audit;
  if (!audit || audit.status !== 'completed' || !audit.resultDigest || texts.length !== 1 ||
      thread.providerInstanceId !== audit.provider || thread.model !== STRICT_MODEL ||
      messageDigest(texts[0]!) !== audit.resultDigest) {
    const error = audit?.error ?? 'No matching result from the strict dispatcher. Check the ACP connection and task Activity.';
    row.agentRun.strict = failedStrictAudit(row.agentRun.strict, error);
    return error;
  }
}
