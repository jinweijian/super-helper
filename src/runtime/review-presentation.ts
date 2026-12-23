import type { SuperHelperConfig } from '../config.js';
import type { AnswerGoal, DiagnosticClaim, DiagnosticResult, DiagnosticRun, Evidence } from '../domain.js';
import type { AgentModelClient } from '../providers/model/adapter.js';
import type { StoredCase } from '../sessions/case-repository.js';
import type { ReviewPresentationResult } from './contracts.js';
import { CaseRuntimeEventRecorder } from './event-recorder.js';
import {
  caseStatusFromDiagnosticResult,
  decisionFromDiagnosticResult,
  type ReviewGlobalBlocker,
} from './review-gate.js';
import {
  freezeReviewedDiagnosticResult,
  validateDiagnosticStructure,
} from './result-validator.js';
import {
  AnswerCoverageService,
  materializeCurrentCoverageReviewInput,
  unknownCoverageReview,
} from './answer-coverage.js';
import {
  buildSafeFrozenAnswerProjection,
  collectVisiblePromptCandidates,
  renderSafeFrozenAnswer,
  type SafeFrozenAnswerProjection,
  type VisiblePromptReview,
} from './safe-answer-projection.js';
import { VisiblePromptSafetyService } from './visible-prompt-safety.js';
import type { CoverageEvidenceEnvelope } from './coverage-evidence-provenance.js';
import { formatSafeWorkerFailure } from './safe-failure-presentation.js';
import { workerFailedBeforeUsableResult, workerFailureCategory } from './review-worker-failure.js';
import { throwIfInvestigationCancelled } from './investigation-cancellation.js';
import { reviewedBindingClaimIds } from './reviewed-binding-claims.js';
import { createConversationRedactor } from '../conversation-privacy.js';
import { turnUserMessages } from '../sessions/turn-context-snapshot.js';
import type { OperationsReplyService } from './operations-reply.js';
import { prepareOperationsPresentation } from './operations-reply-presentation.js';
import { presentWithModel } from './model-driven-presentation.js';

export class ReviewPresentationService {
  constructor(
    private readonly config: SuperHelperConfig,
    private readonly model: AgentModelClient,
    private readonly events: CaseRuntimeEventRecorder,
    private readonly mainAgentSpec: string,
    private readonly outputReviewAgentSpec: string,
    private readonly presentationAgentSpec: string,
    private readonly answerCoverageAgentSpec?: string,
    private readonly visiblePromptSafetyAgentSpec?: string,
    private readonly operationsReply?: OperationsReplyService,
  ) {}

  async reviewAndFormat(
    caseSession: StoredCase,
    result: DiagnosticResult,
    run: DiagnosticRun,
    context: {
      authorityResult?: boolean;
      coverageEvidenceEnvelopes?: CoverageEvidenceEnvelope[];
      upstreamBlockers?: ReviewGlobalBlocker[];
      signal?: AbortSignal;
    } = {},
  ): Promise<ReviewPresentationResult> {
    const signal = context.signal;
    throwIfInvestigationCancelled(signal);
    this.events.evidenceReviewStarted(caseSession, run, result);
    const answerGoal = run.request?.answerGoal;
    const structural = validateDiagnosticStructure(result, answerGoal);
    const coverageReview = !context.authorityResult && this.answerCoverageAgentSpec && answerGoal
      ? await this.reviewCoverage(
          structural.result.claims,
          structural.result.evidence,
          answerGoal,
          run,
          context.coverageEvidenceEnvelopes ?? [],
          signal,
        )
      : undefined;
    const validation = freezeReviewedDiagnosticResult({
      structural,
      answerGoal: answerGoal ?? fallbackAnswerGoal(structural.result),
      coverageReview,
      upstreamBlockers: context.authorityResult
        ? []
        : [...upstreamGlobalBlockers(run), ...(context.upstreamBlockers ?? [])],
    });
    const goal = answerGoal ?? fallbackAnswerGoal(validation.result);
    const reviewedIds = reviewedBindingClaimIds(coverageReview, validation.result.claims, validation.acceptedClaimIds);
    const redact = createConversationRedactor(turnUserMessages(caseSession).map((message) => message.body));
    const promptCandidates = collectVisiblePromptCandidates({
      result: validation.result,
      acceptedClaimIds: validation.acceptedClaimIds,
    }).map((prompt) => ({ ...prompt, text: redact(prompt.text) }));
    const visiblePromptReview = await this.reviewVisiblePrompts(promptCandidates, signal);
    const projectionInput = {
      answerGoal: goal,
      frozenPrimaryClaimIds: validation.acceptedPrimaryAnswerClaimIds,
      acceptedClaimIds: validation.acceptedClaimIds,
      reviewedBindingClaimIds: reviewedIds,
      visiblePromptReview,
    };
    const initial = buildSafeFrozenAnswerProjection({ ...projectionInput, result: validation.result });
    const validated = applyProjectionOutcome(validation.result, initial);
    const projection = validated === validation.result ? initial : buildSafeFrozenAnswerProjection({ ...projectionInput, result: validated });
    run.result = validated;
    run.status = validated.status;
    const caseStatus = caseStatusFromDiagnosticResult(validated);
    this.events.evidenceValidationResult(caseSession, run.id, validation);
    const frozenDecision = decisionFromDiagnosticResult(validated);
    const hasReviewedAnswer = [...projection.primary, ...projection.supporting]
      .some(segment => segment.type === 'fact' || segment.type === 'inference');

    if (workerFailedBeforeUsableResult(run)) {
      return {
        reply: formatSafeWorkerFailure({
          category: workerFailureCategory(run),
          status: validated.status,
          nextAction: validated.recommendedNextAction,
        }),
        decision: frozenDecision,
        caseStatus,
        hasReviewedAnswer: false,
      };
    }

    if (caseSession.userPersona === 'operations' && this.operationsReply) {
      return prepareOperationsPresentation({
        operationsReply: this.operationsReply,
        modelEnabled: Boolean(this.config.agent.modelProvider),
        events: this.events,
        caseSession,
        projection,
        goal,
        claims: validated.claims,
        reviewedIds,
        redact,
        signal,
        frozenDecision,
        caseStatus,
        hasReviewedAnswer,
      });
    }
    if (this.config.agent.modelProvider && !signal?.aborted) {
      try {
        const reply = await presentWithModel({
          model: this.model,
          events: this.events,
          caseSession,
          projection,
          mainAgentSpec: this.mainAgentSpec,
          outputReviewAgentSpec: this.outputReviewAgentSpec,
          presentationAgentSpec: this.presentationAgentSpec,
          signal,
        });
        if (reply) {
          return {
            reply,
            decision: frozenDecision,
            caseStatus,
            hasReviewedAnswer,
          };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!signal?.aborted) this.events.modelReviewFailed(caseSession, message);
      }
    }

    return {
      reply: renderSafeFrozenAnswer({ projection, persona: caseSession.userPersona }),
      decision: frozenDecision,
      caseStatus,
      hasReviewedAnswer,
    };
  }

  private async reviewVisiblePrompts(
    candidates: ReturnType<typeof collectVisiblePromptCandidates>,
    signal?: AbortSignal,
  ): Promise<VisiblePromptReview> {
    if (!this.visiblePromptSafetyAgentSpec || signal?.aborted) {
      return { status: 'unknown', acceptedIds: [] };
    }
    try { return await new VisiblePromptSafetyService(
      this.model,
      this.visiblePromptSafetyAgentSpec,
    ).review(candidates, signal);
    } catch (error) {
      if (!signal?.aborted) throw error;
      return { status: 'unknown', acceptedIds: [] };
    }
  }

  private async reviewCoverage(
    claims: DiagnosticClaim[],
    evidence: Evidence[],
    answerGoal: AnswerGoal,
    run: DiagnosticRun,
    envelopes: CoverageEvidenceEnvelope[],
    signal?: AbortSignal,
  ) {
    try {
      const reviewInput = materializeCurrentCoverageReviewInput({
        answerGoal,
        claims,
        evidence,
        envelopes,
        currentRunId: run.id,
      });
      return await new AnswerCoverageService(this.model, this.answerCoverageAgentSpec ?? '').review(reviewInput, signal);
    } catch (error) {
      throwIfInvestigationCancelled(signal);
      const reason = error instanceof Error ? error.message : String(error);
      return unknownCoverageReview(`answer coverage unavailable: ${reason}`);
    }
  }

}

function upstreamGlobalBlockers(run: DiagnosticRun): ReviewGlobalBlocker[] {
  const judge = run.request?.context?.knowledge?.judge as {
    blockers?: string[];
    conflicts?: string[];
  } | undefined;
  const blockers = [...(judge?.blockers ?? [])];
  if ((judge?.conflicts?.length ?? 0) > 0 && !blockers.includes('conflicting_knowledge')) {
    blockers.push('conflicting_knowledge');
  }
  return blockers.flatMap((code): ReviewGlobalBlocker[] => {
    if (code === 'conflicting_knowledge') return [{ code: 'evidence_conflict' }];
    if (code === 'high_risk_uncertainty') return [{ code: 'identity_or_safety_blocker' }];
    return [];
  });
}

function safeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return Array.from(new Set(value.filter((item): item is string => typeof item === 'string'))).slice(0, 20);
}

function applyProjectionOutcome(
  result: DiagnosticResult,
  projection: SafeFrozenAnswerProjection,
): DiagnosticResult {
  if (projection.outcome === 'final') return result;
  if (projection.outcome === 'ask_user') {
    return { ...result, status: 'need_input', recommendedNextAction: 'ask_user' };
  }
  if (projection.outcome === 'escalate') {
    return { ...result, status: 'partial', recommendedNextAction: 'escalate_to_human' };
  }
  return { ...result, status: 'partial', recommendedNextAction: 'continue_diagnosis' };
}

function fallbackAnswerGoal(result: DiagnosticResult): AnswerGoal {
  return {
    rawUserQuestion: '',
    resolvedQuestion: '当前问题',
    answerObject: '当前问题',
    mustAnswerItems: ['direct_answer'],
    diagnosticObjective: '',
    sourceMessageIds: [],
  };
}
