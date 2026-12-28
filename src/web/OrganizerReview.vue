<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { ApiError, call } from './api';
import { evaluationLabels, progressLabels, type OrganizerView, type ProgressItem, type FeedbackView, type SiteLedger, type ClientDashboard } from '../shared/client';
const props = defineProps<{ generation: number }>();
const emit = defineEmits<{ error: [cause: unknown] }>();
const review = ref<OrganizerView>();
const selections = ref<Record<string, string>>({});
const sites = ref<SiteLedger[]>([]);
const cycles = ref<Record<string, number>>({});
let pendingCycle: { generation: number; requestId: string; cycleDays: number; expectedCycleDays: number; siteId: string } | undefined;
const question = ref('作业证据、验收结论与交付流程是否清晰可用？');
const evaluation = ref<FeedbackView['evaluation']>('accepted');
const notes = ref('');
const error = ref('');
const message = ref('');
const busy = ref(false);
const loading = ref(false);
let attempt = 0;
let pendingProgress: { generation: number; requestId: string; step: string; state: string; expectedVersion: number } | undefined;
let pendingFeedback: { generation: number; requestId: string; item: string; evaluation: string; notes: string } | undefined;
function failed(cause: unknown) {
  error.value = cause instanceof Error ? cause.message : '操作未完成';
  if (cause instanceof ApiError && cause.status === 401) emit('error', cause);
}
async function load() {
  const current = ++attempt;
  error.value = ''; loading.value = true;
  try {
    const [result, dashboard] = await Promise.all([call<OrganizerView>('/organizer/review'), call<ClientDashboard>('/client/dashboard')]);
    if (current !== attempt) return;
    review.value = result;
    sites.value = dashboard.sites;
    cycles.value = Object.fromEntries(dashboard.sites.map(row => [row.id, row.cycle_days]));
    selections.value = Object.fromEntries(result.progress.map(row => [row.key, row.state]));
  } catch (cause) { if (current === attempt) failed(cause); }
  finally { if (current === attempt) loading.value = false; }
}
async function saveProgress(item: ProgressItem) {
  if (busy.value || loading.value) return;
  const state = selections.value[item.key]!;
  if (!pendingProgress || pendingProgress.step !== item.key || pendingProgress.state !== state || pendingProgress.expectedVersion !== item.version) {
    pendingProgress = { generation: props.generation, requestId: crypto.randomUUID(), step: item.key, state, expectedVersion: item.version };
  }
  busy.value = true; error.value = ''; message.value = '';
  const current = attempt;
  try {
    const result = await call<{ progress: ProgressItem[] }>('/organizer/progress', pendingProgress);
    if (current !== attempt || !review.value) return;
    review.value.progress = result.progress;
    pendingProgress = undefined;
    message.value = '演示进度已保存。';
  } catch (cause) { if (current === attempt) failed(cause); }
  finally { busy.value = false; }
}
async function saveCycle(site: SiteLedger) {
  if (busy.value || loading.value) return;
  const cycleDays = cycles.value[site.id]!;
  if (!pendingCycle || pendingCycle.siteId !== site.id || pendingCycle.cycleDays !== cycleDays || pendingCycle.expectedCycleDays !== site.cycle_days) {
    pendingCycle = { generation: props.generation, requestId: crypto.randomUUID(), cycleDays, expectedCycleDays: site.cycle_days, siteId: site.id };
  }
  const { siteId, ...payload } = pendingCycle;
  busy.value = true; error.value = ''; message.value = '';
  const current = attempt;
  try {
    await call('/organizer/sites/' + siteId + '/cycle', payload);
    if (current !== attempt) return;
    pendingCycle = undefined;
    await load();
    message.value = '点位周期已保存，到期提醒已重新计算。';
  } catch (cause) { if (current === attempt) failed(cause); }
  finally { busy.value = false; }
}
async function saveFeedback() {
  if (busy.value || loading.value) return;
  const content = { item: question.value.trim(), evaluation: evaluation.value, notes: notes.value.trim() };
  if (!pendingFeedback || pendingFeedback.item !== content.item || pendingFeedback.evaluation !== content.evaluation || pendingFeedback.notes !== content.notes) {
    pendingFeedback = { generation: props.generation, requestId: crypto.randomUUID(), ...content };
  }
  busy.value = true; error.value = ''; message.value = '';
  const current = attempt;
  try {
    const result = await call<{ record: FeedbackView }>('/organizer/feedback', pendingFeedback);
    if (current !== attempt || !review.value) return;
    if (!review.value.feedback.some(row => row.id === result.record.id)) review.value.feedback.unshift(result.record);
    pendingFeedback = undefined;
    notes.value = '';
    message.value = '反馈已保存，记录时业务日期与演示进度已留存。';
  } catch (cause) { if (current === attempt) failed(cause); }
  finally { busy.value = false; }
}
const actualTime = (value: string) => new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
onBeforeUnmount(() => { ++attempt; });
void load();
</script>

<template>
  <div class="review-section"><h2>演示进度</h2><p>按现场讲解情况登记各项进度。反馈会留存提交时的进度和业务日期。</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p><p v-if="message" class="success" role="status">{{ message }}</p>
    <button type="button" class="ghost" :disabled="busy || loading" @click="load">刷新进度与反馈</button>
    <p v-if="!review && !error" role="status">正在读取进度…</p>
    <template v-if="review">
      <div class="progress-grid"><form v-for="item in review.progress" :key="item.key" class="form-stack progress-item" @submit.prevent="saveProgress(item)"><label>{{ item.label }}<select v-model="selections[item.key]" :disabled="busy || loading"><option v-for="(name, state) in progressLabels" :key="state" :value="state">{{ name }}</option></select></label><small v-if="item.updated_at">{{ actualTime(item.updated_at) }}（北京时间）</small><button class="ghost" :disabled="busy || loading || selections[item.key] === item.state">保存进度</button></form></div>
      <h2>点位周期</h2><p>演示周期可设为 1–90 天。</p><div class="progress-grid"><form v-for="site in sites" :key="site.id" class="form-stack progress-item" @submit.prevent="saveCycle(site)"><label>{{ site.name }}<input v-model.number="cycles[site.id]" type="number" min="1" max="90" step="1" required :disabled="busy || loading"></label><button class="ghost" :disabled="busy || loading || cycles[site.id] === site.cycle_days">保存周期</button></form></div>
      <h2>评估反馈</h2><form class="form-stack" @submit.prevent="saveFeedback"><label>评估问题<input v-model="question" required maxlength="300" :disabled="busy || loading"></label><label>评价<select v-model="evaluation" :disabled="busy || loading"><option v-for="(name, value) in evaluationLabels" :key="value" :value="value">{{ name }}</option></select></label><label>说明<textarea v-model="notes" required maxlength="2000" rows="4" :disabled="busy || loading"></textarea></label><button class="primary" :disabled="busy || loading">{{ busy ? '正在保存…' : '保存反馈' }}</button></form>
      <div class="heading"><h2>已记录反馈 · {{ review.feedback.length }}</h2><a href="/api/organizer/feedback/export">导出本代反馈 JSON</a></div>
      <ul class="plain"><li v-for="item in review.feedback" :key="item.id"><strong>{{ item.item }}</strong><p>{{ evaluationLabels[item.evaluation] }} · {{ item.notes }}</p><p>实际记录 {{ actualTime(item.created_at) }}（北京时间） · 记录时业务日期 {{ item.context.businessDate ?? '历史记录未留存' }}</p><p v-if="item.context.progress">{{ item.context.progress.map(row => row.label + ' ' + progressLabels[row.state]).join(' / ') }}</p></li></ul>
    </template>
  </div>
</template>
