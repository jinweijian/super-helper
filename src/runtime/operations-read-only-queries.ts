import type { DiagnosticClaim } from '../contracts/diagnostic.js';

export interface ReviewedQuery {
  id: string;
  sql: string;
  context: string;
}

const SELECT_AT_BOUNDARY = /(?:^|[\n:：;])[ \t]*SELECT(?=\s)/gim;
const QUOTED_SQL = /'(?:''|[^'])*'|"(?:\"\"|[^"])*"|`(?:``|[^`])*`/g;
const WRITES = /\b(?:ALTER|CALL|CREATE|DELETE|DROP|GRANT|INSERT|INTO|LOAD|RENAME|REPLACE|REVOKE|SET|TRUNCATE|UPDATE)\b/i;
const FUNCTION_OR_CLAUSE = new Set([
  'and', 'as', 'between', 'case', 'distinct', 'else', 'exists', 'from', 'in', 'join', 'not', 'on', 'or', 'over',
  'select', 'then', 'when', 'where', 'abs', 'avg', 'cast', 'ceil', 'ceiling', 'char_length', 'coalesce', 'concat',
  'concat_ws', 'convert', 'count', 'current_date', 'current_timestamp', 'database', 'date', 'date_format', 'date_sub',
  'floor', 'from_unixtime', 'greatest', 'group_concat', 'if', 'ifnull', 'least', 'left', 'length', 'lower', 'ltrim',
  'max', 'min', 'now', 'nullif', 'replace', 'right', 'round', 'rtrim', 'substring', 'sum', 'trim', 'unix_timestamp', 'upper',
]);

export function collectReviewedQueries(
  claims: DiagnosticClaim[],
  bindings: ReadonlySet<string>,
  redact: (text: string) => string,
): ReviewedQuery[] {
  return claims.flatMap((claim): ReviewedQuery[] => {
    if (!claim.id || !bindings.has(claim.id) || !claim.evidenceIds.length) return [];
    if (claim.role !== 'primary_answer' && !(claim.role === 'next_action' && claim.actionSafety === 'read_only')) return [];
    const text = redact(claim.text).replace(/\r\n/g, '\n');
    const statements = extractQueries(text);
    if (!statements.length || statements.some(({ sql }) => !isSupportedReadOnlyQuery(sql))) return [];

    let context = text;
    for (const { sql } of statements) context = context.replace(sql, '');
    if (/^\s*(?:UPDATE|INSERT|DELETE|ALTER|DROP|REPLACE|TRUNCATE|CALL|SET)\b/im.test(context)) return [];
    return [{
      id: claim.id,
      sql: statements.map(({ sql }) => sql).join('\n'),
      context: context.replace(/```(?:sql)?/gi, '').replace(/\s+/g, ' ').trim().slice(0, 650),
    }];
  });
}

function extractQueries(text: string): { sql: string }[] {
  const statements: { sql: string }[] = [];
  const scanner = new RegExp(SELECT_AT_BOUNDARY);
  for (let match = scanner.exec(text); match; match = scanner.exec(text)) {
    const start = match.index + match[0].toUpperCase().lastIndexOf('SELECT');
    const remaining = text.slice(start);
    // Mask literals at equal length so a semicolon inside a value cannot end the query.
    const masked = remaining.replace(QUOTED_SQL, (literal) => ' '.repeat(literal.length));
    const end = masked.indexOf(';');
    if (end < 0 || end > 12_000) break;
    statements.push({ sql: remaining.slice(0, end + 1) });
    scanner.lastIndex = start + end;
  }
  return statements;
}

function isSupportedReadOnlyQuery(sql: string): boolean {
  if (/\\/.test(sql) || /`(?:``|[^`])*`\s*\(/.test(sql)) return false;
  const code = sql.replace(QUOTED_SQL, ' (quoted_value) ');
  if (!/^SELECT\s/i.test(code) || !/\bFROM\b/i.test(code)) return false;
  if (/[#@'"`]|--|\/\*|:=/.test(code) || /;\s*\S/.test(code)) return false;
  if (WRITES.test(code.replace(/\bREPLACE\s*(?=\()/gi, '')) || /\b(?:FOR\s+SHARE|LOCK\s+IN\s+SHARE\s+MODE)\b/i.test(code)) return false;
  if (/\.\s*[\w$]+\s*\(/.test(code)) return false;
  return [...code.matchAll(/\b([\w$]+)\s*\((?!quoted_value\b)/g)]
    .every((match) => FUNCTION_OR_CLAUSE.has(match[1]!.toLowerCase()));
}
