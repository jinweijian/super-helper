import type { FrozenAnswerOutcome } from './safe-answer-projection.js';
import type { ReviewedQuery } from './operations-read-only-queries.js';
import { assertsSqlDelivery, mentionsSql } from './operations-sql-delivery.js';

export interface OperationsSource {
  id: string;
  kind: 'primary' | 'context' | 'action' | 'question' | 'query';
  text: string;
  certainty?: 'fact' | 'inference';
  actionSafety?: string;
}

export interface OperationsReplyContext {
  question: string;
  requiredItems: string[];
  outcome: FrozenAnswerOutcome;
  sources: OperationsSource[];
  queries: ReviewedQuery[];
  requiredQueryIds?: string[];
  rewrite?: { request: string; style: 'shorter' | 'plainer'; hasAttachedQueries: boolean };
}

export interface OperationsBlock {
  id: string;
  area: 'customer' | 'note' | 'query';
  text: string;
  sources: string[];
  sql?: string;
}

export type SqlDelivery = 'not_requested' | 'unavailable' | 'attached';

export interface OperationsDraft {
  blocks: OperationsBlock[];
  sqlDelivery: SqlDelivery;
}

const CONFIRMED_INFERENCE = /(?:正是|可以确定|一定(?:是|能|会)|必然(?:是|能|会)|肯定(?:是|能|会))/u;

export function validateOperationsDraft(
  value: unknown,
  context: OperationsReplyContext,
  redact: (text: string) => string,
): OperationsDraft | undefined {
  const draft = record(value);
  if (!draft || Object.keys(draft).some((key) => !['customer', 'note', 'queries', 'sqlDelivery'].includes(key))) return;
  if (!Array.isArray(draft.customer) || draft.customer.length === 0 || draft.customer.length > 10) return;

  const queries = parseQueryBlocks(draft.queries, context.queries, redact);
  if (!queries) return;
  const sqlMentioned = !context.rewrite && [context.question, ...context.requiredItems].some(mentionsSql);
  const declared = draft.sqlDelivery ?? (queries.size ? undefined : 'not_requested');
  if (declared !== 'not_requested' && declared !== 'unavailable' && declared !== 'attached') return;
  if ((declared === 'attached') !== (queries.size > 0)) return;
  if (context.rewrite && declared !== 'not_requested') return;
  const requiredQueryIds = context.requiredQueryIds ?? [];
  if (requiredQueryIds.length && [...requiredQueryIds].some((id) => !queries.has(id))) return;
  const sqlDelivery = sqlMentioned && declared === 'not_requested' ? 'unavailable' : declared;

  const sources = new Map(context.sources.map((item) => [item.id, item]));
  for (const { id, context: purpose } of context.queries) {
    if (queries.has(id) && !sources.has(id)) sources.set(id, { id, kind: 'query', text: purpose });
  }
  const blocks: OperationsBlock[] = [];
  for (const item of draft.customer) {
    const block = proseBlock(item, 'customer', 'customer:' + (blocks.length + 1), sources, redact);
    if (!block || block.sources.some((id) => sources.get(id)?.kind === 'action')) return;
    const queryIds = block.sources.filter((id) => sources.get(id)?.kind === 'query');
    if (queryIds.length) {
      const query = queryIds.length === 1 ? queries.get(queryIds[0]!) : undefined;
      if (!query || block.sources.some((id) => sources.get(id)?.kind === 'question')) return;
      if (!query.text.split('\n\n').includes(block.text)) query.text += '\n\n' + block.text;
      query.sources = [...new Set([...query.sources, ...block.sources])];
      continue;
    }
    if (context.outcome === 'final' && !blocks.length && !block.sources.some((id) => sources.get(id)?.kind === 'primary')) return;
    if (!context.rewrite && !preserveCustomerBounds(block, sources)) return;
    blocks.push(block);
  }
  if (!blocks.length) return;
  if (context.rewrite) {
    const rewritten = blocks.map(({ text }) => text).join('\n');
    if (!coversScope(rewritten, context.sources)) return;
    if (context.sources.some(({ text }) => /初步判断[：:]/u.test(text)) && !/初步判断[：:]/u.test(rewritten)) return;
  }

  const replyIds = new Set(blocks.flatMap((block) => block.sources));
  if (context.sources.some(({ id, kind }) => kind === 'primary' && !replyIds.has(id))) return;
  if (context.sources.filter(({ kind, id }) => kind === 'question' && replyIds.has(id)).length > 1) return;

  if (draft.note !== undefined && draft.note !== null) {
    if (context.rewrite) return;
    const note = proseBlock(draft.note, 'note', 'note:1', sources, redact);
    if (!note || !note.sources.some((id) => {
      const source = sources.get(id);
      return source?.kind === 'question' || (source?.kind === 'action' && source.actionSafety === 'read_only');
    })) return;
    if (note.sources.some((id) => sources.get(id)?.actionSafety === 'requires_authorization' || sources.get(id)?.kind === 'query')) return;
    blocks.push(note);
  }

  if (sqlDelivery !== 'attached' && !context.rewrite?.hasAttachedQueries && blocks.some(({ area, text }) => area === 'customer' && assertsSqlDelivery(text))) return;
  if (requiredQueryIds.length && sqlDelivery !== 'attached') return;
  return { blocks: [...blocks, ...queries.values()], sqlDelivery };
}

function parseQueryBlocks(value: unknown, available: ReviewedQuery[], redact: (text: string) => string): Map<string, OperationsBlock> | undefined {
  const entries = value ?? [];
  if (!Array.isArray(entries) || entries.length > available.length) return;
  const selected = new Map<string, OperationsBlock>();
  for (const entry of entries) {
    const item = record(entry);
    if (!item || typeof item.id !== 'string' || selected.has(item.id)) return;
    if (!Object.keys(item).every((key) => key === 'id' || key === 'explanation')) return;
    const query = available.find(({ id }) => id === item.id);
    const text = cleanProse(item.explanation, redact);
    if (!query || !text) return;
    selected.set(item.id, { id: 'query:' + item.id, area: 'query', text, sources: [item.id], sql: query.sql });
  }
  return selected;
}

export function isAcceptedOperationsReview(value: unknown, draft: OperationsDraft, context: OperationsReplyContext): boolean {
  const verdict = record(value);
  if (verdict?.accepted !== true || !Array.isArray(verdict.reviewedIds)) return false;
  if ((draft.sqlDelivery !== 'not_requested' || mentionsSql(context.question)) && verdict.sqlDelivery !== draft.sqlDelivery) return false;
  const deliveredQueryIds = draft.blocks.filter(({ area }) => area === 'query').flatMap(({ sources }) => sources);
  if ((context.requiredQueryIds ?? []).some((id) => !deliveredQueryIds.includes(id))) return false;
  const blocks = draft.blocks;
  if (blocks.some(({ area }) => area === 'note') && verdict.noteEffect !== 'observation_only') return false;
  const reviewedIds = new Set(verdict.reviewedIds);
  return verdict.reviewedIds.length === blocks.length && blocks.every(({ id }) => reviewedIds.has(id));
}

function preserveCustomerBounds(block: OperationsBlock, sources: Map<string, OperationsSource>): boolean {
  const cited = block.sources.map((id) => sources.get(id)!);
  const primary = cited.filter(({ kind }) => kind === 'primary');
  if (!coversScope(block.text, primary)) return false;
  if (!cited.some(({ certainty }) => certainty === 'inference')) return true;
  if (CONFIRMED_INFERENCE.test(block.text)) return false;
  if (!/^初步判断[：:]/u.test(block.text)) block.text = '初步判断：' + block.text;
  return true;
}

function coversScope(text: string, sources: OperationsSource[]): boolean {
  const canonical = (term: string) => term.toLowerCase().replace(/^v(?=\d)/, '');
  const displayed = new Set((text.match(/[A-Za-z0-9+#-]+(?:\.[A-Za-z0-9+#-]+)*/g) ?? []).map(canonical));
  const required = sources.flatMap(({ text: source }) => [
    ...(source.match(/\b[A-Za-z][A-Za-z0-9.+#-]*(?=\s*(?:企业培训|企培)?版)/gi) ?? []),
    ...(source.match(/\bv?\d+(?:\.\d+){2,3}(?![\d.])/gi) ?? []),
  ]);
  return required.every((term) => displayed.has(canonical(term)));
}

function proseBlock(
  value: unknown,
  area: 'customer' | 'note',
  id: string,
  sources: Map<string, OperationsSource>,
  redact: (text: string) => string,
): OperationsBlock | undefined {
  const item = record(value);
  if (!item || Object.keys(item).some((key) => key !== 'text' && key !== 'sources')) return;
  if (!Array.isArray(item.sources) || !item.sources.length || !item.sources.every((key) => typeof key === 'string' && sources.has(key))) return;
  const text = cleanProse(item.text, redact);
  if (!text) return;
  const available = new Set(numbers(item.sources.map((key) => sources.get(key)!.text).join('\n')));
  if (numbers(text).some((value) => !available.has(value))) return;
  return { id, area, text, sources: [...new Set<string>(item.sources)] };
}

function cleanProse(value: unknown, redact: (text: string) => string): string | undefined {
  if (typeof value !== 'string' || value.length > 2000) return;
  const text = value.trim();
  if (!text || redact(text) !== text) return;
  if (/```|\b(?:ev_?\d+|claim_\w+|case_[a-f0-9]{8}|run_[a-f0-9]{8}|stdout|stderr|DiagnosticRequest)\b/i.test(text)) return;
  if (/\b(?:SELECT|INSERT|UPDATE|DELETE|ALTER|DROP)\s+[^。；;\n]{0,300}\b(?:FROM|INTO|TABLE|SET|WHERE)\b/i.test(text)) return;
  return text;
}

function numbers(text: string): string[] {
  return text.match(/\d+(?:\.\d+)*/g) ?? [];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
