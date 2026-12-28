<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, watch } from 'vue';
import type { PostingRecord } from '../shared/domain';
import { labels } from '../shared/domain';
import { ApiError, assetUrl, call } from './api';
// readonly：匿名门店码访客只查看张贴记录、照片和档案下载，不显示回传表单。
const props = defineProps<{ reportId: string; expectedVersion: number; jobs: Array<{ kind: string; status: string; name: string }>; readonly?: boolean }>();
const emit = defineEmits<{ refresh: [] }>();
interface DeliveryData {
  report: { code: string; version: number; planned_location: string; status: string };
  records: PostingRecord[];
  photos: Array<{ id: string; supplement_id: string | null; source: string; recorder: string; received_at: string }>;
}
const data = ref<DeliveryData>();
const busy = ref(false);
const error = ref('');
const message = ref('');
const file = ref<File>();
const selected = ref<string[]>([]);
const form = reactive({ state: 'posted', location: '', recorder: '', explanation: '' });
const ready = computed(() => props.jobs.length === 3 && props.jobs.every(job => job.status === 'succeeded') && data.value?.report.status === 'issued');
const latest = computed(() => data.value?.records.at(-1));
const actualTime = (value: string) => new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
let requestSerial = 0;
async function load() {
  const serial = ++requestSerial;
  try {
    const result = await call<DeliveryData>('/reports/' + props.reportId + '/delivery');
    if (serial !== requestSerial) return;
    data.value = result;
    if (!form.location) form.location = result.report.planned_location;
    selected.value = selected.value.filter(id => result.photos.some(photo => photo.id === id && !photo.supplement_id));
  } catch (cause) { if (serial === requestSerial) error.value = cause instanceof Error ? cause.message : '读取交付记录失败'; }
}
watch(() => [props.reportId, props.expectedVersion], () => { void load(); }, { immediate: true });
const poll = setInterval(() => { if (props.jobs.some(job => ['queued', 'running'].includes(job.status))) emit('refresh'); }, 4000);
onUnmounted(() => { clearInterval(poll); requestSerial++; });
async function save() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await call('/reports/' + props.reportId + '/posting', { ...form, photoIds: selected.value, requestId: crypto.randomUUID(), expectedVersion: props.expectedVersion });
    selected.value = [];
    message.value = '张贴归档补充记录已保存。';
    await load();
    emit('refresh');
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '保存失败，请重试';
    if (cause instanceof ApiError && cause.status === 409) emit('refresh');
  }
  finally { busy.value = false; }
}
async function upload() {
  if (!file.value || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const query = new URLSearchParams({ requestId: crypto.randomUUID(), expectedVersion: String(props.expectedVersion), recorder: form.recorder });
    const response = await fetch('/api/reports/' + props.reportId + '/posting-photos?' + query, { method: 'POST', headers: { 'Content-Type': file.value.type, 'X-Qingxi-Request': '1' }, body: file.value });
    const result = await response.json() as { id: string; message?: string };
    if (!response.ok) throw new ApiError(response.status, result.message ?? '照片回传失败');
    selected.value.push(result.id);
    file.value = undefined;
    message.value = '照片已回传，请保存补充记录完成关联。';
    await load();
    emit('refresh');
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '照片回传失败';
    if (cause instanceof ApiError && cause.status === 409) emit('refresh');
  }
  finally { busy.value = false; }
}
async function retry(kind: string) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await call('/reports/' + props.reportId + '/retry', { kind, requestId: crypto.randomUUID(), expectedVersion: props.expectedVersion });
    message.value = '文档已重新排队生成。';
    emit('refresh');
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '重试失败';
    if (cause instanceof ApiError && cause.status === 409) emit('refresh');
  }
  finally { busy.value = false; }
}
</script>

<template>
  <section class="workflow-step">
    <h2>张贴与归档</h2>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="message" class="success" role="status">{{ message }}</p>
    <p v-if="latest">当前张贴状态为{{ latest.state === 'posted' ? '已张贴回传' : '无法张贴' }}，记录于 {{ actualTime(latest.created_at) }}（北京时间）。</p>
    <p v-else>张贴照片待回传。补充记录关联当前报告版本，并保留独立摘要。</p>
    <ul class="plain"><li v-for="job in jobs" :key="job.kind">{{ job.name }} · {{ labels[job.status] ?? job.status }} <button v-if="!readonly && job.status === 'failed'" type="button" :disabled="busy" @click="retry(job.kind)">重新生成</button></li></ul>
    <template v-if="data?.report.status === 'issued'">
      <form v-if="!readonly" class="form-stack workflow-form" @submit.prevent="save">
        <label>记录人<input v-model="form.recorder" required maxlength="80"></label>
        <label>张贴位置<input v-model="form.location" required maxlength="200"></label>
        <label>现场状态<select v-model="form.state"><option value="posted">已张贴回传</option><option value="unable_to_post">无法张贴</option></select></label>
        <label>原因与现场说明<textarea v-model="form.explanation" :required="form.state === 'unable_to_post'" maxlength="2000"></textarea></label>
        <label>现场张贴照片<input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" @change="file = ($event.target as HTMLInputElement).files?.[0]"></label>
        <button type="button" :disabled="busy || !file || !form.recorder" @click="upload">回传照片</button>
        <div class="media"><figure v-for="photo in data.photos.filter(item => !item.supplement_id)" :key="photo.id"><img :src="assetUrl('/posting-photos/' + photo.id)" alt="待关联的现场张贴照片"><figcaption><label class="checkline"><input v-model="selected" type="checkbox" :value="photo.id">现场上传 · {{ photo.recorder }} · {{ actualTime(photo.received_at) }}</label></figcaption></figure></div>
        <button class="primary" :disabled="busy || !ready || (form.state === 'posted' && !selected.length)">保存张贴归档补充记录</button>
      </form>
      <p v-if="!ready" role="status">{{ readonly ? '报告及两种证明全部生成后可导出档案。' : '报告及两种证明全部生成后可保存补充记录和导出档案。' }}</p>
      <p v-if="ready"><a :href="assetUrl('/reports/' + reportId + '/archive')">下载本次完整档案 ZIP</a></p>
      <details v-for="record in data.records.slice().reverse()" :key="record.id">
        <summary>{{ record.details.code }} · {{ record.state === 'posted' ? '已张贴回传' : '无法张贴' }} · {{ actualTime(record.created_at) }}</summary>
        <p>{{ record.location }} · {{ record.recorder }} · {{ record.details.explanation }}</p>
        <p class="digest">补充记录摘要 {{ record.content_hash }}</p>
        <div class="media"><figure v-for="photo in record.details.photos" :key="photo.id"><img :src="assetUrl('/posting-photos/' + photo.id)" alt="已归档的现场张贴照片"><figcaption>现场上传 · {{ actualTime(photo.received_at) }}</figcaption></figure></div>
        <a :href="assetUrl('/posting-records/' + record.id + '/pdf')">下载张贴归档补充记录 PDF</a>
      </details>
    </template>
  </section>
</template>
