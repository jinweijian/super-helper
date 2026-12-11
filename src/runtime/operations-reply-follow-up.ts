import type { CaseMessage, OperationsAnswer } from '../contracts/case.js';
import type { StoredCase } from '../sessions/case-repository.js';
import { createConversationRedactor } from '../conversation-privacy.js';
import { turnUserMessages } from '../sessions/turn-context-snapshot.js';
import type { ReviewPresentationResult } from './contracts.js';
import { operationsAnswerBody, type OperationsReplyService, type RephraseStyle } from './operations-reply.js';

export function previousOperationsAnswer(caseSession: StoredCase): (CaseMessage & { operationsAnswer: OperationsAnswer }) | undefined {
  if (caseSession.userPersona !== 'operations') return;
  const previousQuestion = turnUserMessages(caseSession).at(-2);
  if (!previousQuestion) return;
  const previous = [...caseSession.messages].reverse().find((message) =>
    message.role === 'helper' && message.replyToMessageId === previousQuestion.id);
  if (previous?.operationsAnswer) return { ...previous, operationsAnswer: previous.operationsAnswer };
}

export async function rephrasePreviousOperationsAnswer(input: {
  caseSession: StoredCase;
  sourceMessageId: string;
  style: RephraseStyle;
  request: string;
  service: OperationsReplyService;
  signal?: AbortSignal;
}): Promise<ReviewPresentationResult | undefined> {
  const previous = previousOperationsAnswer(input.caseSession);
  if (previous?.id !== input.sourceMessageId) return;
  const redact = createConversationRedactor(turnUserMessages(input.caseSession).map((message) => message.body));
  const answer = await input.service.rephrase({ ...input, previous: previous.operationsAnswer, redact });
  if (!answer) return;
  return {
    operationsAnswer: answer,
    reply: operationsAnswerBody(answer),
    decision: answer.outcome,
    caseStatus: answer.outcome === 'final' ? 'concluded' : answer.outcome === 'ask_user' ? 'need_input' : 'partial',
    hasReviewedAnswer: answer.basis.length > 0,
  };
}
