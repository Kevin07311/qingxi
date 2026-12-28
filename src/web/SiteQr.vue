<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { call } from './api';

const props = defineProps<{ siteId: string }>();
const qr = ref<{ site: { name: string; address: string }; image: string; scanUrl: string }>();
const error = ref('');
const message = ref('');
const loading = ref(false);
const printCard = ref<HTMLElement>();

async function showQr() {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  message.value = '';
  try { qr.value = await call<typeof qr.value>(`/sites/${props.siteId}/qr`); }
  catch (cause) { error.value = cause instanceof Error ? cause.message : '二维码读取失败'; }
  finally { loading.value = false; }
}
function downloadQr() {
  if (!qr.value) return;
  const link = document.createElement('a');
  link.href = qr.value.image;
  link.download = qr.value.site.name + '-点位二维码.png';
  link.click();
}
async function copyLink() {
  if (!qr.value) return;
  try {
    await navigator.clipboard.writeText(qr.value.scanUrl);
    message.value = '扫码链接已复制。';
  } catch {
    message.value = '复制不可用，请长按下方链接手动复制。';
  }
}
let printable: HTMLElement | undefined;
function printQr() {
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
function finishPrint() {
  if (!printable) return;
  window.removeEventListener('afterprint', finishPrint);
  printable.remove();
  printable = undefined;
  document.body.classList.remove('printing-site-qr');
}
onBeforeUnmount(finishPrint);
</script>

<template>
  <div class="site-qr">
    <button class="ghost" type="button" @click="showQr">{{ loading ? '正在生成…' : qr ? '刷新点位二维码' : '查看点位二维码' }}</button>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="message" class="success" role="status">{{ message }}</p>
    <figure v-if="qr" ref="printCard" class="qr-card site-qr-card">
      <img :src="qr.image" :alt="qr.site.name + '点位二维码'">
      <figcaption>{{ qr.site.name }} · {{ qr.site.address }}<br>扫描后进入本场次点位核验</figcaption>
      <div class="actions site-qr-actions" data-no-print>
        <button class="ghost" type="button" @click="downloadQr">下载 PNG</button>
        <button class="ghost" type="button" @click="copyLink">复制链接</button>
        <button class="ghost" type="button" @click="printQr">打印门店码</button>
      </div>
      <label class="site-qr-link" data-no-print>扫码链接<input :value="qr.scanUrl" readonly @focus="($event.target as HTMLInputElement).select()"></label>
    </figure>
  </div>
</template>
