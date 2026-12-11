<script setup lang="ts">
import { computed, ref } from 'vue';
import type { MessageDto } from '../shared/contracts';

const props = defineProps<{ answer: NonNullable<MessageDto['operationsAnswer']> }>();
const sql = computed(() => (props.answer.queries ?? []).map((query) => query.sql).join('\n\n'));
const notice = ref('');

async function copy(text: string, success: string) {
  try {
    await navigator.clipboard.writeText(text);
    notice.value = success;
  } catch {
    notice.value = '复制不可用，请选中文字后复制。';
  }
}
</script>

<template>
  <div class="operations-answer">
    <section class="customer-reply">
      <h3>给客户的回复</h3>
      <p class="customer-reply-text">{{ answer.customerReply }}</p>
      <button type="button" @click="copy(answer.customerReply, '已复制回复')">复制回复</button>
    </section>
    <section v-if="answer.operationsNote" class="operations-note">
      <h3>运营要做的事</h3>
      <p>{{ answer.operationsNote }}</p>
    </section>
    <section v-if="answer.queries?.length" class="operations-queries">
      <h3>排查 SQL</h3>
      <template v-for="(query, index) in answer.queries" :key="index">
        <p>{{ query.explanation }}</p>
        <pre><code>{{ query.sql }}</code></pre>
      </template>
      <button type="button" @click="copy(sql, '已复制 SQL')">复制 SQL</button>
    </section>
    <details v-if="answer.basis.length" class="operations-basis">
      <summary>查看判断依据</summary>
      <ul><li v-for="(item, index) in answer.basis" :key="index">{{ item }}</li></ul>
    </details>
    <div v-if="notice" class="copy-notice" role="status">{{ notice }}</div>
  </div>
</template>
