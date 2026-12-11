import type { SuperHelperConfig } from '../config.js';
import type { DiagnosticRun, UserPersona, InvestigationPreference } from '../domain.js';
import type { CaseRepository, StoredCase } from '../sessions/case-repository.js';
import type { AuthorityDiagnosticAdapter } from '../contracts/authority-diagnostic.js';
import type { AgentModelClient } from '../providers/model/adapter.js';
import type { RuntimeTurnResponse, AcceptedUserTurn } from './contracts.js';
import { formatPreflightQuestion } from './preflight-presentation.js';
import { CaseTurnQueue } from './turn-queue.js';
import { bindTurnContextCutoff, clearTurnContextCutoff } from '../sessions/turn-context-snapshot.js';
import type { McpEvidenceServiceOptions } from '../mcp/evidence-service.js';
import { findRetryableInterruption, markInheritedActiveTurnsRetryable, removeInterruptionPlaceholder } from '../sessions/stale-turn.js';
import { completePresentedTurn } from './turn-completion.js';
import { createRuntimeServices } from './runtime-composition.js';
import { InvestigationControl } from './investigation-control.js';
import { InvestigationCancelled, completeCancelledInvestigation } from './investigation-cancellation.js';
import { rephrasePreviousOperationsAnswer } from './operations-reply-follow-up.js';

export interface AgentResponse extends RuntimeTurnResponse {}
export interface DiagnosticRuntimeOptions {
  mcp?: McpEvidenceServiceOptions;
  model?: AgentModelClient;
}

export class DiagnosticRuntime {
  private readonly services: ReturnType<typeof createRuntimeServices>;
  private readonly turnQueue = new CaseTurnQueue();
  private readonly investigationControl = new InvestigationControl();

  constructor(
    private readonly config: SuperHelperConfig,
    private readonly store: CaseRepository,
    worker: AuthorityDiagnosticAdapter,
    options: DiagnosticRuntimeOptions = {},
  ) {
    this.services = createRuntimeServices({ config, store, worker, options, investigationControl: this.investigationControl });
  }

  async handleUserMessage(input: {
    caseId?: string;
    message: string;
    workspaceId?: string;
    persona?: UserPersona;
    investigationPreference?: InvestigationPreference;
  }): Promise<AgentResponse> {
    const turn = this.startUserTurn(input);
    return this.completeUserTurn(turn.caseSession.id, turn.userMessageId);
  }

  loadCase(caseId: string): StoredCase | undefined {
    return this.services.sessions.loadCase(caseId);
  }

  startUserTurn(input: {
    caseId?: string;
    message: string;
    workspaceId?: string;
    persona?: UserPersona;
    investigationPreference?: InvestigationPreference;
  }): AcceptedUserTurn {
    return this.services.sessions.startUserTurn(input);
  }

  async completeUserTurn(caseId: string, userMessageId: string): Promise<AgentResponse> {
    return this.turnQueue.run(caseId, () => this.completeUserTurnNow(caseId, userMessageId));
  }

  investigationProgress(caseId: string, userMessageId: string) {
    return this.investigationControl.snapshot(caseId, userMessageId);
  }

  cancelInvestigation(caseId: string, userMessageId: string): boolean {
    return this.investigationControl.cancel(caseId, userMessageId);
  }

  recordTurnFailure(caseId: string, error: unknown, replyToMessageId?: string): void {
    this.services.sessions.recordTurnFailure(caseId, error, replyToMessageId);
  }

  recoverInterruptedTurns(): void {
    const cases = this.store.listCases(Number.MAX_SAFE_INTEGER);
    for (const caseSession of cases) {
      markInheritedActiveTurnsRetryable(caseSession, this.store);
    }
  }

  retryInterruptedTurn(caseId: string, userMessageId: string): { accepted: boolean; caseId: string; userMessageId: string } {
    const caseSession = this.store.loadCase(caseId);
    if (!caseSession) {
      throw new RetryableTurnError('case not found', 404);
    }
    if (caseSession.archivedAt) {
      throw new RetryableTurnError('session is archived and cannot continue', 409);
    }

    const interruption = findRetryableInterruption(caseSession);
    if (!interruption) {
      throw new RetryableTurnError('turn is not retryable', 409);
    }
    if (interruption.userMessageId !== userMessageId) {
      throw new RetryableTurnError('turn is not retryable', 409);
    }

    const userMessage = caseSession.messages.find((m) => m.id === userMessageId && m.role === 'user');
    if (!userMessage) {
      throw new RetryableTurnError('user message not found', 404);
    }

    removeInterruptionPlaceholder(caseSession, interruption.placeholderMessageId);

    this.store.addLogEvent(caseSession, {
      actor: 'system',
      phase: 'turn_retry_started',
      label: '重试开始',
      severity: 'ok',
      summary: '用户点击一键重试，正在重新执行原回合。',
      detail: { userMessageId },
    });

    caseSession.status = 'ready_for_diagnosis';
    this.store.saveCase(caseSession);

    void this.completeUserTurn(caseId, userMessageId).catch((error) => {
      this.recordTurnFailure(caseId, error, userMessageId);
    });

    return { accepted: true, caseId, userMessageId };
  }

  private async completeUserTurnNow(caseId: string, userMessageId: string): Promise<AgentResponse> {
    const caseSession = this.services.sessions.requireActiveCase(caseId);
    const userMessage = this.services.sessions.userMessageBody(caseSession, userMessageId);
    const replyToMessageId = userMessageId;

    bindTurnContextCutoff(caseSession, userMessageId);
    const preference = caseSession.messages.find(message => message.id === userMessageId)?.investigationPreference ?? 'auto';
    this.investigationControl.begin(caseId, userMessageId, preference);
    try {
      const response = await this.runTurnPipeline(caseSession, userMessage, replyToMessageId);
      if (this.investigationControl.options(caseId).signal?.aborted) {
        if (!response.hasReviewedAnswer) return completeCancelledInvestigation(this.store, caseSession, userMessageId);
        response.assistantMessage = '排查已停止。以下为已审核的初步判断，不能作为最终结论。\n\n' + response.assistantMessage;
        response.decision = 'partial';
        response.caseSession.status = 'partial';
        const helper = response.caseSession.messages.find(message => message.role === 'helper' && message.replyToMessageId === userMessageId);
        if (helper) {
          helper.body = response.assistantMessage;
          delete helper.operationsAnswer;
        }
        this.store.saveCase(response.caseSession);
      }
      return response;
    } catch (error) {
      if (error instanceof InvestigationCancelled || this.investigationControl.options(caseId).signal?.aborted) {
        return completeCancelledInvestigation(this.store, caseSession, userMessageId);
      }
      throw error;
    } finally {
      this.investigationControl.finish(caseId, userMessageId);
      clearTurnContextCutoff(caseSession);
    }
  }

  private async runTurnPipeline(
    caseSession: StoredCase,
    userMessage: string,
    replyToMessageId: string,
  ): Promise<AgentResponse> {
    const curationResponse = this.services.caseCuration.answer(caseSession, userMessage, replyToMessageId);
    if (curationResponse) {
      return curationResponse;
    }

    const signal = this.investigationControl.options(caseSession.id).signal;
    const decision = await this.services.preflight.decide(caseSession, userMessage, signal);
    if (signal?.aborted) throw new InvestigationCancelled();
    if (decision.action === 'dispatch' && decision.rephrase) {
      const review = await rephrasePreviousOperationsAnswer({
        ...decision.rephrase, caseSession, request: userMessage, service: this.services.operationsReply, signal,
      });
      if (review) return completePresentedTurn({ store: this.store, events: this.services.events, caseSession, replyToMessageId, review });
    }
    if (decision.action === 'ask_user') {
      this.services.events.preflightAskUser(caseSession, decision);
      const reply = formatPreflightQuestion(decision.question, decision.missingInfo);
      this.store.addMessage(caseSession, { role: 'helper', body: reply, replyToMessageId });
      this.services.events.preflightReplyCreated(caseSession, reply);
      this.store.appendDailyMemory(`- ${new Date().toISOString()} ${caseSession.id} preflight ask: ${decision.missingInfo.join(', ')}`);
      caseSession.status = 'need_input';
      this.store.saveCase(caseSession);
      return { caseSession, assistantMessage: reply, decision: 'ask_user' };
    }

    if (this.hasHistoricalCaseSource(decision.request.workspaceId)) {
      return this.services.caseInvestigation.answer(caseSession, decision.request, replyToMessageId,
        this.investigationControl.options(caseSession.id).signal);
    }

    const experienceResponse = await this.services.experienceTurn.answer(caseSession, decision.request, replyToMessageId,
      this.investigationControl.options(caseSession.id).signal);
    if (experienceResponse) {
      return experienceResponse;
    }

    if (this.config.knowledge.onlineDiagnosisEnabled !== false) {
      const knowledgeResponse = await this.services.knowledgeTurn.answer(
        caseSession,
        decision.request.userGoal,
        replyToMessageId,
        decision.request,
        this.investigationControl.options(caseSession.id).signal,
      );
      if (knowledgeResponse) {
        return knowledgeResponse;
      }
    } else {
      this.store.addLogEvent(caseSession, {
        actor: 'system',
        phase: 'knowledge_online_disabled',
        label: '旧知识库已跳过',
        severity: 'info',
        summary: '在线排查已跳过旧文档/RAG，先执行当前项目证据排查。',
        detail: { reason: 'knowledge_graph_migration' },
      });
    }

    const mcpResult = await this.services.mcpEvidence.run(decision.request);
    if (decision.request.context?.mcp) {
      this.store.addLogEvent(caseSession, {
        actor: 'mcp',
        phase: 'mcp_evidence_completed',
        summary: `MCP evidence stage completed with ${decision.request.context.mcp.calls.length} bounded call(s).`,
        severity: decision.request.context.mcp.evidence.length > 0 ? 'ok' : 'warn',
        detail: {
          calls: decision.request.context.mcp.calls.map((call) => ({
            serverId: call.serverId,
            toolName: call.toolName,
            status: call.status,
            reason: call.reason,
            evidenceId: call.evidenceId,
          })),
        },
      });
    }
    if (mcpResult) {
      const run: DiagnosticRun = {
        id: decision.request.runId,
        caseId: caseSession.id,
        status: mcpResult.status,
        request: decision.request,
        result: mcpResult,
      };
      caseSession.status = 'diagnosing';
      this.store.addRun(caseSession, run);
      const review = await this.services.reviewer.reviewAndFormat(caseSession, mcpResult, run, {
        signal: this.investigationControl.options(caseSession.id).signal,
        coverageEvidenceEnvelopes: this.services.mcpEvidence.currentCoverageEvidence(decision.request)
          .map((item) => ({
            ...item,
            kind: 'mcp' as const,
            freshness: 'current_mcp_call' as const,
          })),
      });
      return completePresentedTurn({
        store: this.store,
        events: this.services.events,
        caseSession,
        review,
        replyToMessageId,
      });
    }

    const review = await this.services.workerDiagnosis.diagnose(caseSession, decision.request);
    return completePresentedTurn({
      store: this.store,
      events: this.services.events,
      caseSession,
      review,
      replyToMessageId,
    });
  }

  private hasHistoricalCaseSource(workspaceId: string): boolean {
    return this.config.workspaces.some((workspace) => (
      workspace.id === workspaceId && workspace.historicalCaseSources?.length === 1
    ));
  }
}

export class RetryableTurnError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = 'RetryableTurnError';
  }
}
