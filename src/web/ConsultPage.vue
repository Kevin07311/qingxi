<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { consultationCategoryLabels, consultationStatusLabels, type ConsultationCategory, type ConsultationProgress, type ConsultationReceipt, type HistoryData } from '../shared/v2';
import { ApiError, call } from './api';

const props = defineProps<{ generation: number }>();
const emit = defineEmits<{ error: [cause: unknown] }>();
const route = useRoute();
const category = ref<ConsultationCategory>('business');
watch(() => route.query.category, value => {
  category.value = value === 'fault' ? 'fault' : 'business';
}, { immediate: true });
const message = ref('');
const siteId = ref('');
const orderId = ref('');
const context = ref<HistoryData>();
const loading = ref(false);
const busy = ref(false);
const error = ref('');
const contextError = ref('');
const receipt = ref<ConsultationReceipt>();
const lookupCode = ref('');
const progress = ref<ConsultationProgress>();
const progressBusy = ref(false);
const progressError = ref('');
let active = true;
let lookupAttempt = 0;
let pending: { key: string; id: string } | undefined;
const storageKey = 'qingxi-consult-request-' + props.generation;
const receiptStorageKey = 'qingxi-consult-receipt-' + props.generation;
const format = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
function fail(cause: unknown) {
  if (cause instanceof ApiError && cause.status === 401) emit('error', cause);
  return cause instanceof Error ? cause.message : '操作暂未完成';
}
function validateSelection(data: HistoryData) {
  if (siteId.value && !data.sites.some(site => site.id === siteId.value)) siteId.value = '';
  if (orderId.value && !data.orders.some(order => order.id === orderId.value && order.site_id === siteId.value && order.execution_state !== 'voided')) orderId.value = '';
}
watch(() => [route.query.site, route.query.order], ([site, order]) => {
  siteId.value = typeof site === 'string' ? site : '';
  orderId.value = typeof order === 'string' ? order : '';
  if (context.value) validateSelection(context.value);
  else if (siteId.value || orderId.value) void loadContext();
}, { immediate: true });
async function loadContext() {
  if (loading.value || context.value) return;
  loading.value = true;
  contextError.value = '';
  try {
    const data = await call<HistoryData>('/client/history');
    if (!active) return;
    context.value = data;
    validateSelection(context.value);
  } catch (cause) { if (active) contextError.value = fail(cause); }
  finally { loading.value = false; }
}
function clearProgress() {
  ++lookupAttempt;
  progressBusy.value = false;
  progressError.value = '';
  progress.value = undefined;
}
async function lookupProgress() {
  const code = lookupCode.value.trim().toUpperCase();
  if (progressBusy.value || !code) return;
  const attempt = ++lookupAttempt;
  lookupCode.value = code;
  progressBusy.value = true;
  progressError.value = '';
  progress.value = undefined;
  try {
    const result = await call<{ item: ConsultationProgress }>('/consultations/' + encodeURIComponent(code));
    if (!active || attempt !== lookupAttempt) return;
    progress.value = result.item;
    try { sessionStorage.setItem(receiptStorageKey, code); } catch { /* Manual entry remains available. */ }
  } catch (cause) {
    if (!active || attempt !== lookupAttempt) return;
    progressError.value = fail(cause);
  } finally { if (attempt === lookupAttempt) progressBusy.value = false; }
}
async function submit() {
  if (busy.value || loading.value) return;
  if (message.value.trim().length < 2) { error.value = '请填写至少两个字的问题描述。'; return; }
  busy.value = true;
  error.value = '';
  const payload = { generation: props.generation, category: category.value, message: message.value.trim(), siteId: siteId.value || null, workOrderId: orderId.value || null };
  try {
    // Persist only a fingerprint and request ID so a retry after reloading has the same receipt.
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(payload)));
    const key = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    if (pending?.key !== key) {
      try { pending = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') ?? undefined; } catch { /* Storage can be unavailable. */ }
      if (pending?.key !== key) pending = { key, id: crypto.randomUUID() };
    }
    try { sessionStorage.setItem(storageKey, JSON.stringify(pending)); } catch { /* Keep the ID in memory. */ }
    const result = await call<{ receipt: ConsultationReceipt }>('/consultations', { ...payload, requestId: pending.id });
    if (!active) return;
    receipt.value = result.receipt;
    clearProgress();
    lookupCode.value = result.receipt.code;
    message.value = '';
    pending = undefined;
    try {
      sessionStorage.setItem(receiptStorageKey, result.receipt.code);
      sessionStorage.removeItem(storageKey);
    } catch { /* Storage can be unavailable. */ }
    await lookupProgress();
  } catch (cause) { if (active) error.value = fail(cause); }
  finally { busy.value = false; }
}
onMounted(() => {
  try { lookupCode.value = sessionStorage.getItem(receiptStorageKey) ?? ''; } catch { /* Manual entry remains available. */ }
  if (lookupCode.value) void lookupProgress();
});
onBeforeUnmount(() => { active = false; });
</script>

<template>
  <section class="panel consult-page">
    <h1>在线咨询</h1>
    <p class="muted">提交业务咨询或故障报修，由本场次组织者处理。请勿填写个人联系方式。</p>
    <div v-if="receipt" class="success" role="status">
      <strong>留言已提交</strong><p>受理编号 <strong>{{ receipt.code }}</strong></p>
      <button type="button" class="ghost" @click="receipt = undefined">提交另一条留言</button>
    </div>
    <form v-else class="form-stack" @submit.prevent="submit">
      <label>留言类型<select v-model="category" :disabled="busy"><option v-for="(name, value) in consultationCategoryLabels" :key="value" :value="value">{{ name }}</option></select></label>
      <button v-if="!context && !loading" type="button" class="ghost" :disabled="busy" @click="loadContext">关联门店或工单（选填）</button>
      <p v-if="loading" role="status">正在读取可关联门店…</p>
      <p v-if="contextError" class="error" role="alert">{{ contextError }}</p>
      <div v-if="context" class="record-filters">
        <label>关联门店<select v-model="siteId" :disabled="busy" @change="orderId = ''"><option value="">不关联门店</option><option v-for="row in context.sites" :key="row.id" :value="row.id">{{ row.name }}</option></select></label>
        <label v-if="siteId">关联工单<select v-model="orderId" :disabled="busy"><option value="">不关联工单</option><option v-for="row in context.orders.filter(item => item.site_id === siteId && item.execution_state !== 'voided')" :key="row.id" :value="row.id">{{ row.code }}</option></select></label>
      </div>
      <label>问题描述<textarea v-model="message" rows="5" maxlength="2000" minlength="2" required :disabled="busy" placeholder="请简要说明需要咨询的问题或遇到的故障"></textarea></label>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="primary" :disabled="busy || loading || Boolean(contextError && (siteId || orderId))">{{ busy ? '正在提交…' : '提交留言' }}</button>
    </form>
    <div class="consult-progress">
      <h2>受理进度查询</h2>
      <p class="muted">输入受理编号，查询当前场次内的处理状态和答复。</p>
      <form class="form-stack" @submit.prevent="lookupProgress">
        <label>受理编号<input v-model="lookupCode" maxlength="64" required autocomplete="off" placeholder="DEMO-CNS-…" @input="clearProgress"></label>
        <button class="ghost" :disabled="progressBusy || !lookupCode.trim()">{{ progressBusy ? '正在查询…' : '查询处理进度' }}</button>
      </form>
      <p v-if="progressError" class="error" role="alert">{{ progressError }}</p>
      <div v-if="progress" class="record-card consult-progress-card">
        <strong>{{ consultationStatusLabels[progress.status] }}</strong>
        <p>受理编号 {{ progress.code }}</p>
        <p>提交时间 {{ format.format(new Date(progress.created_at)) }}（北京时间）</p>
        <p>处理意见：{{ progress.organizer_note || '组织者尚未填写处理意见。' }}</p>
        <p class="muted">更新时间 {{ format.format(new Date(progress.updated_at)) }}（北京时间）</p>
        <button type="button" class="ghost" :disabled="progressBusy" @click="lookupProgress">刷新状态</button>
      </div>
    </div>
  </section>
</template>
