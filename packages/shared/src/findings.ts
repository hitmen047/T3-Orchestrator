import { z } from 'zod';
import { CatalogId, type ResolvedAgent } from './agentSettings.ts';
import { CATEGORIES, COMPLEXITIES, PRIORITIES } from './enums.ts';
import type { FindingView, TaskDepView } from './views.ts';

const id = z.string().trim().min(1).max(128);
export const ContextLinks = z.array(z.strictObject({
  taskId: id,
  note: z.string().trim().max(1000),
})).max(20).refine((xs) => new Set(xs.map((x) => x.taskId)).size === xs.length, 'Choose each context task once.');
export type ContextLink = z.infer<typeof ContextLinks>[number];

export type TaskLinkKind = 'context' | 'deferred_finding' | 'regression';
export interface OriginSnapshot {
  title: string;
  description: string;
  acceptanceCriteria: string[];
  branch: string | null;
  attempt: number;
  finding?: FindingView;
}
export interface TaskLinkView {
  id: string;
  kind: TaskLinkKind;
  source: TaskDepView;
  target: TaskDepView;
  note: string;
  snapshot: OriginSnapshot;
  createdAt: string;
  retiredAt: string | null;
}

/** Every finding must be accounted for before the executor can edit. */
export const RelevanceResult = z.object({
  summary: z.string().trim().min(1).max(4000),
  checks: z.array(z.object({
    findingId: id,
    status: z.enum(['confirmed', 'already_fixed', 'not_reproducible', 'source_not_merged', 'inconclusive']),
    evidence: z.string().trim().min(1).max(4000),
  })).min(1),
});
export type RelevanceResult = z.infer<typeof RelevanceResult>;
export const ResolutionReview = z.object({ confirmed: z.boolean(), evidence: z.string().trim().min(1).max(4000) });
export interface FindingCheck extends RelevanceResult {
  runId: string;
  outcome: 'implement' | 'already_resolved' | 'relevance_unclear';
  review?: z.infer<typeof ResolutionReview>;
}

export const FindingsAssistantSettings = z.strictObject({
  enabled: z.boolean(),
  provider: CatalogId.nullable(),
  model: CatalogId.nullable(),
  effort: CatalogId.nullable(),
  generateDraft: z.boolean(),
  detectDuplicates: z.boolean(),
  detectRegressions: z.boolean(),
}).refine((s) => !s.enabled || (s.generateDraft || s.detectDuplicates || s.detectRegressions), 'Enable at least one assistant feature.');
export type FindingsAssistantSettings = z.infer<typeof FindingsAssistantSettings>;
export const DEFAULT_FINDINGS_ASSISTANT: FindingsAssistantSettings = {
  enabled: false, provider: null, model: null, effort: null,
  generateDraft: true, detectDuplicates: true, detectRegressions: true,
};

export function findingsAgent({ provider, model, effort }: FindingsAssistantSettings): ResolvedAgent {
  return {
    role: 'findings', provider, model, effort, legacy: false,
    sources: { provider: provider ? 'board' : 'default', model: model ? 'board' : 'default', effort: effort ? 'board' : 'default' },
    explicit: ['provider', 'model', 'effort'],
  };
}

export const FindingDraft = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(32_000),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(2000)).max(40),
  category: z.enum(CATEGORIES),
  priority: z.enum(PRIORITIES),
  complexity: z.enum(COMPLEXITIES),
  touches: z.array(z.string().trim().min(1).max(1000)).max(50),
});
export type FindingDraft = z.infer<typeof FindingDraft>;

export const FindingDecision = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('create'),
    draft: FindingDraft,
    dependsOnSource: z.boolean().optional(),
    regressionOf: id.optional(),
    contextLinks: ContextLinks.optional(),
    /** Explicit confirmation when a matching task exists. */
    createSeparately: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal('link'), taskId: id }),
]);
export type FindingDecision = z.infer<typeof FindingDecision>;

export const FindingAnalysisResult = z.object({
  draft: FindingDraft.nullish(),
  classification: z.enum(['duplicate', 'possible_regression', 'related', 'already_resolved', 'new_issue', 'uncertain']),
  candidateTaskId: id.nullish(),
  rationale: z.string().trim().min(1).max(3000),
});
export type FindingAnalysisResult = z.infer<typeof FindingAnalysisResult>;

export interface FindingCandidate extends TaskDepView {
  reason: string;
  exact: boolean;
}
export interface FindingDraftView {
  draft: FindingDraft;
  candidates: FindingCandidate[];
  analysis: {
    runId: string;
    status: 'running' | 'waiting' | 'done' | 'failed';
    threadLink: string | null;
    result: FindingAnalysisResult | null;
    error: string | null;
  } | null;
}
