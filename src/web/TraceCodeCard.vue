<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { ApiError, call } from './api';

interface TraceCodeView {
  traceCodeId: string;
  traceCode: string;
  issuedAt: string;
  scanUrl: string;
  image: string;
}
const props = defineProps<{ traceSiteId: string; name: string; address: string }>();
const emit = defineEmits<{ error: [cause: unknown]; close: [] }>();
const qr = ref<TraceCodeView>();
const loading = ref(false);
const rotating = ref(false);
const error = ref('');
const message = ref('');
const printCard = ref<HTMLElement>();
const dialog = ref<HTMLDialogElement>();
// 以弹窗展示门店码：按钮可能在申请记录或门店列表的任意位置，内嵌卡片会出现在视口之外，看起来像“点击无反应”。
watch(dialog, async element => {
  if (!element || element.open) return;
  await nextTick();
  try { element.showModal(); }
  catch { element.setAttribute('open', ''); }
});
function close() {
  if (dialog.value?.open) dialog.value.close();
  else emit('close');
}
function backdrop(event: MouseEvent) { if (event.target === dialog.value) close(); }

function failure(cause: unknown) {
  error.value = cause instanceof Error ? cause.message : '门店码操作失败';
  if (cause instanceof ApiError && cause.status === 401) emit('error', cause);
}
async function load() {
  if (loading.value) return;
  loading.value = true; error.value = ''; message.value = '';
  try {
    const result = await call<{ trace: TraceCodeView }>(`/contractor/trace-sites/${props.traceSiteId}/trace-code`);
    qr.value = result.trace;
  } catch (cause) { failure(cause); }
  finally { loading.value = false; }
}
function download() {
  if (!qr.value) return;
  const link = document.createElement('a');
  link.href = qr.value.image;
  link.download = props.name.replaceAll(/[\\/:*?"<>|]/g, '_') + '-门店溯源码.png';
  link.click();
}
async function copy() {
  if (!qr.value) return;
  try {
    await navigator.clipboard.writeText(qr.value.scanUrl);
    message.value = '溯源链接已复制。';
  } catch { message.value = '复制不可用，请长按下方链接手动复制。'; }
}
async function rotate() {
  if (rotating.value || !window.confirm('换码后，原二维码将立即失效。确认作废旧码并生成新码吗？')) return;
  rotating.value = true; error.value = ''; message.value = '';
  try {
    const result = await call<{ trace: TraceCodeView }>(`/contractor/trace-sites/${props.traceSiteId}/trace-code/rotate`, { reason: '履约公司页面换码' });
    qr.value = result.trace;
    message.value = '新门店码已生成，原二维码已作废。';
  } catch (cause) { failure(cause); }
  finally { rotating.value = false; }
}
let printable: HTMLElement | undefined;
function finishPrint() {
  if (!printable) return;
  window.removeEventListener('afterprint', finishPrint);
  printable.remove();
  printable = undefined;
  document.body.classList.remove('printing-site-qr');
}
function print() {
  if (!printCard.value || printable) return;
  printable = printCard.value.cloneNode(true) as HTMLElement;
  printable.classList.add('site-qr-print-area');
  printable.querySelectorAll('[data-no-print]').forEach(element => element.remove());
  document.body.append(printable);
  document.body.classList.add('printing-site-qr');
  window.addEventListener('afterprint', finishPrint, { once: true });
  try { window.print(); }
  catch { finishPrint(); message.value = '当前浏览器无法打印，请下载二维码后打印。'; }
}
watch(() => props.traceSiteId, load, { immediate: true });
onBeforeUnmount(finishPrint);
</script>

<template>
  <dialog ref="dialog" class="panel trace-code-dialog" aria-labelledby="trace-code-title" @click="backdrop" @close="emit('close')">
    <section class="trace-code-panel">
      <div class="contractor-section-heading">
        <div><p class="eyebrow">一店一码</p><h2 id="trace-code-title">{{ name }}</h2><p class="muted">{{ address }}</p></div>
        <div class="trace-code-heading-side"><span class="state">长期溯源码</span><button class="ghost trace-code-close" type="button" @click="close">关闭</button></div>
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="message" class="success" role="status">{{ message }}</p>
      <p v-if="loading && !qr" role="status">正在生成门店二维码…</p>
      <figure v-if="qr" ref="printCard" class="qr-card site-qr-card">
        <img :src="qr.image" :alt="name + '门店溯源二维码'">
        <figcaption>{{ name }} · {{ address }}<br>一店一码 · 门店清洗档案溯源</figcaption>
        <div class="actions site-qr-actions" data-no-print>
          <button class="ghost" type="button" @click="download">下载 PNG</button>
          <button class="ghost" type="button" @click="copy">复制链接</button>
          <button class="ghost" type="button" @click="print">打印门店码</button>
          <button class="danger" type="button" :disabled="rotating" @click="rotate">{{ rotating ? '正在换码…' : '作废并换码' }}</button>
        </div>
        <label class="site-qr-link" data-no-print>溯源链接<input :value="qr.scanUrl" readonly @focus="($event.target as HTMLInputElement).select()"></label>
      </figure>
      <div v-else-if="!loading" class="actions">
        <button class="ghost" type="button" @click="load">重新读取门店码</button>
        <button class="ghost" type="button" @click="close">关闭</button>
      </div>
    </section>
  </dialog>
</template>
