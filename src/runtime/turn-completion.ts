import type { StoredCase, CaseRepository } from '../sessions/case-repository.js';
import type { ReviewPresentationResult, RuntimeTurnResponse } from './contracts.js';
import type { CaseRuntimeEventRecorder } from './event-recorder.js';
import { createConversationRedactor, redactConversationPayload } from '../conversation-privacy.js';
import { turnUserMessages } from '../sessions/turn-context-snapshot.js';

export function completePresentedTurn(input: {
  store: CaseRepository;
  events: CaseRuntimeEventRecorder;
  caseSession: StoredCase;
  review: ReviewPresentationResult;
  replyToMessageId?: string;
}): RuntimeTurnResponse {
  const { store, events, caseSession, review, replyToMessageId } = input;
  const redact = createConversationRedactor(turnUserMessages(caseSession).map((message) => message.body));
  const body = redact(review.reply);
  events.presentationPrepared(caseSession, review.decision);
  store.addMessage(caseSession, {
    role: 'helper',
    body,
    replyToMessageId,
    ...(review.operationsAnswer ? { operationsAnswer: redactConversationPayload(review.operationsAnswer, redact) } : {}),
  });
  events.finalReplyCreated(caseSession, body, review.decision);
  caseSession.status = review.caseStatus;
  store.saveCase(caseSession);
  return {
    caseSession,
    assistantMessage: body,
    decision: review.decision,
    hasReviewedAnswer: review.hasReviewedAnswer,
  };
}
