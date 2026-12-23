import type { AnswerGoal, DiagnosticClaim } from '../domain.js';
import type { StoredCase } from '../sessions/case-repository.js';
import type { ReviewPresentationResult, RuntimeDecision } from './contracts.js';
import { CaseRuntimeEventRecorder } from './event-recorder.js';
import { operationsAnswerBody, operationsFallback, type OperationsReplyService } from './operations-reply.js';
import type { SafeFrozenAnswerProjection } from './safe-answer-projection.js';
import { requestsCompleteDelivery } from './operations-sql-delivery.js';

export async function prepareOperationsPresentation(input: {
  operationsReply?: OperationsReplyService;
  modelEnabled: boolean;
  events: CaseRuntimeEventRecorder;
  caseSession: StoredCase;
  projection: SafeFrozenAnswerProjection;
  goal: AnswerGoal;
  claims: DiagnosticClaim[];
  reviewedIds: string[];
  redact: (text: string) => string;
  signal?: AbortSignal;
  frozenDecision: RuntimeDecision;
  caseStatus: StoredCase['status'];
  hasReviewedAnswer: boolean;
}): Promise<ReviewPresentationResult> {
  const { operationsReply, modelEnabled, events, caseSession, projection, goal, claims, reviewedIds, redact, signal, frozenDecision, caseStatus, hasReviewedAnswer } = input;
  const operationsAnswer = modelEnabled
    ? await operationsReply?.prepare({ projection, goal, claims, reviewedIds, redact, signal })
    : undefined;
  if (modelEnabled && !operationsAnswer) events.modelReviewFailed(caseSession, '运营答复未通过复核');
  const requiresQueries = [goal.resolvedQuestion, ...goal.mustAnswerItems].some(requestsCompleteDelivery);
  const deliveryIncomplete = (operationsAnswer?.outcome === 'partial' && frozenDecision === 'final')
    || (!operationsAnswer && requiresQueries);
  return {
    decision: deliveryIncomplete ? 'partial' : frozenDecision,
    caseStatus: deliveryIncomplete ? 'partial' : caseStatus,
    hasReviewedAnswer,
    operationsAnswer,
    reply: operationsAnswer ? operationsAnswerBody(operationsAnswer) : operationsFallback(projection, goal),
  };
}
