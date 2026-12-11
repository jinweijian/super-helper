import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import ChatPanel from './ChatPanel.vue';
import SessionSidebar from './SessionSidebar.vue';

describe('会话能力对齐', () => {
  it('运营正文和查询分别进入剪贴板，判断依据初始折叠', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const oldClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const customerReply = '保存后立即生效。\n\n原有次数仍然有效。';
      const sql = "SELECT id FROM user WHERE nickname = '[姓名]';";
      const wrapper = mount(ChatPanel, { props: { sending: false, session: {
        id: 'case_demo', title: '答复复制', status: 'concluded', runs: [],
        messages: [{ id: 'msg_1', role: 'helper', body: '兼容文本', operationsAnswer: {
          customerReply, outcome: 'final', operationsNote: '先查看后台设置。',
          basis: ['内部配置字段只用于判断依据。'], queries: [{ sql, explanation: '查看账号是否存在。' }],
        } }],
      } } });
      const click = async (label: string) => wrapper.findAll('button').find(button => button.text() === label)!.trigger('click');
      expect(wrapper.get('details').attributes('open')).toBeUndefined();
      await click('复制回复');
      await click('复制 SQL');
      expect(writeText.mock.calls).toEqual([[customerReply], [sql]]);
      expect(wrapper.text()).not.toContain('兼容文本');
    } finally {
      if (oldClipboard) Object.defineProperty(navigator, 'clipboard', oldClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('处理中筛选包含 queued、ready_for_diagnosis 和 diagnosing', async () => {
    const sessions = ['queued', 'ready_for_diagnosis', 'diagnosing', 'concluded'].map((status) => ({ id: status, title: status, status, messages: [], runs: [] }));
    const wrapper = mount(SessionSidebar, { props: { sessions } });
    await wrapper.get('[data-filter="active"]').trigger('click');
    expect(wrapper.findAll('.session-item')).toHaveLength(3);
  });

  it('归档或上下文不可用时禁用输入并说明原因', async () => {
    const wrapper = mount(ChatPanel, { props: { session: { id: 'case_1', title: '归档', status: 'concluded', archivedAt: 'now', messages: [], runs: [] }, sending: false } });
    expect(wrapper.get('textarea').attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('已归档');
    await wrapper.setProps({ session: { id: 'case_2', title: '满额', status: 'collecting_input', messages: [], runs: [], contextUsage: { available: false, percent: 100, estimatedTokens: 100, limitTokens: 100 } } });
    expect(wrapper.get('textarea').attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('上下文窗口已满');
  });
});
