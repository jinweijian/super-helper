import type { AgentModelClient } from '../providers/model/adapter.js';
import type { StoredCase } from '../sessions/case-repository.js';
import { parseAgentModelJson } from './agent-model-review.js';
import { CaseRuntimeEventRecorder } from './event-recorder.js';
import { throwIfInvestigationCancelled } from './investigation-cancellation.js';
import { renderSafeFrozenAnswer, validateSafePresentationPlan, type SafeFrozenAnswerProjection, type SafePresentationPlan } from './safe-answer-projection.js';

export async function presentWithModel(input: {
  model: AgentModelClient;
  events: CaseRuntimeEventRecorder;
  caseSession: StoredCase;
  projection: SafeFrozenAnswerProjection;
  mainAgentSpec: string;
  outputReviewAgentSpec: string;
  presentationAgentSpec: string;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const { model, events, caseSession, projection, mainAgentSpec, outputReviewAgentSpec, presentationAgentSpec, signal } = input;
  throwIfInvestigationCancelled(signal);
  const response = await model.complete([
    {
      role: 'system',
      content: `${mainAgentSpec}

${outputReviewAgentSpec}

${presentationAgentSpec}

你只负责选择已通过确定性审核的 claim/evidence ID 并规划展示顺序，runtime 会确定性渲染用户可见回复。你不得返回自由回复文本（reply 字段）或新增事实。
当前用户视角：${caseSession.userPersona}。

只返回 JSON：
{"claimIds":["claim_1"],"evidenceIds":["ev_1"],"directAnswerClaimIds":["claim_1"],"actionClaimIds":["action_1"]}

约束：
- 只能排序 projection 中的 safe IDs，不得返回 answerTarget、自由文本或新事实。
- directAnswerClaimIds 必须等于 projection.primary IDs。
- actionClaimIds 必须等于 projection.actions IDs。
- claimIds 必须包含全部 required claim IDs；evidenceIds 必须包含全部 required evidence IDs。
- 不得通过中文问法列表、问题类型枚举或过程目标选择主答。
- 不要把“系统 bug / 设计使然 / 配置或使用问题 / 目前不能确认”这类归类放在结论第一句，除非它本身就是 frozen primary answer。
- 非开发视角不得暴露 src/、knowledge/_sources、caseId/runId、worker command、raw stdout/stderr、内部 prompt、Evidence Judge 分数或路由分数。
- 确定性 Review Gate 已冻结结论状态，Presentation 无权修改 outcome/status/recommendedNextAction。`,
    },
    {
      role: 'user',
      content: JSON.stringify({ projection }),
    },
  ], { json: true, ...(signal ? { signal } : {}) });
  throwIfInvestigationCancelled(signal);
  const parsed = parseAgentModelJson<SafePresentationPlan>(response);
  const planValidation = validateSafePresentationPlan(parsed, projection);
  events.modelReviewResult(caseSession, {
    accepted: planValidation.accepted,
    claimIds: safeStringArray(parsed.claimIds),
    evidenceIds: safeStringArray(parsed.evidenceIds),
    directAnswerClaimIds: safeStringArray(parsed.directAnswerClaimIds),
  });
  return renderSafeFrozenAnswer({ projection, persona: caseSession.userPersona, plan: parsed });
}

function safeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.filter((item): item is string => typeof item === 'string'))).slice(0, 20);
}
