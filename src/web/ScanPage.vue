<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ApiError, call } from './api';
import { labels as domainLabels } from '../shared/domain';
import { cameraErrorMessage, tokenFromScan } from './scanToken';

interface ScannedSite {
  id: string;
  code: string;
  name: string;
  address: string;
  manager: string;
  cleaning_scope: string;
}
interface ScannedOrder {
  id: string;
  code: string;
  version: number;
  execution_state: string;
  priority: string;
}
interface ScanResult { site: ScannedSite; orders: ScannedOrder[]; recent: { cleaning_date: string | null; acceptance_result: string | null; signature_state: string | null } }

const emit = defineEmits<{ error: [cause: unknown] }>();
const route = useRoute();
const router = useRouter();
const tokenValue = ref(route.hash.slice(1));
const result = ref<ScanResult>();
const loading = ref(false);
const busyOrder = ref('');
const error = ref('');
const scanning = ref(false);
const starting = ref(false);
const selecting = computed(() => !result.value);
const camera = ref<HTMLVideoElement>();
const viewfinder = ref<HTMLElement>();
const resultPanel = ref<HTMLElement>();
type Decode = (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;
// 解码取画面中央的正方形区域（与取景框一致），并缩到这个边长以内，兼顾识别率和低端手机的速度。
const FRAME_SHARE = 0.9;
const DECODE_SIZE = 480;
let active = true;
let scanRequest = 0;
let cameraRequest = 0;
let stream: MediaStream | undefined;
let timer: number | undefined;
let frame: HTMLCanvasElement | undefined;
const labels: Record<string, string> = {
  assigned: '已派工', preflight: '待完成开工安全清单', in_progress: '作业中',
  pending_acceptance: '待验收', pending_restoration: '待恢复确认', pending_signature: '待签署',
  normal: '常规', high: '加急',
};

function stopCamera() {
  ++cameraRequest;
  starting.value = false;
  scanning.value = false;
  window.clearInterval(timer);
  stream?.getTracks().forEach(track => track.stop());
  stream = undefined;
  if (camera.value) camera.value.srcObject = null;
}

// 画面只在手机本地解码，不上传；传回后端的只有识别出的识别码。
async function detect(decode: Decode) {
  const video = camera.value;
  if (!video?.videoWidth) return;
  const side = Math.min(video.videoWidth, video.videoHeight) * FRAME_SHARE;
  const size = Math.min(DECODE_SIZE, Math.round(side));
  const context = (frame ??= document.createElement('canvas')).getContext('2d', { willReadFrequently: true });
  if (!context) return;
  context.canvas.width = size;
  context.canvas.height = size;
  context.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, size, size);
  const code = decode(context.getImageData(0, 0, size, size).data, size, size);
  if (!code) return;
  const token = tokenFromScan(code.data);
  if (!token) { error.value = reportQr(code.data) ? '这是报告查验码，请用手机相机打开报告查验链接。' : '未识别到门店二维码，请重新对准门店码。'; return; }
  stopCamera();
  tokenValue.value = token;
  await scan();
  // 取景时页面滚到了下方，识别后把查询结果滚回可见位置。
  resultPanel.value?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

async function startCamera() {
  if (scanning.value || starting.value || loading.value) return;
  error.value = '';
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    error.value = '当前浏览器无法调用摄像头。请改用手机相机扫描点位二维码，或手动输入识别码。';
    return;
  }
  starting.value = true;
  const request = ++cameraRequest;
  try {
    // 必须由点击直接触发；先申请后置摄像头，再加载解码库。
    const opened = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    if (!active || request !== cameraRequest) { opened.getTracks().forEach(track => track.stop()); return; }
    stream = opened;
    const { default: decode } = await import('jsqr');
    if (!active || request !== cameraRequest) return;
    scanning.value = true;
    await nextTick();
    const video = camera.value;
    if (!video || !active || request !== cameraRequest) { if (request === cameraRequest) stopCamera(); return; }
    video.muted = true;
    video.srcObject = stream;
    try { await video.play(); }
    // 画面出帧前主动结束了扫码，由此引起的中断不算错误。
    catch (cause) { if (!scanning.value) return; throw cause; }
    // 取景框上方的内容较多，画面出来后把它滚动到屏幕正中，避免在手机上被遮住一部分。
    if (!active || request !== cameraRequest) return;
    viewfinder.value?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    timer = window.setInterval(() => detect(decode), 125);
  } catch (cause) {
    if (active && request === cameraRequest) {
      stopCamera();
      error.value = cameraErrorMessage(cause);
    }
  } finally {
    if (request === cameraRequest) starting.value = false;
  }
}

function rescan() {
  result.value = undefined;
  tokenValue.value = '';
  void startCamera();
}

function reportQr(value: string) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.pathname.replace(/\/$/, '') === '/verify';
  }
  catch { return false; }
}
async function scan() {
  const value = tokenValue.value.trim();
  if (!value) return;
  const request = ++scanRequest;
  stopCamera();
  error.value = '';
  result.value = undefined;
  const siteToken = tokenFromScan(value);
  if (!siteToken) {
    loading.value = false;
    error.value = reportQr(value) ? '这是报告查验码，请用手机相机打开报告查验链接。' : '门店识别码格式不正确，请重新扫描或输入。';
    return;
  }
  loading.value = true;
  tokenValue.value = siteToken;
  try {
    const data = await call<ScanResult>('/site-scan', { siteToken });
    if (active && request === scanRequest) {
      stopCamera();
      result.value = data;
    }
  } catch (cause) {
    if (!active || request !== scanRequest) return;
    error.value = cause instanceof Error ? cause.message : '二维码读取失败';
    if (cause instanceof ApiError && cause.status === 401) emit('error', cause);
  } finally {
    if (request === scanRequest) loading.value = false;
  }
}

async function openOrder(order: ScannedOrder) {
  if (busyOrder.value) return;
  busyOrder.value = order.id;
  error.value = '';
  try {
    if (order.execution_state === 'assigned') {
      const response = await call<{ version: number }>(`/work-orders/${order.id}/actions/verify_site`, {
        requestId: crypto.randomUUID(), expectedVersion: order.version, siteToken: tokenValue.value.trim(),
      });
      order.version = response.version;
    }
    if (active) await router.push('/work-orders/' + order.id);
  } catch (cause) {
    if (active) {
      error.value = cause instanceof Error ? cause.message : '点位核验失败';
      if (cause instanceof ApiError && cause.status === 401) emit('error', cause);
    }
  } finally {
    busyOrder.value = '';
  }
}

watch(() => route.hash, hash => {
  if (hash) {
    tokenValue.value = hash.slice(1);
    void scan();
  }
});
onMounted(() => { if (tokenValue.value) void scan(); });
// 离开页面时释放摄像头，避免指示灯常亮。
onBeforeUnmount(() => { active = false; stopCamera(); });
</script>

<template>
  <section class="panel">
    <RouterLink class="back" to="/" @click="stopCamera">← 返回首页</RouterLink>
    <p class="eyebrow">现场履约</p>
    <h1>扫码核对点位</h1>
    <p>点击「打开相机扫码」，将点位二维码对准取景框，识别后自动查询。也可以直接用手机相机扫描二维码，或在下方手动输入识别码。</p>
    <div v-if="selecting" class="scan-camera" :class="{ 'is-scanning': scanning }">
      <div v-show="scanning" ref="viewfinder" class="scan-view">
        <video ref="camera" playsinline muted></video>
        <svg class="scan-window" viewBox="0 0 1 1" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
          <path fill="rgba(12,31,26,.45)" fill-rule="evenodd" d="M0 0H1V1H0Z M0.05 0.05H0.95V0.95H0.05Z" />
          <rect x="0.05" y="0.05" width="0.9" height="0.9" rx="0.03" fill="none" stroke="#3ddbb5" stroke-width="0.012" />
        </svg>
      </div>
      <p v-if="scanning" class="muted" role="status">正在取景，请将点位二维码置于画面中央。</p>
      <div class="actions">
        <button v-if="!scanning" class="primary" type="button" :disabled="starting || loading" @click="startCamera">{{ starting ? '正在打开摄像头…' : '打开相机扫码' }}</button>
        <button v-else class="ghost" type="button" @click="stopCamera">结束扫码</button>
      </div>
    </div>
    <form v-if="selecting" class="form-stack scan-form" @submit.prevent="scan">
      <label>二维码识别码<input v-model="tokenValue" autocomplete="off" required maxlength="512" placeholder="扫码后自动填写，也可手动输入"></label>
      <button class="primary" :disabled="loading || !tokenValue.trim()">{{ loading ? '正在核对…' : '查询点位与工单' }}</button>
    </form>
    <div v-else class="actions"><button class="ghost" type="button" @click="rescan">重新扫码</button></div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
  </section>

  <section v-if="result" ref="resultPanel" class="panel scan-result">
    <h2>{{ result.site.name }}</h2>
    <dl class="facts">
      <dt>点位编号</dt><dd>{{ result.site.code }}</dd>
      <dt>地址</dt><dd>{{ result.site.address }}</dd>
      <dt>现场负责人</dt><dd>{{ result.site.manager }}</dd>
      <dt>清洗范围</dt><dd>{{ result.site.cleaning_scope }}</dd>
    </dl>
    <dl class="facts scan-recent">
      <dt>最近清洗日期</dt><dd>{{ result.recent.cleaning_date ?? '尚无历史记录' }}</dd>
      <dt>最近验收结论</dt><dd>{{ result.recent.acceptance_result ? domainLabels[result.recent.acceptance_result] : '尚无已出具报告' }}<span v-if="result.recent.signature_state"> · {{ domainLabels[result.recent.signature_state] }}</span></dd>
    </dl>
    <nav class="record-tabs" aria-label="门店记录">
      <RouterLink :to="{ path: '/client/history', query: { site: result.site.id } }">历史台账</RouterLink>
      <RouterLink :to="{ path: '/archive', query: { site: result.site.id } }">报告与检查</RouterLink>
      <RouterLink :to="{ path: '/client/rectifications', query: { site: result.site.id } }">整改记录</RouterLink>
      <RouterLink :to="{ path: '/consult', query: { site: result.site.id } }">在线咨询</RouterLink>
    </nav>
    <h2>可继续处理的工单</h2>
    <p v-if="!result.orders.length" class="muted">该点位当前没有可执行工单。</p>
    <ul v-else class="rows">
      <li v-for="order in result.orders" :key="order.id">
        <div><strong>{{ order.code }}</strong><small>{{ labels[order.execution_state] ?? order.execution_state }} · {{ labels[order.priority] ?? order.priority }}</small></div>
        <button class="primary" type="button" :disabled="Boolean(busyOrder)" @click="openOrder(order)">
          {{ busyOrder === order.id ? '正在核验…' : order.execution_state === 'assigned' ? '核点并进入' : '继续工单' }}
        </button>
      </li>
    </ul>
  </section>
</template>
