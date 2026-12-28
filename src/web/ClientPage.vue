<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { call, ApiError } from './api';
import { labels, DEMO_RULES } from '../shared/domain';
import { metricLabels, type Metric, type ClientDashboard, type SiteHistory, type QuotationView } from '../shared/client';
import SiteQr from './SiteQr.vue';
const emit = defineEmits<{ error: [cause: unknown] }>();
const route = useRoute();
const dashboard = ref<ClientDashboard>();
const history = ref<SiteHistory>();
const quotation = ref<QuotationView>();
const error = ref('');
const loading = ref(false);
const label = (value: string) => labels[value] ?? value;
const reminderLabels = { thickness: '测厚触发，立即清洗', initial: '首次清洗任务', overdue: '周期已逾期', due: '今日到期', scheduled: '周期未到期' };
const metric = computed<Metric>(() => typeof route.query.metric === 'string' && Object.hasOwn(metricLabels, route.query.metric) ? route.query.metric as Metric : 'orders');
const isSites = computed(() => route.path === '/client/sites');
const dueOnly = computed(() => !isSites.value && metric.value === 'due');
const shownSites = computed(() => dashboard.value?.sites.filter(row => !dueOnly.value || row.due) ?? []);
const shownOrders = computed(() => dashboard.value?.orders.filter(row => {
  if (['pass','fail','incomplete'].includes(metric.value)) return row.acceptance_result === metric.value;
  if (metric.value === 'refused') return row.signature_state === 'client_refused';
  if (metric.value === 'reclean') return row.kind === 'reclean' && !['issued','archived'].includes(row.execution_state);
  return true;
}) ?? []);
const money = (fen: number) => (fen / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const actualTime = (value: string) => new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
let attempt = 0;
async function load() {
  const current = ++attempt;
  error.value = ''; loading.value = true;
  dashboard.value = undefined; history.value = undefined; quotation.value = undefined;
  try {
    if (route.path === '/client/quotation') {
      const data = await call<QuotationView>('/client/quotation');
      if (current === attempt) quotation.value = data;
    } else if (typeof route.params.siteId === 'string') {
      const data = await call<SiteHistory>('/client/sites/' + route.params.siteId + '/history');
      if (current === attempt) history.value = data;
    } else {
      const data = await call<ClientDashboard>('/client/dashboard');
      if (current === attempt) dashboard.value = data;
    }
  } catch (cause) {
    if (current !== attempt) return;
    error.value = cause instanceof Error ? cause.message : '读取失败';
    if (cause instanceof ApiError && cause.status === 401) emit('error', cause);
  } finally { if (current === attempt) loading.value = false; }
}
onBeforeUnmount(() => { ++attempt; });
watch(() => route.path, load, { immediate: true });
</script>

<template>
  <nav class="client-nav" aria-label="委托方功能"><RouterLink to="/client/dashboard">履约看板</RouterLink><RouterLink to="/client/sites">点位台账</RouterLink><RouterLink to="/client/quotation">分项报价</RouterLink></nav>
  <p v-if="loading" role="status">正在读取…</p>
  <p v-if="error" class="error" role="alert">{{ error }} <button type="button" @click="load">重新读取</button></p>
  <template v-if="dashboard">
    <h1>{{ isSites ? '点位台账' : '委托方履约看板' }}</h1>
    <p>业务日期 {{ dashboard.business_date }} · 本季度 {{ dashboard.quarter_start }} 至 {{ dashboard.quarter_end }}。季度统计按工单计划日期归属，已作废工单已排除。验收与签署分别计数。</p>
    <div v-if="!isSites" class="stats metric-links"><RouterLink v-for="(name, key) in metricLabels" :key="key" :to="{ path: '/client/dashboard', query: { metric: key } }" :aria-current="metric === key ? 'true' : undefined"><strong>{{ dashboard.counts[key] }}</strong><span>{{ name }}{{ key === 'due' ? '（点位）' : '' }}</span></RouterLink></div>
    <section v-if="isSites || dueOnly" class="panel">
      <h2>{{ dueOnly ? '到期或立即清洗点位' : '全部点位' }}</h2>
      <p>周期起算为最近合格清洗的业务完成日期，加点位周期。周期限定 1–{{ DEMO_RULES.maxCycleDays }} 天，当前规则来源为{{ DEMO_RULES.source }}。厚度触发优先处理。</p>
      <p v-if="!shownSites.length">当前没有到期或立即清洗点位。</p>
      <ul class="plain"><li v-for="site in shownSites" :key="site.id" class="ledger-row">
        <div><RouterLink :to="'/client/sites/' + site.id + '/history'"><strong>{{ site.name }}</strong></RouterLink><p>{{ site.address }}</p></div>
        <div><strong>{{ reminderLabels[site.reminder] }}</strong><p>周期 {{ site.cycle_days }} 天 · 到期 {{ site.due_date ?? '待首次成功清洗后起算' }}</p><p>最近合格 {{ site.last_success_date ?? '尚无' }} · {{ site.baseline_source }}</p><p>最新验收 {{ label(site.latest_result) }} · 签署 {{ label(site.latest_signature) }}</p>
          <p v-for="action in site.action_deadlines" :key="action.order_id"><RouterLink :to="'/work-orders/' + action.order_id">{{ action.code }}</RouterLink> · {{ label(action.result) }}期限 {{ action.deadline ?? '待登记' }}{{ action.overdue ? '（已逾期）' : '' }}</p>
          <p v-if="site.initial_task">缺少合格历史。<RouterLink v-if="site.initial_task.work_order_id" :to="'/work-orders/' + site.initial_task.work_order_id">打开初次清洗待办</RouterLink><span v-else>初次清洗待派工</span></p>
          <RouterLink v-for="id in site.immediate_order_ids" :key="id" :to="'/work-orders/' + id">处理测厚触发工单</RouterLink>
        </div>
      </li></ul>
    </section>
    <section v-else class="panel">
      <h2>{{ metricLabels[metric] }}记录 · {{ shownOrders.length }}</h2>
      <p v-if="!shownOrders.length">本季度没有对应工单。</p>
      <ul class="plain"><li v-for="order in shownOrders" :key="order.id" class="ledger-row">
        <div><RouterLink :to="'/work-orders/' + order.id"><strong>{{ order.code }}</strong></RouterLink><p><RouterLink :to="'/client/sites/' + order.site_id + '/history'">{{ order.site_name }} · 历史台账</RouterLink></p><p>计划 {{ order.planned_date }}</p></div>
        <div><p>{{ label(order.execution_state) }} · 验收 {{ label(order.acceptance_result) }} · 签署 {{ label(order.signature_state) }}</p><p v-if="order.parent_id">复洗来源 <RouterLink :to="'/work-orders/' + order.parent_id">{{ order.parent_code }}</RouterLink> · 期限 {{ order.reclean_deadline ?? '待登记' }}</p></div>
      </li></ul>
    </section>
    <section class="panel"><h2>三年保管提示</h2><p>按报告业务完成日期加三个日历年计算，2 月 29 日按目标年有效月末计算。资料应保管不少于三年。演示数据按场次重置或结束安排清理。</p>
      <p v-if="!dashboard.retention.length">当前业务日期尚无达到三年的报告。</p>
      <ul v-else class="plain"><li v-for="report in dashboard.retention" :key="report.id"><RouterLink :to="'/client/sites/' + report.site_id + '/history'">{{ report.site_name }} · {{ report.code }}</RouterLink> · 保管提示日期 {{ report.retention_date }}</li></ul>
    </section>
  </template>
  <template v-if="history">
    <h1>{{ history.site.name }}</h1><p>{{ history.site.address }} · 业务日期 {{ history.business_date }}</p>
    <section class="panel"><h2>清洗与验收概况</h2><dl class="facts"><dt>当前提醒</dt><dd>{{ reminderLabels[history.site.reminder] }}</dd><dt>最近合格日期</dt><dd>{{ history.site.last_success_date ?? '尚无成功清洗历史' }} · {{ history.site.baseline_source }}</dd><dt>清洗周期</dt><dd>{{ history.site.cycle_days }} 天</dd><dt>周期到期</dt><dd>{{ history.site.due_date ?? '首次成功清洗后起算' }}</dd><dt>最新验收与签署</dt><dd>{{ label(history.site.latest_result) }} · {{ label(history.site.latest_signature) }}</dd></dl>
      <p v-for="action in history.site.action_deadlines" :key="action.order_id"><RouterLink :to="'/work-orders/' + action.order_id">{{ action.code }}</RouterLink> · {{ label(action.result) }}期限 {{ action.deadline ?? '待登记' }}{{ action.overdue ? '（已逾期）' : '' }}</p><SiteQr :site-id="history.site.id" />
    </section>
    <section class="panel"><h2>历次工单与复洗链</h2><ul class="plain"><li v-for="order in history.orders" :key="order.id"><RouterLink :to="'/work-orders/' + order.id">{{ order.code }}</RouterLink> · 计划 {{ order.planned_date }} · {{ label(order.execution_state) }} · {{ label(order.acceptance_result) }} · {{ label(order.signature_state) }}<p v-if="order.parent_id">源工单 <RouterLink :to="'/work-orders/' + order.parent_id">{{ order.parent_code }}</RouterLink> · 复洗期限 {{ order.reclean_deadline }}</p></li></ul></section>
    <section class="panel"><h2>历史报告与单次档案</h2><p v-if="!history.reports.length">尚无已出具的报告。</p><article v-for="report in history.reports" :key="report.id" class="history-report">
      <h3>{{ report.code }} · V{{ report.version }} · {{ label(report.status) }}</h3><p>业务完成 {{ report.business_date }} · 实际生成 {{ actualTime(report.generated_at) }}（北京时间）</p><p>验收 {{ label(report.result) }} · 签署 {{ label(report.signature_state) }}<span v-if="report.deadline"> · 复洗或补验期限 {{ report.deadline }}</span></p><p>{{ report.reason }}</p><p>三年保管提示 {{ report.retention_date }}{{ report.retention_due ? '（已到提示日期）' : '' }}</p>
      <div class="actions"><RouterLink :to="'/work-orders/' + report.work_order_id">查看作业与证据</RouterLink><template v-if="report.status === 'issued'"><a :href="'/api/documents/' + report.id + '/report'" target="_blank" rel="noopener">下载原报告</a><a :href="'/api/reports/' + report.id + '/archive'">下载本次完整档案</a></template></div>
      <ul class="plain"><li v-for="posting in history.postings.filter(row => row.report_id === report.id)" :key="posting.id">张贴补充 #{{ posting.sequence }} · {{ posting.state === 'posted' ? '已张贴' : '无法张贴' }} · {{ posting.location }} · {{ posting.recorder }} · {{ actualTime(posting.created_at) }}（北京时间） <a :href="'/api/posting-records/' + posting.id + '/pdf'" target="_blank" rel="noopener">下载补充记录</a></li></ul>
    </article></section>
  </template>
  <section v-if="quotation" class="panel"><h1>分项报价</h1><p>{{ quotation.title }}</p><p class="notice">{{ quotation.notice }}</p>
    <div v-for="group in [{ title: '清洗作业费', lines: quotation.cleaning, subtotal: quotation.cleaningSubtotalFen }, { title: '新增服务费', lines: quotation.services, subtotal: quotation.servicesSubtotalFen }]" :key="group.title"><h2>{{ group.title }}</h2><div class="table-scroll"><table class="quote-table"><thead><tr><th scope="col">项目</th><th scope="col">数量</th><th scope="col">单价（元）</th><th scope="col">金额（元）</th></tr></thead><tbody><tr v-for="line in group.lines" :key="line.name"><td>{{ line.name }}</td><td>{{ line.quantity }} {{ line.unit }}</td><td>{{ money(line.unitPriceFen) }}</td><td>{{ money(line.amountFen) }}</td></tr></tbody><tfoot><tr><th colspan="3" scope="row">{{ group.title }}小计</th><td>{{ money(group.subtotal) }}</td></tr></tfoot></table></div></div>
    <p class="quote-total">合计 ¥{{ money(quotation.totalFen) }} <small>演示金额</small></p><h2>软件服务计提说明</h2><p>{{ quotation.accrual.explanation }}</p><p>{{ quotation.accrual.basis }} ¥{{ money(quotation.accrual.basisFen) }} × {{ quotation.accrual.basisPoints / 100 }}% = ¥{{ money(quotation.accrual.amountFen) }}。合计按清洗作业费与新增服务费两个小计相加。</p>
  </section>
</template>
