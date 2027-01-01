import {
  FindingAnalysisResult, OPEN_RUN_STATUSES, findingsAgent, type FindingDraftView, type FindingsAssistantSettings,
} from '@t3-orchestra/shared';
import { desc, eq, sql } from 'drizzle-orm';
import { reviewFindings, runs, type RunRow } from '../db/schema.ts';
import { errorMessage, newId } from '../util.ts';
import { AppError, getBoardOrThrow, getTaskOrThrow, type EngineContext } from './context.ts';
import { candidateData, localDraft } from './findingCandidates.ts';
import { requireFinding } from './findings.ts';
import { parseFindingAnalysis } from './results.ts';
import { finishRun, insertRun, launchRun, requireHealthy } from './runs.ts';

function analysisView(run: RunRow): FindingDraftView['analysis'] {
  const parsed = FindingAnalysisResult.safeParse(run.resultJson);
  const status = run.status === 'waiting' ? 'waiting' : OPEN_RUN_STATUSES.includes(run.status) ? 'running'
    : run.status === 'completed' && parsed.success ? 'done' : 'failed';
  return {
    runId: run.id, status, threadLink: run.threadLink,
    result: parsed.success ? parsed.data : null, error: run.error,
  };
}

function sameRequest(run: RunRow, prompt: string | null, settings: FindingsAssistantSettings) {
  return run.promptText === prompt && JSON.stringify(run.agentRun?.requested) === JSON.stringify(findingsAgent(settings));
}

function inputs(ctx: EngineContext, taskId: string, findingId: string) {
  const task = getTaskOrThrow(ctx, taskId);
  const board = getBoardOrThrow(ctx, task.boardId);
  const f = requireFinding(ctx.db, task.id, findingId);
  const draft = localDraft(task, f);
  const candidates = candidateData(ctx.db, task, f);
  const settings = board.findingsAssistant;
  const shortlist = candidates.filter((c) => c.stage === 'done' ? settings?.detectRegressions : settings?.detectDuplicates);
  const prompt = settings?.enabled ? ctx.prompts.render('finding-draft', {
    ...settings,
    source: JSON.stringify({
      task: { number: task.number, title: task.title, description: task.description.slice(0, 2400),
        stage: task.stage, lastSummary: task.lastSummary?.slice(0, 1200), base: board.baseBranch },
      finding: { id: f.id, round: f.round, severity: f.severity }, draft,
    }),
    candidates: JSON.stringify(shortlist),
  }) : null;
  return { task, board, draft, settings, candidates, shortlist, prompt };
}

/** GET is local. POST can start one independent T3 run. Changes to the prompt, candidates
 * or selection invalidate the cache. Reading the eventual result never creates a task. */
export function findingDraft(ctx: EngineContext, taskId: string, findingId: string, analyze = false): FindingDraftView {
  const { board, task, settings, draft, candidates, prompt } = inputs(ctx, taskId, findingId);
  const result: FindingDraftView = {
    draft, candidates: candidates.map(({ id, number, title, stage, reason, exact }) => ({ id, number, title, stage, reason, exact })),
    analysis: null,
  };
  if (!settings?.enabled || !prompt || task.stage === 'discarded' || board.archivedAt) {
    if (analyze) throw new AppError('ILLEGAL_TRANSITION', 'Analysis is disabled for this task.', 409);
    return result;
  }
  const previous = ctx.db.select().from(runs).where(eq(runs.findingId, findingId))
    .orderBy(desc(runs.startedAt), desc(sql`rowid`)).get();
  if (previous) {
    const same = sameRequest(previous, prompt, settings);
    if (OPEN_RUN_STATUSES.includes(previous.status) || (same && (!analyze || previous.status === 'completed'))) {
      return { ...result, analysis: analysisView(previous) };
    }
  }
  if (!analyze) return result;
  requireHealthy(ctx);
  const marker = '[tb ' + board.short + ' finding-' + newId().slice(0, 12) + ']';
  const run = ctx.db.transaction((tx) => insertRun(tx, {
    boardId: board.id, findingId, threadRole: 'findings', kind: 'findings', marker, promptText: prompt,
    launch: { project: board.projectPath, title: 'Finding on #' + task.number + ' ' + marker,
      provider: settings.provider, model: settings.model },
  }));
  void launchRun(ctx, run.id).catch((e) => {
    if (ctx.db.$client.open) finishRun(ctx.db, run.id, { status: 'failed', error: errorMessage(e) });
  });
  return { ...result, analysis: analysisView(run) };
}

export function finalizeFindingAnalysis(ctx: EngineContext, run: RunRow, texts: string[], error?: string) {
  const response = parseFindingAnalysis(texts);
  const fail = (message: string) => finishRun(ctx.db, run.id, { status: 'failed', error: message, resultRaw: response.raw });
  try {
    if (error) return fail(error);
    if (!response.ok) return fail(response.errors.join('; '));
    // Never trust model-supplied task IDs, including IDs from other boards or stale requests.
    const finding = ctx.db.select({ id: reviewFindings.taskId }).from(reviewFindings).where(eq(reviewFindings.id, run.findingId!)).get();
    if (!finding) return fail('The finding no longer exists.');
    const { settings, shortlist, prompt } = inputs(ctx, finding.id, run.findingId!);
    if (!settings?.enabled || !sameRequest(run, prompt, settings)) return fail('The draft inputs changed. Analyze the new version to refresh suggestions.');
    const result = response.value;
    const match = shortlist.find((c) => c.id === result.candidateTaskId);
    if (result.candidateTaskId && !match) return fail('The assistant returned an unknown candidate.');
    if (result.classification === 'duplicate' && (!match || match.stage === 'done' || !settings.detectDuplicates)) {
      return fail('No matching open candidate was identified.');
    }
    if (result.classification === 'possible_regression' && (!match || match.stage !== 'done' || !settings.detectRegressions)) {
      return fail('No matching completed candidate was identified.');
    }
    if (!settings.generateDraft) delete result.draft;
    finishRun(ctx.db, run.id, { status: 'completed', resultJson: result, resultRaw: response.raw });
  } catch (e) {
    fail(errorMessage(e));
  } finally {
    if (run.threadId && !run.agentRun?.interleaved && ctx.settings.get().settleDoneThreads) {
      void ctx.t3.settleThreads([run.threadId]).catch(() => {});
    }
  }
}
