import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultConfig } from '../dist/config.js';
import { serializeSession, sessionSummary } from '../dist/gateway/dto.js';
import { DiagnosticRuntime } from '../dist/runtime/diagnostic-runtime.js';
import { FileMemoryStore } from '../dist/storage.js';

const DIRECT = '保存后立即按新等级生效。';
const EXCEPTION = '这个 IP 在新等级已有的次数，会保留到统计周期结束。';

function claim(id, role, text, extra = {}) {
  return { id, role, text, type: 'inference', answers: ['direct_answer'], evidenceIds: [`ev_${id}`], ...extra };
}

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'operations-reply-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const config = defaultConfig();
  config.storage.rootDir = root;
  config.knowledge.onlineDiagnosisEnabled = false;
  config.agent.modelProvider = 'fixture';
  config.agent.useModelForPreflight = Boolean(options.rephrase);
  const store = new FileMemoryStore(root);
  const claims = options.claims ?? [
    claim('primary', 'primary_answer', `${DIRECT} 底层读取的是 register_protective。`, { type: 'fact' }),
    claim('exception', 'supporting_context', EXCEPTION, { type: 'fact' }),
  ];
  let diagnoses = 0;
  const calls = [];
  const runtime = new DiagnosticRuntime(config, store, {
    async diagnose() {
      diagnoses += 1;
      return { result: {
        status: 'concluded', summary: '内部摘要', missingInfo: [], claims,
        evidence: claims.map(({ id }) => ({ id: `ev_${id}`, kind: 'workspace', source: 'package.json', summary: '内部依据', confidence: 'high' })),
        recommendedNextAction: 'final_answer',
      }, trace: {
        command: 'fixture', cwd: root, stdout: '', stderr: '', exitCode: 0,
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      } };
    },
  }, { model: {
    async complete(messages) {
      const system = messages[0].content;
      const input = JSON.parse(messages[1].content);
      calls.push(input);
      if (system.includes('运营答复独立审核 Agent')) {
        return JSON.stringify(options.audit?.(input) ?? {
          accepted: true, reviewedIds: input.blocks.map(({ id }) => id), sqlDelivery: input.sqlDelivery,
        });
      }
      if (system.includes('运营答复文案 Agent')) {
        return JSON.stringify(options.draft?.(input) ?? {
          customer: input.rewrite
            ? [{ text: `立即生效。${EXCEPTION}`, sources: ['previous_reply'] }]
            : [{ text: DIRECT, sources: ['primary'] }, { text: EXCEPTION, sources: ['exception'] }],
        });
      }
      if (input.previousOperationsReply && options.rephrase && input.userMessage !== '改完马上生效吗？') {
        return JSON.stringify({ action: 'rephrase_previous', sourceMessageId: input.previousOperationsReply.id, style: 'plainer' });
      }
      return '{"action":"dispatch"}';
    },
  } });
  const ask = (message, caseId) => runtime.handleUserMessage({ message, caseId, workspaceId: config.workspaces[0].id, persona: 'operations' });
  return { ask, diagnoses: () => diagnoses, calls, store };
}

test('正式回合保存可复制的客户正文，保留例外并另存依据', async (t) => {
  const { ask, store } = fixture(t);
  const response = await ask('改完马上生效吗？');
  const reloaded = store.loadCase(response.caseSession.id);
  const message = serializeSession(reloaded).messages.at(-1);
  assert.equal(message.operationsAnswer?.customerReply, `${DIRECT}\n\n${EXCEPTION}`);
  assert.match(message.operationsAnswer?.basis.join(' ') ?? '', /register_protective/);
  assert.doesNotMatch(message.operationsAnswer.customerReply, /register_protective/);
  assert.equal(response.decision, 'final');
});

test('审核未知事实或漏掉前提时回退，即使原来的证据审核通过', async (t) => {
  const { ask, calls } = fixture(t, {
    draft: () => ({ customer: [{ text: '保存后立即生效，所有旧的注册限制都清空。', sources: ['primary'] }] }),
    audit: () => ({ accepted: false, reviewedIds: [] }),
  });
  const response = await ask('改完马上生效吗？');
  assert.ok(calls.some(({ blocks }) => blocks?.length));
  assert.equal(response.caseSession.messages.at(-1).operationsAnswer, undefined);
  assert.doesNotMatch(response.assistantMessage, /所有旧的注册限制都清空/);
  assert.match(response.assistantMessage, /立即按新等级生效/);
});

test('后段说明版本也不能补救首段泛化适用范围', async (t) => {
  const { ask } = fixture(t, {
    claims: [
      claim('scope', 'primary_answer', '在当前 PHP 版代码中，班级添加课程未发现固定的数量上限。'),
      claim('plans', 'primary_answer', 'PHP 版每门课程最多可添加 10 个教学计划，含默认计划。', { type: 'fact' }),
    ],
    draft: () => ({ customer: [
      { text: '一个班级添加的课程没有固定上限。', sources: ['scope'] },
      { text: 'PHP 版每门课程最多可以添加 10 个教学计划，含默认计划。', sources: ['plans'] },
    ] }),
  });
  const response = await ask('班级能加多少门课，课程能加几个计划？');
  assert.equal(response.caseSession.messages.at(-1).operationsAnswer, undefined);
  assert.match(response.assistantMessage, /当前 PHP 版/);
});

test('已核对版本的推断在可复制正文中保留初步判断', async (t) => {
  const { ask } = fixture(t, {
    claims: [claim('scope', 'primary_answer', '在当前 PHP 版代码中，班级添加课程未发现固定的数量上限。')],
    draft: () => ({ customer: [{ text: '按当前 PHP 版，班级添加课程未发现固定上限。', sources: ['scope'] }] }),
  });
  const response = await ask('班级能加多少门课？');
  const answer = response.caseSession.messages.at(-1).operationsAnswer;
  assert.match(answer?.customerReply ?? '', /^初步判断：按当前 PHP 版/);
});

test('复核同意也不能把可能的触发路径写成现场确定原因', async (t) => {
  const { ask } = fixture(t, {
    claims: [claim('cause', 'primary_answer', '识别处理可能完成，而页面等待超时可能触发失败提示。')],
    draft: () => ({ customer: [{ text: '这次失败正是页面等待超时导致。', sources: ['cause'] }] }),
  });
  const response = await ask('为什么提示失败，后台却显示成功？');
  assert.equal(response.caseSession.messages.at(-1).operationsAnswer, undefined);
  assert.match(response.assistantMessage, /可能触发失败提示/);
});

test('建议会改变业务数据时，来源的只读标签不足以让运营待办通过', async (t) => {
  const setup = fixture(t, {
    claims: [
      claim('primary', 'primary_answer', '同一个课程最多可建 10 个教学计划。'),
      claim('write', 'next_action', '在客户课程下连续新建教学计划。', { actionSafety: 'read_only' }),
    ],
    draft: () => ({
      customer: [{ text: '同一个课程最多可建 10 个教学计划。', sources: ['primary'] }],
      note: { text: '在客户课程下连续新建教学计划。', sources: ['write'] },
    }),
  });
  const response = await setup.ask('一个课程最多几个教学计划？');
  assert.doesNotMatch(response.assistantMessage, /连续新建/);
  assert.equal(response.caseSession.messages.at(-1).operationsAnswer, undefined);
});

test('纯表达追问复用原答复，新业务条件即使被预检误判也重新排查', async (t) => {
  const setup = fixture(t, {
    rephrase: true,
    audit: (input) => ({ accepted: !input.rewrite?.request.includes('24.4.1'), reviewedIds: input.blocks.map(({ id }) => id) }),
  });
  const first = await setup.ask('改完马上生效吗？');
  const revised = await setup.ask('讲人话', first.caseSession.id);
  assert.equal(setup.diagnoses(), 1);
  assert.match(revised.caseSession.messages.at(-1).operationsAnswer?.customerReply ?? '', /^立即生效。/);
  assert.equal(revised.caseSession.runs.length, 1);
  await setup.ask('说简单点，24.4.1 也一样吗？', first.caseSession.id);
  assert.equal(setup.diagnoses(), 2);
});

test('交付只读 SQL 时运行查询保持独立，历史记录与 SQL 使用占位符', async (t) => {
  const sampleName = '虚构甲';
  const sampleMobile = '13900000491';
  const setup = fixture(t, {
    claims: [
      claim('primary', 'primary_answer', '先核对账号是否存在，再确认后台是否将它排除。'),
      claim('query', 'next_action', `核对账号\n\nSELECT id FROM user WHERE nickname = '${sampleName}' AND verifiedMobile = '${sampleMobile}';`, { actionSafety: 'read_only' }),
      claim('unsafe-query', 'next_action', 'SELECT id FROM user INTO OUTFILE \'/tmp/users.csv\';', { actionSafety: 'read_only' }),
    ],
    draft: (input) => ({
      customer: [{ text: '先确认账号是否存在，再核对后台筛选条件。', sources: ['primary'] }],
      queries: input.queries.map(({ id }) => ({ id, explanation: '有结果就表示账号存在。' })),
      sqlDelivery: 'attached',
    }),
  });
  const response = await setup.ask(`请给可执行查询\n${sampleName}\t${sampleMobile}`);
  const view = serializeSession(response.caseSession).messages.at(-1).operationsAnswer;
  assert.equal(view?.queries?.length, 1);
  assert.match(view.queries[0].sql, /SELECT id FROM user WHERE nickname = '\[姓名\d*\]' AND verifiedMobile = '\[手机号\d*\]';/);
  assert.doesNotMatch(view.customerReply, /SELECT|姓名|手机号/);
  assert.doesNotMatch(JSON.stringify(serializeSession(response.caseSession)), new RegExp(`${sampleName}|${sampleMobile}`));
});

test('只有 SQL 概述时不能标成已交付', async (t) => {
  const setup = fixture(t, {
    claims: [claim('primary', 'primary_answer', '可以先查账号是否存在于用户表。')],
    draft: () => ({
      customer: [{ text: '已准备好 SQL，可以在用户表执行。', sources: ['primary'] }],
      sqlDelivery: 'attached',
    }),
  });
  const response = await setup.ask('能把 SQL 发给客户吗？');
  assert.equal(response.caseSession.messages.at(-1).operationsAnswer, undefined);
  assert.doesNotMatch(response.assistantMessage, /已准备好 SQL/);
});

test('SQL 回合的回退保留已核实信息并明确查询未交付', async (t) => {
  const { ask } = fixture(t, {
    claims: [
      claim('fact', 'primary_answer', '学员管理按账号昵称检索。', { type: 'fact' }),
      claim('delivery', 'supporting_context', '已直接把名单写进 SQL，以下 SQL 可以交给客户。', { type: 'fact' }),
    ],
    draft: () => { throw new Error('model_timeout'); },
  });
  const response = await ask('请用这份名单给我排查 SQL');
  assert.equal(response.caseSession.messages.at(-1).operationsAnswer, undefined);
  assert.match(response.assistantMessage, /本轮未附可执行 SQL/);
  assert.match(response.assistantMessage, /学员管理按账号昵称检索/);
  assert.doesNotMatch(response.assistantMessage, /已直接把名单写进|以下 SQL/);
});

test('SQL 分组为空时，模型标记未请求也不能隐藏实际未附查询', async (t) => {
  const { ask } = fixture(t, {
    claims: [claim('primary', 'primary_answer', '可先核对账号是否已登记。', { type: 'fact' })],
    draft: () => ({
      customer: [{ text: '可先核对账号是否已登记。', sources: ['primary'] }],
      sqlDelivery: 'not_requested',
    }),
  });
  const response = await ask('请给我可执行的排查 SQL');
  const answer = response.caseSession.messages.at(-1).operationsAnswer;
  assert.match(answer?.operationsNote ?? '', /本轮未附可执行 SQL/);
  assert.equal(answer.queries, undefined);
});

test('逐步判读归到已选查询，客户正文只复制排查结论', async (t) => {
  const { ask, calls } = fixture(t, {
    claims: [
      claim('primary', 'primary_answer', '先核对账号是否存在。', { type: 'fact' }),
      claim('lookup', 'next_action', '核对账号。\nSELECT id FROM user WHERE nickname = \'[昵称]\';\n无结果时可核对昵称。', { actionSafety: 'read_only' }),
    ],
    draft: () => ({
      customer: [
        { text: '先核对账号是否存在。', sources: ['primary'] },
        { text: '无结果时可核对昵称。', sources: ['primary', 'lookup'] },
      ],
      queries: [{ id: 'lookup', explanation: '核对账号。' }],
      sqlDelivery: 'attached',
    }),
  });
  const response = await ask('请给完整的查询 SQL 和每一步的判读方法');
  const answer = response.caseSession.messages.at(-1).operationsAnswer;
  assert.equal(answer?.customerReply, '先核对账号是否存在。');
  assert.deepEqual(answer.queries, [{ sql: "SELECT id FROM user WHERE nickname = '[昵称]';", explanation: '核对账号。\n\n无结果时可核对昵称。' }]);
  const review = calls.find(({ blocks }) => blocks);
  const reviewedQuery = review.blocks.find(({ area }) => area === 'query');
  assert.match(reviewedQuery.text, /无结果时可核对昵称/);
  assert.deepEqual(reviewedQuery.sources, ['lookup', 'primary']);
});

test('旧记录中的敏感值不会从摘要、消息正文或诊断材料返回页面', () => {
  const raw = { id: 'case_test', logs: [], runs: [], title: '学员虚构乙', messages: [
    { id: 'msg_1', role: 'user', body: '名单\n虚构乙　　13900000492' },
    { id: 'msg_2', role: 'helper', body: "SELECT id FROM user WHERE nickname = '虚构乙' AND verifiedMobile = '13900000492';" },
  ] };
  const original = JSON.stringify(raw);
  assert.doesNotMatch(JSON.stringify([sessionSummary(raw), serializeSession(raw)]), /虚构乙|13900000492/);
  assert.equal(JSON.stringify(raw), original);
});

test('追问完整排查步骤时，回退不会沿用旧主答的已交付说法', async (t) => {
  const { ask } = fixture(t, {
    claims: [claim('primary', 'primary_answer', '已附上完整 SQL，可以直接发给客户。', { type: 'fact' })],
    draft: () => { throw new Error('model_timeout'); },
  });
  const response = await ask('把刚才的完整排查步骤发给我');
  assert.equal(response.caseSession.messages.at(-1).operationsAnswer, undefined);
  assert.doesNotMatch(response.assistantMessage, /已附上完整 SQL|已附上完整查询/);
  assert.match(response.assistantMessage, /本轮未附可执行 SQL/);
});

test('unavailable 答复的折叠依据不宣称查询可以执行', async (t) => {
  const setup = fixture(t, {
    claims: [
      claim('fact', 'primary_answer', '学员管理按账号昵称检索。', { type: 'fact' }),
      claim('delivery', 'supporting_context', '已直接把名单写进 SQL，以下 SQL 可以交给客户。', { type: 'fact' }),
    ],
    draft: () => ({
      customer: [{ text: '学员管理按账号昵称检索。', sources: ['fact'] }],
      sqlDelivery: 'unavailable',
    }),
  });
  const response = await setup.ask('请用这份名单给我排查 SQL');
  const answer = response.caseSession.messages.at(-1).operationsAnswer;
  assert.equal(answer?.operationsNote, '本轮未附可执行 SQL。');
  assert.equal(answer?.basis?.length, 1);
  assert.doesNotMatch(answer?.basis?.join(' ') ?? '', /SQL|名单/);
});

test('前文出现版本名不能为后段无关判断放行扩大适用范围', async (t) => {
  const setup = fixture(t, {
    claims: [
      claim('login', 'primary_answer', 'PHP 版的登录统计在管理后台。', { type: 'fact' }),
      claim('scope', 'primary_answer', '当前 PHP 版代码中，班级添加课程未发现固定上限。'),
    ],
    draft: () => ({ customer: [
      { text: 'PHP 版的登录统计在管理后台。', sources: ['login'] },
      { text: '所有版本的班级都没有固定课程数上限。', sources: ['scope'] },
    ] }),
  });
  const response = await setup.ask('登录统计在哪里，班级能加多少门课？');
  assert.equal(response.caseSession.messages.at(-1).operationsAnswer, undefined);
  assert.doesNotMatch(response.assistantMessage, /所有版本/);
});

test('只交付部分查询时拒绝已附两组的草稿，明确缺项后才能进入复制正文', async (t) => {
  const setup = fixture(t, {
    claims: [
      claim('primary', 'primary_answer', '先查账号，再查登录记录。', { type: 'fact' }),
      claim('accounts', 'next_action', "查账号。\nSELECT id FROM user WHERE nickname = '[昵称]';", { actionSafety: 'read_only' }),
      claim('logins', 'next_action', "查登录记录。\nSELECT id FROM login_log WHERE user_id = [用户ID];", { actionSafety: 'read_only' }),
    ],
    draft: () => ({
      customer: [{ text: '已附上两组完整的 SQL，先查账号，再查登录记录。', sources: ['primary'] }],
      queries: [{ id: 'accounts', explanation: '查账号。' }],
      sqlDelivery: 'attached',
    }),
    audit: () => ({ accepted: true, reviewedIds: ['customer:1', 'query:accounts'], sqlDelivery: 'attached' }),
  });
  const response = await setup.ask('请把账号和登录记录两组完整的 SQL 都发我');
  const answer = response.caseSession.messages.at(-1).operationsAnswer;
  assert.equal(answer, undefined);
  assert.doesNotMatch(response.assistantMessage, /已附上两组完整/);
  assert.match(response.assistantMessage, /本轮未附可执行 SQL/);
});

test('部分交付且未附查询时，会话保持部分结果，不进入已有结论', async (t) => {
  const setup = fixture(t, {
    claims: [
      claim('primary', 'primary_answer', '先查账号，再查登录记录。', { type: 'fact' }),
      claim('accounts', 'next_action', "查账号。\nSELECT id FROM user WHERE nickname = '[昵称]';", { actionSafety: 'read_only' }),
      claim('logins', 'next_action', "查登录记录。\nSELECT id FROM login_log WHERE user_id = [用户ID];", { actionSafety: 'read_only' }),
    ],
    draft: () => ({
      customer: [{ text: '先查账号，再查登录记录。', sources: ['primary'] }],
      sqlDelivery: 'not_requested',
    }),
  });
  const response = await setup.ask('请把账号和登录记录两组完整的 SQL 都发我');
  assert.equal(response.caseSession.messages.at(-1).operationsAnswer, undefined);
  assert.equal(response.caseSession.status, 'partial');
});

test('独立复核能看到实际查询，客户正文和查询分别复核', async (t) => {
  const setup = fixture(t, {
    claims: [
      claim('primary', 'primary_answer', '先核对账号是否存在。', { type: 'fact' }),
      claim('lookup', 'next_action', "核对账号。\nSELECT id FROM user WHERE nickname = '[昵称]';", { actionSafety: 'read_only' }),
    ],
    draft: () => ({
      customer: [{ text: '先核对账号是否存在。', sources: ['primary'] }],
      queries: [{ id: 'lookup', explanation: '核对账号。' }],
      sqlDelivery: 'attached',
    }),
  });
  await setup.ask('请给可执行的查询 SQL');
  const review = setup.calls.find(({ blocks }) => blocks);
  assert.match(review.queries[0].sql, /SELECT id FROM user WHERE nickname/);
});

test('概念性 SQL 问题没有附件时仍可形成结论', async (t) => {
  const { ask } = fixture(t, {
    claims: [claim('primary', 'primary_answer', '这条报错表示字段名拼写不匹配。', { type: 'fact' })],
    draft: () => ({
      customer: [{ text: '这条报错表示字段名拼写不匹配。', sources: ['primary'] }],
      sqlDelivery: 'not_requested',
    }),
  });
  const response = await ask('这条 SQL 报错是什么意思');
  const answer = response.caseSession.messages.at(-1).operationsAnswer;
  assert.equal(answer?.outcome, 'final');
  assert.equal(response.caseSession.status, 'concluded');
  assert.match(answer?.operationsNote ?? '', /本轮未附可执行 SQL/);
});

test('回退路径只在用户索要完整查询时保持部分结果', async (t) => {
  const setup = fixture(t, {
    claims: [claim('primary', 'primary_answer', '这条报错表示字段名拼写不匹配。', { type: 'fact' })],
    draft: () => { throw new Error('model_timeout'); },
  });
  const response = await setup.ask('这条 SQL 报错是什么意思');
  assert.equal(response.caseSession.status, 'concluded');
  assert.doesNotMatch(response.assistantMessage, /已附上完整 SQL/);
});
