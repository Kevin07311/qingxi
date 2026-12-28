<script setup lang="ts">
defineProps<{ name: string }>();
const paths: Record<string, string> = {
  scan: 'M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3M3 12h18',
  work: 'M8 5h8m-9 1H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-1M8 4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v4H8zM8 14l3 3 5-5',
  list: 'M4 6h16M4 12h16M4 18h10m3-2 2 2 3-4',
  report: 'M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h5m2-18 5 5h-5V3m-5 8h4m-4 4h1m9 3 3 3m-2-5a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  control: 'M4 7h16M4 17h16M8 4v6m8 4v6',
  history: 'M3 12a9 9 0 1 1 2 6m-2-6V6m0 6h6m3-5v5l3 2',
  check: 'M12 3 4 6v5c0 5 3 8 8 10 5-2 8-5 8-10V6l-8-3Zm-4 9 3 3 5-5',
  message: 'M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9l-5 4V6a1 1 0 0 1 1-1Zm4 6h8',
  notice: 'M3 10v4h4l4 4V6l-4 4H3Zm12 0a3 3 0 0 1 0 4m2-7a7 7 0 0 1 0 10M6 14l1 5',
  arrow: 'M5 12h14m-5-5 5 5-5 5',
};
</script>
<template>
  <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path :d="paths[name]" /></svg>
</template>
