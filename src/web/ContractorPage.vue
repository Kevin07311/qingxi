<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { ApiError, call } from './api';
import { contractorProcess, facilityOptions, standardSections } from './contractorContent';
import TraceCodeCard from './TraceCodeCard.vue';

interface Company { id: string; name: string; qualification: string }
interface SiteItem { id: string; trace_site_id: string; name: string; address: string; business_type: string; has_trace_code: boolean }
interface StaffAccount { id: string; username: string; display_name: string; account_role: string; status: string }
interface Application {
  id: string; store_name: string; address: string; contact_name: string; contact_phone: string; business_type: string;
  facilities: Record<string, unknown>; status: 'pending' | 'approved' | 'rejected'; review_note: string;
  trace_site_id: string | null; created_at: string;
}
interface StoreRequest {
  id: string; trace_site_id: string; store_name: string; address: string; contact_name: string; contact_phone: string;
  preferred_date: string; note: string; status: 'pending' | 'accepted' | 'rejected'; review_note: string; work_order_id: string | null; created_at: string;
}
const emit = defineEmits<{ error: [cause: unknown] }>();
const company = ref<Company>();
const sites = ref<SiteItem[]>([]);
const staff = ref<StaffAccount[]>([]);
const applications = ref<Application[]>([]);
const storeRequests = ref<StoreRequest[]>([]);
const requestNotes = ref<Record<string, string>>({});
const assignees = ref<Record<string, string>>({});
const selectedCode = ref<{ id: string; name: string; address: string }>();
const loading = ref(true);
const busy = ref(false);
const error = ref('');
const message = ref('');
const activeStep = ref(0);
const reviewNotes = ref<Record<string, string>>({});
const statusLabels = { pending: '待审核', approved: '已发码', rejected: '已驳回' } as const;
const requestLabels = { pending: '待接单', accepted: '已接单', rejected: '已婉拒' } as const;
const businessTypes = ['湘菜', '烧烤', '蒸煮烘焙', '轻餐饮', '其他餐饮类型'];
const blankForm = () => ({ storeName: '', address: '', contactName: '', contactPhone: '', businessType: '', facilities: {} as Record<string, boolean> });
const form = ref(blankForm());
let requestId = crypto.randomUUID();
watch(form, () => { requestId = crypto.randomUUID(); }, { deep: true });
const pendingCount = computed(() => applications.value.filter(row => row.status === 'pending').length);
const codeCount = computed(() => new Set([
  ...sites.value.filter(row => row.has_trace_code).map(row => row.trace_site_id),
  ...applications.value.filter(row => row.status === 'approved' && row.trace_site_id).map(row => row.trace_site_id),
]).size);

function failure(cause: unknown) {
  error.value = cause instanceof Error ? cause.message : '履约公司页面操作失败';
  if (cause instanceof ApiError && cause.status === 401) emit('error', cause);
}
async function load() {
  error.value = '';
  try {
    const [profileResult, siteResult, applicationResult, requestResult, accountResult] = await Promise.all([
      call<{ company: Company }>('/contractor/profile'),
      call<{ sites: SiteItem[] }>('/contractor/sites'),
      call<{ items: Application[] }>('/contractor/site-applications'),
      call<{ items: StoreRequest[] }>('/contractor/store-requests'),
      call<{ accounts: StaffAccount[] }>('/accounts'),
    ]);
    company.value = profileResult.company;
    sites.value = siteResult.sites;
    applications.value = applicationResult.items;
    storeRequests.value = requestResult.items;
    staff.value = accountResult.accounts.filter(row => row.account_role === 'staff' && row.status === 'active');
  } catch (cause) { failure(cause); }
  finally { loading.value = false; }
}
async function submitApplication() {
  if (busy.value) return;
  if (!Object.values(form.value.facilities).some(Boolean)) { error.value = '请至少选择一项排烟设施。'; return; }
  busy.value = true; error.value = ''; message.value = '';
  try {
    const result = await call<{ application: Application; replayed: boolean }>('/contractor/site-applications', {
      ...form.value, facilities: Object.fromEntries(Object.entries(form.value.facilities).filter(([, selected]) => selected)), requestId,
    });
    message.value = (result.replayed ? '已返回此前提交的申请：' : '门店申请已提交：') + result.application.store_name;
    form.value = blankForm();
    await load();
  } catch (cause) { failure(cause); }
  finally { busy.value = false; }
}
async function review(application: Application, action: 'approve' | 'reject') {
  if (busy.value) return;
  const reviewNote = reviewNotes.value[application.id] ?? '';
  if (action === 'reject' && !reviewNote.trim()) { error.value = '驳回申请时需要填写原因。'; return; }
  busy.value = true; error.value = ''; message.value = '';
  try {
    const result = await call<{ status: string; traceSiteId: string | null }>(`/contractor/site-applications/${application.id}/review`, {
      action, reviewNote, requestId: crypto.randomUUID(),
    });
    message.value = action === 'approve' ? '审核通过，门店长期溯源码已生成。' : '申请已驳回，门店可根据原因修改后重新提交。';
    if (result.traceSiteId) selectedCode.value = { id: result.traceSiteId, name: application.store_name, address: application.address };
    await load();
  } catch (cause) { failure(cause); }
  finally { busy.value = false; }
}
function showCode(id: string, name: string, address: string) { selectedCode.value = { id, name, address }; }
const pendingRequests = computed(() => storeRequests.value.filter(row => row.status === 'pending').length);
async function reviewRequest(item: StoreRequest, action: 'accept' | 'reject') {
  if (busy.value) return;
  const reviewNote = requestNotes.value[item.id] ?? '';
  if (action === 'reject' && !reviewNote.trim()) { error.value = '婉拒预约时需要填写原因。'; return; }
  busy.value = true; error.value = ''; message.value = '';
  try {
    await call<{ status: string; workOrderId: string | null }>(`/contractor/store-requests/${item.id}/review`, {
      action, reviewNote, responsiblePerson: staff.value.find(row => row.id === assignees.value[item.id])?.display_name ?? '', assignedAccountId: assignees.value[item.id] || null, requestId: crypto.randomUUID(),
    });
    message.value = action === 'accept' ? '已接单，预约清洗工单已生成。' : '预约已婉拒。';
    await load();
  } catch (cause) { failure(cause); }
  finally { busy.value = false; }
}
onMounted(load);
</script>

<template>
  <div class="contractor-page">
    <section class="contractor-hero">
      <div>
        <p class="eyebrow">履约公司 · 一店一码</p>
        <h1>{{ company?.name ?? '履约公司服务中心' }}</h1>
        <p>免费申请门店溯源码，统一管理清洗申请、长期门店档案和标准作业资料。</p>
        <p v-if="company" class="contractor-qualification">{{ company.qualification }} · 服务区域：湖南省内演示服务</p>
      </div>
      <div class="contractor-hero-actions">
        <a class="primary" href="#contractor-apply">免费申请门店码</a>
        <a class="ghost" href="#contractor-codes">查看门店二维码</a>
        <RouterLink class="ghost" to="/consult">在线咨询</RouterLink>
      </div>
    </section>

    <p v-if="loading" class="panel" role="status">正在读取履约公司和门店档案…</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="message" class="success" role="status">{{ message }}</p>

    <div v-if="!loading" class="stats contractor-stats">
      <div><strong>{{ sites.length }}</strong><span>已接入门店</span></div>
      <div><strong>{{ pendingCount }}</strong><span>待审核申请</span></div>
      <div><strong>{{ pendingRequests }}</strong><span>待接单预约</span></div>
      <div><strong>{{ codeCount }}</strong><span>有效长期码</span></div>
    </div>

    <nav class="contractor-anchor-nav" aria-label="履约公司页面导航">
      <a href="#contractor-apply">门店申请</a><a href="#contractor-requests">预约接单</a><a href="#contractor-codes">二维码</a><a href="#contractor-process">标准流程</a><a href="#contractor-materials">标准资料</a>
    </nav>

    <section id="contractor-apply" class="panel">
      <div class="contractor-section-heading"><div><p class="eyebrow">免费申请</p><h2>门店申请</h2><p class="muted">提交门店和设施资料，审核通过后自动建立长期门店档案并生成二维码。</p></div></div>
      <div class="contractor-application-grid">
        <form class="contractor-form" @submit.prevent="submitApplication">
          <h3>新增门店申请</h3>
          <div class="contractor-form-grid">
            <label>门店名称<input v-model="form.storeName" required minlength="2" maxlength="120" placeholder="例如：示例餐饮店" autocomplete="organization"></label>
            <label>餐饮类型<select v-model="form.businessType" required><option value="" disabled>请选择</option><option v-for="type in businessTypes" :key="type">{{ type }}</option></select></label>
          </div>
          <label>经营地址<textarea v-model="form.address" required minlength="2" maxlength="240" placeholder="请输入门店详细地址" autocomplete="street-address"></textarea></label>
          <div class="contractor-form-grid">
            <label>联系人<input v-model="form.contactName" required maxlength="80" autocomplete="name"></label>
            <label>联系电话<input v-model="form.contactPhone" type="tel" required minlength="5" maxlength="30" autocomplete="tel"></label>
          </div>
          <fieldset><legend>排烟设施（可多选）</legend><div class="contractor-facilities"><label v-for="facility in facilityOptions" :key="facility.key"><input v-model="form.facilities[facility.key]" type="checkbox"><span>{{ facility.label }}</span></label></div></fieldset>
          <button class="primary" :disabled="busy">{{ busy ? '正在提交…' : '免费提交申请' }}</button>
        </form>
        <div class="contractor-application-list">
          <h3>申请记录</h3>
          <p v-if="!applications.length" class="muted">暂无门店申请。提交后可在此审核和查看发码结果。</p>
          <article v-for="item in applications" :key="item.id" class="contractor-application">
            <div class="contractor-application-title"><div><strong>{{ item.store_name }}</strong><small>{{ item.address }}</small></div><span class="state">{{ statusLabels[item.status] }}</span></div>
            <p>{{ item.business_type }} · {{ item.contact_name }} · {{ item.contact_phone }}</p>
            <p v-if="item.review_note" class="muted">审核意见：{{ item.review_note }}</p>
            <div v-if="item.status === 'pending'" class="contractor-review">
              <label>审核意见<textarea v-model="reviewNotes[item.id]" maxlength="500" placeholder="通过时可选；驳回时必填"></textarea></label>
              <div class="actions"><button class="primary" type="button" :disabled="busy" @click="review(item, 'approve')">审核并发放门店码</button><button class="danger" type="button" :disabled="busy" @click="review(item, 'reject')">驳回申请</button></div>
            </div>
            <button v-else-if="item.status === 'approved' && item.trace_site_id" class="ghost" type="button" @click="showCode(item.trace_site_id!, item.store_name, item.address)">查看门店二维码</button>
          </article>
        </div>
      </div>
    </section>

    <section id="contractor-requests" class="panel">
      <div class="contractor-section-heading"><div><p class="eyebrow">预约清洗</p><h2>门店预约接单</h2><p class="muted">门店负责人扫描门店码后提交预约；履约公司接单后生成清洗工单，并分派施工负责人。</p></div></div>
      <p v-if="!storeRequests.length" class="muted">暂无门店预约。门店在扫码页切换为门店负责人身份后即可预约。</p>
      <article v-for="item in storeRequests" :key="item.id" class="contractor-application">
        <div class="contractor-application-title"><div><strong>{{ item.store_name }} · {{ item.preferred_date }}</strong><small>{{ item.address }} · {{ item.contact_name }} · {{ item.contact_phone }}</small></div><span class="state">{{ requestLabels[item.status] }}</span></div>
        <p v-if="item.note" class="muted">备注：{{ item.note }}</p>
        <p v-if="item.review_note" class="muted">处理意见：{{ item.review_note }}</p>
        <p v-if="item.work_order_id" class="muted">已生成工单：<RouterLink :to="'/work-orders/' + item.work_order_id">查看工单</RouterLink></p>
        <div v-if="item.status === 'pending'" class="contractor-review">
          <div class="contractor-form-grid">
            <label>施工负责人<input v-model="assignees[item.id]" maxlength="80" placeholder="可选，默认待派工"></label>
            <label>处理意见<textarea v-model="requestNotes[item.id]" maxlength="500" placeholder="接单时可选；婉拒时必填"></textarea></label>
          </div>
          <div class="actions"><button class="primary" type="button" :disabled="busy" @click="reviewRequest(item, 'accept')">接单并生成工单</button><button class="danger" type="button" :disabled="busy" @click="reviewRequest(item, 'reject')">婉拒预约</button></div>
        </div>
      </article>
    </section>

    <section id="contractor-codes" class="panel">
      <div class="contractor-section-heading"><div><p class="eyebrow">长期档案</p><h2>门店二维码</h2><p class="muted">一店一个长期码，可用于门店身份识别和公开溯源。任何人扫码即可查看该门店的清洗记录。</p></div></div>
      <h3>已接入门店</h3>
      <p v-if="!sites.length" class="muted">暂无已接入门店。门店申请审核通过后，可先在申请记录中查看长期码。</p>
      <ul v-else class="rows contractor-site-list">
        <li v-for="site in sites" :key="site.id"><div><strong>{{ site.name }}</strong><small>{{ site.address }} · {{ site.business_type }}</small></div><span class="state">{{ site.has_trace_code ? '长期码有效' : '尚未发码' }}</span><button v-if="site.has_trace_code" class="ghost" type="button" @click="showCode(site.trace_site_id, site.name, site.address)">查看门店码</button></li>
      </ul>
      <TraceCodeCard v-if="selectedCode" :key="selectedCode.id" :trace-site-id="selectedCode.id" :name="selectedCode.name" :address="selectedCode.address" @error="emit('error', $event)" @close="selectedCode = undefined" />
    </section>

    <section id="contractor-process" class="panel">
      <p class="eyebrow">标准作业</p><h2>标准流程</h2><p class="muted">从免费申请到归档巡检，门店、施工人员和履约公司使用同一个长期门店码。</p>
      <ol class="contractor-process"><li v-for="(item, index) in contractorProcess" :key="item.step"><button type="button" :aria-expanded="activeStep === index" @click="activeStep = index"><span>{{ item.step }}</span><strong>{{ item.name }}</strong></button></li></ol>
      <div class="contractor-process-detail"><h3>{{ contractorProcess[activeStep]?.name }}</h3><p>{{ contractorProcess[activeStep]?.description }}</p></div>
    </section>

    <section id="contractor-materials" class="panel">
      <p class="eyebrow">资料中心</p><h2>标准资料</h2>
      <p class="notice">以下包含客户需求整理摘要，并非正式法规原文。配置清洗周期或对外宣传前，必须对照现行正式标准核验。</p>
      <details v-for="section in standardSections" :key="section.id">
        <summary>{{ section.category }} · {{ section.title }}</summary>
        <p>{{ section.summary }}</p><ul class="plain"><li v-for="item in section.items" :key="item">{{ item }}</li></ul>
      </details>
    </section>
  </div>
</template>
