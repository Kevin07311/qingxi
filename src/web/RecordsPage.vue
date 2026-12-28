<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { labels } from '../shared/domain';
import type { HistoryData, RectificationData } from '../shared/v2';
import { ApiError, call } from './api';

const props = defineProps<{ mode: 'history' | 'archive' | 'rectifications' }>();
const emit = defineEmits<{ error: [cause: unknown] }>();
const route = useRoute();
const router = useRouter();
const history = ref<HistoryData>();
const rectifications = ref<RectificationData>();
const loading = ref(false);
const error = ref('');
let attempt = 0;
const heading = computed(() => ({ history: '历史台账', archive: '报告与检查', rectifications: '整改记录' })[props.mode]);
const query = (key: string) => typeof route.query[key] === 'string' ? route.query[key] : '';
const site = computed(() => query('site') ?? '');
const archiveTab = computed(() => query('tab') === 'inspections' ? 'inspections' : 'reports');
const pageSize = 10;
const page = computed(() => Math.max(1, Math.min(1000000, Number.parseInt(query('p') ?? '', 10) || 1)));
function update(key: string, event: Event) {
  const value = (event.target as HTMLInputElement | HTMLSelectElement).value;
  const query = { ...route.query, [key]: value || undefined, p: undefined };
  if (key === 'site') { delete query.report; delete query.inspection; }
  void router.replace({ query });
}
function pageLink(p: number) { return { path: route.path, query: { ...route.query, p: p > 1 ? p : undefined } }; }
function matchesSite(id: string) { return !site.value || site.value === id; }
const text = (code: string | null) => code ? labels[code] ?? extraLabels[code] ?? code : '未登记';
const extraLabels: Record<string, string> = {
  open: '待整改', rectified: '已整改', handed_over: '已移交', reclean_required: '待复洗', reclean_in_progress: '复洗中',
  reinspection_required: '待补验', reinspection_passed: '复检合格', reclean_failed: '复检不合格', completed: '已完成', low: '低', medium: '中', high: '高',
  generating: '生成中', generated_failed: '生成失败', superseded: '已被替代', draft: '草稿', posted: '已张贴回传', unable_to_post: '无法张贴',
};
const recordLabels: Record<string, string> = { inspection: '检查', order: '清洗作业', report: '报告', posting: '张贴归档' };
const rectCategory = computed(() => query('category') ?? '');
const rectStates = [ ['open','待整改'], ['rectified','已整改'], ['handed_over','已移交'], ['reinspection_required','待补验'], ['reclean_required','待复洗'], ['reclean_in_progress','复洗中'], ['reclean_failed','复检不合格'], ['reinspection_passed','复检合格'], ['overdue','已逾期'] ];
const ordersById = computed(() => new Map(history.value?.orders.map(row => [row.id, row])));
const actualDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const matchesDate = (date: string) => (!query('from') || date >= (query('from') ?? '')) && (!query('to') || date <= (query('to') ?? ''));
const inspectionHref = (id: string, siteId: string) => ({ path: '/archive', query: { tab: 'inspections', site: siteId, inspection: id } });
const orderLink = (id: string) => '/work-orders/' + id;
const reportHref = (id: string, siteId: string) => ({ path: '/archive', query: { site: siteId, report: id } });
const historyRows = computed(() => {
  const data = history.value;
  if (!data) return [];
  const reportById = new Map(data.reports.map(row => [row.id, row]));
  const rows = [
    ...data.inspections.map(row => ({ id: row.id, kind: 'inspection', code: row.code, siteId: row.site_id, siteName: row.site_name, date: row.business_date, dateLabel: '业务日期', summary: text(row.state), to: inspectionHref(row.id, row.site_id) })),
    ...data.orders.map(row => ({ id: row.id, kind: 'order', code: row.code, siteId: row.site_id, siteName: row.site_name, date: row.business_date ?? row.planned_date, dateLabel: row.business_date ? '作业日期' : '计划日期', summary: [row.parent_code ? '复洗来源 ' + row.parent_code : '', text(row.execution_state), '验收' + text(row.acceptance_result), '签署' + text(row.signature_state)].filter(Boolean).join(' · '), to: orderLink(row.id) })),
    ...data.reports.filter(row => ['issued', 'superseded'].includes(row.status)).flatMap(row => {
      const order = ordersById.value.get(row.work_order_id);
      return order ? [{ id: row.id, kind: 'report', code: row.code, siteId: order.site_id, siteName: order.site_name, date: row.business_date, dateLabel: '业务完成', summary: 'V' + row.version + ' · 验收' + text(row.result) + ' · ' + text(row.signature_state), to: reportHref(row.id, order.site_id) }] : [];
    }),
    ...data.postings.flatMap(row => {
      const report = reportById.get(row.report_id);
      const order = report && ordersById.value.get(report.work_order_id);
      return order ? [{ id: row.id, kind: 'posting', code: report.code + ' · 补充 #' + row.sequence, siteId: order.site_id, siteName: order.site_name, date: actualDay.format(new Date(row.created_at)), dateLabel: '回传日期（北京时间）', summary: text(row.state) + ' · ' + row.location, to: reportHref(report.id, order.site_id) }] : [];
    }),
  ];
  return rows.filter(row => matchesSite(row.siteId) && (!query('kind') || query('kind') === row.kind) && matchesDate(row.date))
    .sort((a, b) => b.date.localeCompare(a.date) || a.code.localeCompare(b.code));
});
const reports = computed(() => (history.value?.reports ?? []).filter(row => {
  const order = ordersById.value.get(row.work_order_id);
  return order && matchesSite(order.site_id) && (!query('report') || query('report') === row.id);
}));
const inspections = computed(() => (history.value?.inspections ?? []).filter(row => matchesSite(row.site_id) && (!query('inspection') || query('inspection') === row.id)));
const siteOptions = computed(() => history.value?.sites ?? rectifications.value?.sites ?? []);
const rectRows = computed(() => {
  const state = query('status');
  const hazards = rectCategory.value !== 'acceptance' ? (rectifications.value?.hazards ?? []).filter(row => matchesSite(row.site_id) && (!state || state === row.status)) : [];
  const acceptance = rectCategory.value !== 'hazard' ? (rectifications.value?.acceptance ?? []).filter(row => matchesSite(row.site_id) && (!state || state === row.status || (state === 'overdue' && row.overdue))) : [];
  return [...hazards.map(row => ({ kind: 'hazard' as const, row })), ...acceptance.map(row => ({ kind: 'acceptance' as const, row }))];
});
const length = computed(() => props.mode === 'history' ? historyRows.value.length : props.mode === 'rectifications' ? rectRows.value.length : archiveTab.value === 'reports' ? reports.value.length : inspections.value.length);
const totalPages = computed(() => Math.max(1, Math.ceil(length.value / pageSize)));
const currentPage = computed(() => Math.min(page.value, totalPages.value));
function visible<T>(rows: T[]) { return rows.slice((currentPage.value - 1) * pageSize, currentPage.value * pageSize); }
async function load() {
  const current = ++attempt;
  loading.value = true;
  error.value = '';
  history.value = undefined;
  rectifications.value = undefined;
  try {
    if (props.mode === 'rectifications') {
      const data = await call<RectificationData>('/client/rectifications');
      if (current === attempt) rectifications.value = data;
    } else {
      const data = await call<HistoryData>(props.mode === 'archive' ? '/client/history?includePending=1' : '/client/history');
      if (current === attempt) history.value = data;
    }
  } catch (cause) {
    if (current !== attempt) return;
    error.value = cause instanceof Error ? cause.message : '读取记录失败';
    if (cause instanceof ApiError && cause.status === 401) emit('error', cause);
  } finally { if (current === attempt) loading.value = false; }
}
watch(() => props.mode, load, { immediate: true });
onBeforeUnmount(() => { ++attempt; });
</script>

<template>
  <section class="panel record-page">
    <h1>{{ heading }}</h1>
    <template v-if="mode === 'archive'">
      <nav class="record-tabs" aria-label="报告与检查分类">
        <RouterLink :to="{ path: '/archive', query: { site: site || undefined } }" :aria-current="archiveTab === 'reports' ? 'page' : undefined">报告</RouterLink>
        <RouterLink :to="{ path: '/archive', query: { site: site || undefined, tab: 'inspections' } }" :aria-current="archiveTab === 'inspections' ? 'page' : undefined">检查</RouterLink>
      </nav>
      <p v-if="archiveTab === 'reports'" class="muted">使用手机相机扫描纸面报告码，进入报告查验。</p>
    </template>
    <p v-if="loading" role="status">正在读取记录…</p>
    <p v-if="error" class="error" role="alert">{{ error }} <button class="ghost" type="button" @click="load">重试</button></p>
    <template v-if="history || rectifications">
      <div class="record-filters">
        <label>门店<select :value="site" @change="update('site', $event)"><option value="">全部门店</option><option v-if="site && !siteOptions.some(row => row.id === site)" :value="site">门店已失效</option><option v-for="row in siteOptions" :key="row.id" :value="row.id">{{ row.name }}</option></select></label>
        <template v-if="mode === 'history'">
          <label>记录类型<select :value="query('kind')" @change="update('kind', $event)"><option value="">全部记录</option><option v-for="(name, kind) in recordLabels" :key="kind" :value="kind">{{ name }}</option></select></label>
          <label>起始日期<input type="date" :value="query('from')" :max="query('to') || undefined" @change="update('from', $event)"></label>
          <label>截止日期<input type="date" :value="query('to')" :min="query('from') || undefined" @change="update('to', $event)"></label>
        </template>
        <template v-else-if="mode === 'rectifications'">
          <label>记录类别<select :value="rectCategory" @change="update('category', $event)"><option value="">全部类别</option><option value="hazard">现场隐患</option><option value="acceptance">验收整改</option></select></label>
          <label>状态<select :value="query('status')" @change="update('status', $event)"><option value="">全部状态</option><option v-for="[key, name] in rectStates" :key="key" :value="key">{{ name }}</option></select></label>
        </template>
      </div>
      <p v-if="mode === 'history' && siteOptions.some(row => row.id === site)"><RouterLink :to="'/client/sites/' + site + '/history'">查看该门店履约档案</RouterLink></p>
      <p v-if="mode === 'archive' && (query('report') || query('inspection'))"><RouterLink :to="{ path: '/archive', query: { site: site || undefined, tab: archiveTab === 'inspections' ? 'inspections' : undefined } }">查看该门店全部{{ archiveTab === 'reports' ? '报告' : '检查' }}</RouterLink></p>
      <p v-if="length === 0" class="muted" role="status">暂无符合条件的记录。</p>
      <ul v-else-if="mode === 'history'" class="v2-records">
        <li v-for="row in visible(historyRows)" :key="row.kind + row.id">
          <div class="record-caption"><span class="state">{{ recordLabels[row.kind] }}</span><small>{{ row.dateLabel }} {{ row.date }}</small></div>
          <h2><RouterLink :to="row.to">{{ row.code }}</RouterLink></h2><p>{{ row.siteName }} · {{ row.summary }}</p>
        </li>
      </ul>
      <ul v-else-if="mode === 'archive' && archiveTab === 'reports'" class="v2-records">
        <li v-for="row in visible(reports)" :key="row.id">
          <div class="record-caption"><span class="state">{{ text(row.document_status === 'failed' ? 'generated_failed' : row.status) }}</span><small>{{ row.business_date }}</small></div>
          <h2>{{ row.code }} · V{{ row.version }}</h2>
          <p>{{ ordersById.get(row.work_order_id)?.site_name }} · 验收{{ text(row.result) }} · {{ text(row.signature_state) }}</p><p v-if="row.reason || row.deadline">{{ row.reason }} <span v-if="row.deadline">期限 {{ row.deadline }}</span></p>
          <p v-for="correction in row.corrections" :key="correction.id" class="record-posting">报告更正 #{{ correction.sequence }} · {{ correction.summary }} · {{ correction.recorded_by }} · {{ actualDay.format(new Date(correction.created_at)) }}<br>{{ correction.reason }}：{{ correction.content }}</p>
          <div class="actions record-actions">
            <RouterLink :to="orderLink(row.work_order_id)">查看工单</RouterLink>
            <template v-if="row.status === 'issued' && row.document_status === 'succeeded'">
              <a :href="'/api/documents/' + row.id + '/report'" target="_blank" rel="noopener">下载报告 PDF</a>
              <a v-if="row.certificate_a4_status === 'succeeded' && row.certificate_label_status === 'succeeded'" :href="'/api/reports/' + row.id + '/archive'">下载完整档案</a>
              <p v-else class="muted">{{ row.certificate_a4_status === 'failed' || row.certificate_label_status === 'failed' ? '完整档案生成失败' : '完整档案尚未就绪' }}</p>
            </template>
          </div>
          <p v-for="posting in history?.postings.filter(item => item.report_id === row.id)" :key="posting.id" class="record-posting">
            {{ text(posting.state) }} · {{ posting.location }} · <a :href="'/api/posting-records/' + posting.id + '/pdf'" target="_blank" rel="noopener">查看张贴补充 #{{ posting.sequence }}</a>
          </p>
        </li>
      </ul>
      <ul v-else-if="mode === 'archive'" class="v2-records">
        <li v-for="row in visible(inspections)" :key="row.id">
          <div class="record-caption"><span class="state">{{ row.kind === 'thickness' ? '测厚检查' : '独立检查' }}</span><small>{{ row.business_date }}</small></div>
          <h2>{{ row.code }}</h2><p>{{ row.site_name }} · {{ row.inspector }} · {{ text(row.state) }}</p>
          <ul v-if="row.measurements.length" class="plain"><li v-for="(measurement, index) in row.measurements" :key="index">{{ measurement.point_name }} · {{ measurement.thickness_mm }} mm</li></ul>
          <p v-else class="muted">尚无测厚读数。</p>
          <p v-if="row.triggered">达到清洗触发条件<span v-if="row.trigger_threshold_mm != null">（{{ row.trigger_threshold_mm }} mm）</span>。</p>
          <p v-if="row.order_id">已关联<span v-if="row.order_priority === 'high'">加急</span>工单 <RouterLink :to="orderLink(row.order_id)">{{ row.order_code }}</RouterLink></p>
        </li>
      </ul>
      <ul v-else class="v2-records">
        <li v-for="item in visible(rectRows)" :key="item.kind === 'hazard' ? item.row.id : item.row.order_id">
          <div class="record-caption"><span class="state">{{ item.kind === 'hazard' ? '现场隐患' : '验收整改' }}</span><span class="state">{{ text(item.row.status) }}</span><span v-if="item.kind === 'acceptance' && item.row.overdue" class="state state-alert">已逾期</span></div>
          <template v-if="item.kind === 'hazard'">
            <h2>{{ item.row.description }}</h2><p>{{ item.row.site_name }} · 责任方 {{ item.row.responsible_party }} · 隐患等级 {{ text(item.row.level) }}</p>
            <p v-if="item.row.details.handoverNumber">移交单 {{ item.row.details.handoverNumber }} · 接收人 {{ item.row.details.recipient }}</p>
            <p v-if="item.row.details.rectificationNote">{{ item.row.details.rectificationNote }} · 确认人 {{ item.row.details.confirmedBy }}</p>
          </template>
          <template v-else>
            <h2>{{ item.row.site_name }} · 验收{{ text(item.row.result) }}</h2><p>责任方 {{ item.row.responsible_party }} · 期限 {{ item.row.deadline || '未登记' }}<span v-if="item.row.reinspection_result && item.row.reinspection_result !== 'pending'"> · 复检{{ text(item.row.reinspection_result) }}</span></p>
          </template>
          <div class="actions record-actions">
            <RouterLink :to="orderLink(item.row.order_id)">原工单 {{ item.row.order_code }}</RouterLink>
            <template v-if="item.kind === 'acceptance'">
              <RouterLink v-if="item.row.source_report_id" :to="reportHref(item.row.source_report_id, item.row.site_id)">原报告 {{ item.row.source_report_code }}</RouterLink>
              <RouterLink v-if="item.row.reclean_order_id" :to="orderLink(item.row.reclean_order_id)">复洗单 {{ item.row.reclean_code }}</RouterLink>
            </template>
          </div>
        </li>
      </ul>
      <nav v-if="totalPages > 1" class="record-tabs record-pagination" aria-label="记录分页">
        <RouterLink v-if="currentPage > 1" :to="pageLink(currentPage - 1)">上一页</RouterLink><span>第 {{ currentPage }} / {{ totalPages }} 页</span><RouterLink v-if="currentPage < totalPages" :to="pageLink(currentPage + 1)">下一页</RouterLink>
      </nav>
    </template>
  </section>
</template>
