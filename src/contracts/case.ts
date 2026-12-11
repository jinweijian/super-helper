import type { CaseStatus, UserPersona } from './base.js';
import type { DiagnosticLogEvent, DiagnosticRun } from './diagnostic.js';
import type { InvestigationPreference } from './investigation.js';

export interface CaseSession {
  id: string;
  claudeSessionId: string;
  tenantId: string;
  userId: string;
  workspaceId: string;
  title: string;
  status: CaseStatus;
  userPersona: UserPersona;
  messages: CaseMessage[];
  runs: DiagnosticRun[];
  logs: DiagnosticLogEvent[];
  pinnedAt?: string;
  archivedAt?: string;
}

export interface CaseMessage {
  investigationPreference?: InvestigationPreference;
  id: string;
  role: 'user' | 'helper' | 'system';
  body: string;
  createdAt: string;
  replyToMessageId?: string;
  operationsAnswer?: OperationsAnswer;
}

export interface OperationsAnswer {
  customerReply: string;
  outcome: 'final' | 'partial' | 'ask_user' | 'escalate';
  basis: string[];
  operationsNote?: string;
  queries?: { sql: string; explanation: string }[];
}
