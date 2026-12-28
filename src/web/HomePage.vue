<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import EntryIcon from './EntryIcon.vue';
import { activeHomeItems, announcements, banners, homeEntries, relatedEntries, steps } from './homeContent';

const now = ref(Date.now());
const slides = computed(() => activeHomeItems(banners, now.value));
const notices = computed(() => activeHomeItems(announcements, now.value));
const slideIndex = ref(0);
const noticeIndex = ref(0);
const paused = ref(false);
const bannerHovered = ref(false);
const bannerFocused = ref(false);
const noticeOpen = ref(false);
const selectedNotice = ref('');
const activeStep = ref(0);
const slide = computed(() => slides.value[slideIndex.value % slides.value.length]);
const notice = computed(() => notices.value[noticeIndex.value % notices.value.length]);
const noticeDetails = computed(() => notices.value.find(item => item.id === selectedNotice.value));
let timer: number | undefined;
function advance() {
  now.value = Date.now();
  if (paused.value || document.hidden) return;
  if (!bannerHovered.value && !bannerFocused.value && slides.value.length > 1) slideIndex.value = (slideIndex.value + 1) % slides.value.length;
  if (!noticeOpen.value && notices.value.length > 1) noticeIndex.value = (noticeIndex.value + 1) % notices.value.length;
}
function onBannerFocusOut(event: FocusEvent) {
  const banner = event.currentTarget;
  const next = event.relatedTarget;
  if (banner instanceof HTMLElement && next instanceof Node && banner.contains(next)) return;
  bannerFocused.value = false;
}
onMounted(() => {
  paused.value = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  timer = window.setInterval(advance, 6500);
});
onBeforeUnmount(() => window.clearInterval(timer));
</script>

<template>
  <div class="demo-home">
    <section class="home-hero" aria-labelledby="home-title">
      <div class="home-hero-copy">
        <div class="home-locality"><span aria-hidden="true">湘</span> 湖南餐饮服务</div>
        <h1 id="home-title">后厨清洗，<br><em>步步有据</em></h1>
        <p>清洗、验收、归档，<br class="home-hero-break">门店履约记录随时可查。</p>
      </div>
      <figure class="home-hero-visual">
        <img src="/home/restaurant-kitchen-chef.webp" alt="在中式餐厅后厨工作的厨师" width="805" height="614" fetchpriority="high">
        <figcaption>后厨场景示意</figcaption>
      </figure>
    </section>

    <section v-if="slide" class="home-banner" :class="'home-banner--' + slide.theme" aria-label="服务广告轮播"
      @mouseenter="bannerHovered = true" @mouseleave="bannerHovered = false"
      @focusin="bannerFocused = true" @focusout="onBannerFocusOut">
      <img class="home-banner-image" :src="slide.image" alt="" width="900" height="510">
      <div class="home-banner-copy">
        <p v-if="slide.lead" class="home-banner-lead">{{ slide.lead }}</p>
        <h2>{{ slide.title }}</h2>
        <p class="home-banner-description">{{ slide.description }}</p>
        <RouterLink v-if="slide.target" class="home-banner-action" :to="slide.target">{{ slide.action }} <EntryIcon name="arrow" /></RouterLink>
      </div>
      <div v-if="slides.length > 1 || notices.length > 1" class="carousel-controls">
        <button v-for="(item, index) in slides.length > 1 ? slides : []" :key="item.id" type="button" :aria-label="'显示广告 ' + (index + 1) + '，' + item.title" :aria-pressed="slide?.id === item.id" @click="slideIndex = index"><span></span></button>
        <button type="button" class="carousel-toggle" :aria-label="paused ? '播放轮播' : '暂停轮播'" @click="paused = !paused">{{ paused ? '▶' : 'Ⅱ' }}</button>
      </div>
    </section>

    <section v-if="notice" class="home-announcements" aria-label="最新公告">
      <div class="home-notice-line">
        <strong><EntryIcon name="notice" />最新公告</strong>
        <button class="home-notice-title" type="button" :aria-expanded="noticeOpen" aria-controls="home-announcement-detail" @click="noticeOpen = !noticeOpen; selectedNotice = notice?.id ?? ''">
          <span :key="notice.id">{{ notice.title }}</span><span aria-hidden="true">›</span>
        </button>
        <button v-if="notices.length > 1" class="home-notice-next" type="button" aria-label="下一条公告" @click="noticeIndex = (noticeIndex + 1) % notices.length; selectedNotice = notices[noticeIndex]?.id ?? ''">↻</button>
        <button v-if="!slide && notices.length > 1" class="home-notice-next" type="button" :aria-label="paused ? '播放公告' : '暂停公告'" @click="paused = !paused">{{ paused ? '▶' : 'Ⅱ' }}</button>
      </div>
      <div v-if="noticeOpen && noticeDetails" id="home-announcement-detail" class="home-notice-body">
        <h2>{{ noticeDetails.title }}</h2><p>{{ noticeDetails.description }}</p>
      </div>
    </section>

    <RouterLink class="home-scan" to="/scan">
      <span class="home-scan-icon"><EntryIcon name="scan" /></span>
      <span><strong>扫码核点</strong><small>一店一码，查看门店履约记录</small></span>
      <span class="home-scan-arrow"><EntryIcon name="arrow" /></span>
    </RouterLink>

    <nav class="home-entries" aria-label="业务入口">
      <RouterLink v-for="entry in homeEntries" :key="entry.to" :to="entry.to"><span class="home-entry-icon"><EntryIcon :name="entry.icon" /></span><span>{{ entry.text }}</span></RouterLink>
    </nav>

    <section class="home-workflow" aria-labelledby="home-workflow-title">
      <h2 id="home-workflow-title">标准作业流程</h2>
      <ol class="workflow-nodes">
        <li v-for="(step, index) in steps" :key="step.id"><button type="button" :aria-expanded="activeStep === index" aria-controls="home-workflow-detail" @click="activeStep = index"><span>{{ step.id }}</span>{{ step.name }}</button></li>
      </ol>
      <div v-if="steps[activeStep]" id="home-workflow-detail" class="workflow-detail">
        <p>{{ steps[activeStep].description }}</p><RouterLink :to="steps[activeStep].to">{{ steps[activeStep].action }} <span aria-hidden="true">→</span></RouterLink>
      </div>
    </section>

    <nav class="home-entries home-entries-related" aria-label="查询与咨询">
      <RouterLink v-for="entry in relatedEntries" :key="entry.to" :to="entry.to"><span class="home-entry-icon"><EntryIcon :name="entry.icon" /></span><span>{{ entry.text }}</span></RouterLink>
    </nav>
  </div>
</template>
