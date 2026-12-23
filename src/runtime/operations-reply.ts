import type { OperationsAnswer } from '../contracts/case.js';
import type { AnswerGoal, DiagnosticClaim } from '../domain.js';
import type { AgentModelClient } from '../providers/model/adapter.js';
import { redactInternalPaths, redactSecretText } from '../redaction.js';
import { parseAgentModelJson } from './agent-model-review.js';
import { throwIfInvestigationCancelled } from './investigation-cancellation.js';
import { collectReviewedQueries } from './operations-read-only-queries.js';
import { isAcceptedOperationsReview, validateOperationsDraft, type OperationsReplyContext, type OperationsSource } from './operations-reply-draft.js';
import { assertsSqlDelivery, mentionsSql, requestsCompleteDelivery, withoutSqlDeliveryClaims } from './operations-sql-delivery.js';
import { renderSafeFrozenAnswer, type SafeFrozenAnswerProjection } from './safe-answer-projection.js';

export type RephraseStyle = 'shorter' | 'plainer';

const SQL_NOT_ATTACHED = '本轮未附可执行 SQL。';

export class OperationsReplyService {
  constructor(
    private readonly model: AgentModelClient,
    private readonly draftAgentSpec: string,
    private readonly reviewAgentSpec: string,
  ) {}

  async prepare(input: {
    projection: SafeFrozenAnswerProjection;
    goal: AnswerGoal;
    claims: DiagnosticClaim[];
    reviewedIds: string[];
    redact: (text: string) => string;
    signal?: AbortSignal;
  }): Promise<OperationsAnswer | undefined> {
    const { projection, goal } = input;
    const redact = (text: string) => input.redact(redactInternalPaths(redactSecretText(text)));
    const queries = collectReviewedQueries(input.claims, new Set(input.reviewedIds), redact);
    const safetyById = new Map(input.claims.map((claim) => [claim.id, claim.actionSafety]));
    const source = (kind: OperationsSource['kind'], items: SafeFrozenAnswerProjection['primary']): OperationsSource[] =>
      items.map(({ id, type, text }) => ({
        id, kind, text: redact(text), certainty: type === 'fact' ? 'fact' : 'inference',
        ...(kind === 'action' ? { actionSafety: safetyById.get(id) } : {}),
      }));
    const sources: OperationsSource[] = [
      ...source('primary', projection.primary),
      ...source('context', projection.supporting),
      ...source('action', projection.actions.filter(({ id }) => !queries.some((query) => query.id === id))),
      ...projection.prompts.map(({ id, text }): OperationsSource => ({ id, kind: 'question', text: redact(text) })),
    ];
    if (!sources.some(({ kind }) => kind !== 'action')) return;
    const context: OperationsReplyContext = {
      question: redact(goal.resolvedQuestion),
      requiredItems: goal.mustAnswerItems.map(redact),
      outcome: projection.outcome,
      sources,
      queries,
      requiredQueryIds: [goal.resolvedQuestion, ...goal.mustAnswerItems].some(requestsCompleteDelivery)
        ? queries.map(({ id }) => id)
        : undefined,
    };
    const verified = await this.generateAndReview(context, redact, input.signal);
    if (!verified) return;
    const reply = verified.blocks.filter(({ area }) => area === 'customer');
    const note = [
      verified.sqlDelivery === 'unavailable' ? SQL_NOT_ATTACHED : undefined,
      verified.blocks.find(({ area }) => area === 'note')?.text,
    ].filter(Boolean).join('\n\n');
    const deliveredQueries = verified.blocks.flatMap(({ area, text, sql }) => area === 'query' && sql ? [{ sql, explanation: text }] : []);
    const displayedSources = new Set(reply.flatMap(({ sources }) => sources));
    const deliveryIncomplete = verified.sqlDelivery === 'unavailable' && Boolean(context.requiredQueryIds?.length);
    const visibleBasis = sources
      .filter(({ id, kind }) => displayedSources.has(id) && (kind === 'primary' || kind === 'context'))
      .map(({ text }) => withoutSqlDeliveryClaims(text))
      .filter(Boolean);
    return {
      customerReply: reply.map(({ text }) => text).join('\n\n'),
      outcome: deliveryIncomplete ? 'partial' : projection.outcome,
      basis: visibleBasis,
      ...(note ? { operationsNote: note } : {}),
      ...(deliveredQueries.length ? { queries: deliveredQueries } : {}),
    };
  }

  async rephrase(input: {
    previous: OperationsAnswer;
    request: string;
    style: RephraseStyle;
    redact: (text: string) => string;
    signal?: AbortSignal;
  }): Promise<OperationsAnswer | undefined> {
    const { previous, style, redact, signal } = input;
    const context: OperationsReplyContext = {
      question: '',
      requiredItems: [],
      outcome: previous.outcome,
      sources: [{ id: 'previous_reply', kind: 'primary', text: redact(previous.customerReply) }],
      queries: [],
      rewrite: { request: redact(input.request), style, hasAttachedQueries: Boolean(previous.queries?.length) },
    };
    const verified = await this.generateAndReview(context, redact, signal);
    if (!verified) return;
    return { ...previous, customerReply: verified.blocks.map(({ text }) => text).join('\n\n') };
  }

  private async generateAndReview(
    context: OperationsReplyContext,
    redact: (text: string) => string,
    signal?: AbortSignal,
  ) {
    const options = { json: true, signal };
    const modelContext = { ...context, queries: context.queries.map(({ id, sql, context: purpose }) => ({ id, sql, context: purpose })) };
    try {
      throwIfInvestigationCancelled(signal);
      const raw = await this.model.complete([
        { role: 'system', content: this.draftAgentSpec },
        { role: 'user', content: JSON.stringify(modelContext) },
      ], options);
      throwIfInvestigationCancelled(signal);
      const draft = validateOperationsDraft(parseAgentModelJson(raw), context, redact);
      if (!draft) return;
      const response = await this.model.complete([
        { role: 'system', content: this.reviewAgentSpec },
        { role: 'user', content: JSON.stringify({ ...modelContext, ...draft }) },
      ], options);
      throwIfInvestigationCancelled(signal);
      if (isAcceptedOperationsReview(parseAgentModelJson(response), draft, context)) return draft;
    } catch {
      throwIfInvestigationCancelled(signal);
    }
  }
}

export function operationsAnswerBody(answer: OperationsAnswer): string {
  const parts = [answer.customerReply];
  if (answer.operationsNote) parts.push('**运营要做的事**\n' + answer.operationsNote);
  for (const query of answer.queries ?? []) {
    parts.push(query.explanation + '\n\n```sql\n' + query.sql + '\n```');
  }
  return parts.join('\n\n');
}

export function operationsFallback(projection: SafeFrozenAnswerProjection, goal: AnswerGoal): string {
  const hasSqlContext = [goal.resolvedQuestion, ...goal.mustAnswerItems, ...projection.actions.map(({ text }) => text)]
    .some(mentionsSql);
  const hasDeliveryClaim = [...projection.primary, ...projection.supporting].some(({ text }) => assertsSqlDelivery(text));
  if (!hasSqlContext && !hasDeliveryClaim) return renderOperationsJudgment(projection);

  const independentOfQuery = ({ text }: { text: string }) => !mentionsSql(text);
  const cleaned = (segments: SafeFrozenAnswerProjection['primary']) => segments
    .map((segment) => ({ ...segment, text: withoutSqlDeliveryClaims(segment.text) }))
    .filter(({ text }) => text.length > 0);
  const available = {
    ...projection,
    primary: cleaned(projection.primary),
    supporting: cleaned(projection.supporting),
    prompts: projection.prompts.filter(independentOfQuery),
  };
  if (!available.primary.length && !available.supporting.length && !available.prompts.length) return SQL_NOT_ATTACHED;
  return renderOperationsJudgment(available) + '\n\n' + SQL_NOT_ATTACHED;
}

function renderOperationsJudgment(projection: SafeFrozenAnswerProjection): string {
  const { primary, supporting, prompts } = projection;
  if (!primary.length && supporting.length) {
    return [
      '**初步判断：**',
      ...supporting.map(({ text, type }) => type === 'inference' ? '（推断）' + text : text),
      ...(prompts[0] ? ['还需要确认 ' + prompts[0].text] : []),
      '目前还需要核实，才能形成结论。',
    ].join('\n\n');
  }
  if (!primary.length && prompts[0]) return '这轮证据不足，还需要确认 ' + prompts[0].text;
  return renderSafeFrozenAnswer({
    persona: 'operations', projection: { ...projection, actions: [], prompts: prompts.slice(0, 1) },
  });
}
