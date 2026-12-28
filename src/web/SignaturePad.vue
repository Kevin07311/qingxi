<script setup lang="ts">
import { onMounted, ref } from 'vue';

const props = defineProps<{ label?: string }>();
const WIDTH = 600;
const HEIGHT = 240;
const canvas = ref<HTMLCanvasElement>();
const inked = ref(false);
let context: CanvasRenderingContext2D | undefined;
let drawing = false;
let last: { x: number; y: number } | undefined;

function point(event: PointerEvent) {
  const rect = canvas.value!.getBoundingClientRect();
  return { x: (event.clientX - rect.left) * WIDTH / rect.width, y: (event.clientY - rect.top) * HEIGHT / rect.height };
}
function start(event: PointerEvent) {
  if (!context) return;
  event.preventDefault();
  drawing = true;
  last = point(event);
  canvas.value?.setPointerCapture(event.pointerId);
  context.beginPath();
  context.moveTo(last.x, last.y);
}
function move(event: PointerEvent) {
  if (!drawing || !context || !last) return;
  event.preventDefault();
  const next = point(event);
  context.lineWidth = 4;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.strokeStyle = '#153a46';
  context.lineTo(next.x, next.y);
  context.stroke();
  last = next;
  inked.value = true;
}
function end() {
  drawing = false;
  last = undefined;
}
function clear() {
  context?.clearRect(0, 0, WIDTH, HEIGHT);
  inked.value = false;
}
function png() {
  return inked.value && canvas.value ? canvas.value.toDataURL('image/png') : null;
}
onMounted(() => { context = canvas.value?.getContext('2d') ?? undefined; });
defineExpose({ png, clear, inked });
</script>

<template>
  <div class="signature-pad">
    <canvas ref="canvas" :width="WIDTH" :height="HEIGHT" aria-label="手写签名区域" @pointerdown="start" @pointermove="move" @pointerup="end" @pointercancel="end" @pointerleave="end"></canvas>
    <div class="actions"><span class="muted">{{ props.label ?? '请用手指或鼠标在此区域手写签名' }}</span><button class="ghost" type="button" :disabled="!inked" @click="clear">清除重写</button></div>
  </div>
</template>
