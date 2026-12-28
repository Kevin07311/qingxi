<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { consultationCategoryLabels, consultationStatusLabels, type ConsultationItem, type ConsultationStatus } from '../shared/v2';
import { ApiError, call } from './api';

const props = defineProps<{ generation: number }>();
const emit = defineEmits<{ error: [cause: unknown] }>();
const items = ref<ConsultationItem[]>([]);
const drafts = ref<Record<string, { status: ConsultationStatus; note: string }>>({});
const filter = ref<ConsultationStatus | ''>('');
const filtered = computed(() => items.value.filter(row => !filter.value || row.status === filter.value));
const loading = ref(false);
const busy = ref(false);
const error = ref('');
const message = ref('');
let active = true;
let pending: { key: string; id: string } | undefined;
const format = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
function failed(cause: unknown) {
  error.value = cause instanceof Error ? cause.message : '操作暂未完成';
  if (cause instanceof ApiError && cause.status === 401) emit('error', cause);
}
async function load() {
  if (loading.value || busy.value) return;
  loading.value = true;
  error.value = '';
  message.value = '';
  try {
    const data = await call<{ items: ConsultationItem[] }>('/organizer/consultations');
    if (!active) return;
    items.value = data.items;
    drafts.value = Object.fromEntries(data.items.map(item => [item.id, { status: item.status, note: item.organizer_note }]));
  } catch (cause) { if (active) failed(cause); }
  finally { loading.value = false; }
}
async function save(item: ConsultationItem, draft: { status: ConsultationStatus; note: string }) {
  if (busy.value || loading.value || draft.status === 'received') return;
  busy.value = true;
  error.value = '';
  message.value = '';
  const payload = { generation: props.generation, expectedVersion: item.version, status: draft.status, note: draft.note.trim() };
  const key = JSON.stringify([item.id, payload]);
  if (pending?.key !== key) pending = { key, id: crypto.randomUUID() };
  try {
    const data = await call<{ item: ConsultationItem }>('/organizer/consultations/' + item.id, { ...payload, requestId: pending.id });
    if (!active) return;
    Object.assign(item, data.item);
    draft.note = item.organizer_note;
    draft.status = item.status;
    pending = undefined;
    message.value = item.code + ' 已保存。';
  } catch (cause) { if (active) failed(cause); }
  finally { busy.value = false; }
}
onMounted(load);
onBeforeUnmount(() => { active = false; });
</script>

<template>
  <section class="review-section" aria-labelledby="consult-inbox-title">
    <h2 id="consult-inbox-title">咨询与报修</h2>
    <div class="record-filters inbox-filters">
      <label>状态<select v-model="filter"><option value="">全部留言</option><option v-for="(name, state) in consultationStatusLabels" :key="state" :value="state">{{ name }}</option></select></label>
      <button type="button" class="ghost" :disabled="loading || busy" @click="load">刷新留言</button>
    </div>
    <p v-if="loading" role="status">正在读取留言…</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="message" class="success" role="status">{{ message }}</p>
    <p v-if="!loading && !error && !filtered.length" class="muted">暂无符合条件的留言。</p>
    <ul class="v2-records">
      <li v-for="item in filtered" :key="item.id">
        <div class="record-caption"><span class="state">{{ consultationCategoryLabels[item.category] }}</span><span class="state">{{ consultationStatusLabels[item.status] }}</span><small>{{ format.format(new Date(item.created_at)) }}（北京时间）</small></div>
        <h3>{{ item.code }}</h3><p v-if="item.site_name">{{ item.site_name }}<span v-if="item.work_order_id"> · <RouterLink :to="'/work-orders/' + item.work_order_id">{{ item.order_code }}</RouterLink></span></p><p class="inbox-message">{{ item.message }}</p>
        <form v-if="drafts[item.id]" class="form-stack" @submit.prevent="save(item, drafts[item.id]!)">
          <label>处理状态<select v-model="drafts[item.id]!.status" :disabled="busy || loading"><option v-if="item.status === 'received'" value="received" disabled>待处理</option><option v-if="item.status !== 'resolved'" value="accepted">已受理</option><option value="resolved">已处理</option></select></label>
          <label>处理意见<textarea v-model="drafts[item.id]!.note" rows="2" maxlength="2000" :disabled="busy || loading"></textarea></label>
          <button class="ghost" :disabled="busy || loading || drafts[item.id]!.status === 'received' || (drafts[item.id]!.status === item.status && drafts[item.id]!.note.trim() === item.organizer_note)">保存处理结果</button>
        </form>
      </li>
    </ul>
  </section>
</template>
