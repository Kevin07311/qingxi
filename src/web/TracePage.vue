<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { DEMO_NOTICE, labels, type SessionView } from '../shared/domain';
import { ApiError, assetUrl, call } from './api';
import SignaturePad from './SignaturePad.vue';
import { uploadSignature } from './signatureUpload';
import WorkOrderDetail from './WorkOrderDetail.vue';
import type { WorkOrderDetailData } from './workOrderTypes';
import { facilityOptions } from './contractorContent';

type Session = SessionView & { role: 'participant' | 'organizer'; actor?: 'staff' | 'store'; storeTraceSiteId?: string | null; accountRole?: 'company_admin' | 'staff' | 'store' | null }; 
interface PublicRecord { code: string; reportId: string; date: string | null; result: string | null; company: string; documents: Array<{ kind: string; url: string }>; media: Array<{ label: string; url: string }> }
interface PublicView {
  site: { traceSiteId: string; name: string; address: string; businessType: string };
  company: { name: string; qualification: string } | null;
  application: { contactName: string; contactPhone: string; facilities: Record<string, unknown>; reviewNote: string; createdAt: string } | null;
  siteRecord: { code: string; cleaningScope: string; manager: string; cycleDays: number | null } | null;
  companyOfLatestReport: string;
  standard: string;
  cycleDays: number | null;
  lastCleaningDate: string | null;
  suggestedNextDate: string | null;
  cycleStatus: 'normal' | 'due_soon' | 'overdue' | 'no_record';
  latestResult: string | null;
  orders: TraceOrder[];
  requests: StoreRequest[];
  reports: PublicRecord[];
}
interface StoreRequest { id: string; contact_name: string; contact_phone: string; preferred_date: string; note: string; status: 'pending' | 'accepted' | 'rejected'; review_note: string; work_order_id: string | null; created_at: string }
interface TraceOrder { id: string; code: string; scenario: string; trace_site_id?: string; site_id?: string; site_name: string; execution_state: string; acceptance_result: string; signature_state: string; planned_date: string; version: number; media_count: number }
interface StoreOverview {
  site: { id: string; code: string; name: string; address: string; businessType: string } | null;
  requests: StoreRequest[];
  orders: TraceOrder[];
  latest: { code: string; businessDate: string; result: string; signatureState: string } | null;
}
interface Overview { sites: Array<{ id: string; trace_site_id: string }>; orders: TraceOrder[] }

const props = defineProps<{ traceCode: string; orderId?: string; session?: Session }>();
const emit = defineEmits<{ session: [patch: Partial<Session>]; error: [cause: unknown] }>();
const password = ref('');
const loginRole = ref<'participant' | 'organizer'>('participant');
const publicView = ref<PublicView>();
const orderDetail = ref<WorkOrderDetailData>();
const overview = ref<Overview>();
const store = ref<StoreOverview>();
const traceSiteId = ref('');
const loading = ref(true);const busy = ref(false);
const error = ref('');
const message = ref('');
const checkinName = ref('');
const signers = ref<Record<string, string>>({});
const signaturePads = ref<Record<string, { png: () => string | null; clear: () => void }>>({});
const blankReservation = () => ({ contactName: '', contactPhone: '', preferredDate: '', note: '' });
const reservation = ref(blankReservation());
const requestLabels = { pending: '待履约公司接单', accepted: '已接单', rejected: '已婉拒' } as const;
const resultLabels: Record<string, string> = { pass: '合格', fail: '不合格', incomplete: '待补验' };
const cycleLabels: Record<string, string> = { normal: '周期正常', due_soon: '临近清洗（7天内）', overdue: '已逾期', no_record: '暂无合格记录' };
const documentLabels: Record<string, string> = { report: '验收报告 PDF', certificate_a4: '记录证明 A4 PDF', certificate_label: '记录证明标签 PDF' };
const facilityNames = (facilities: Record<string, unknown>) => facilityOptions.filter(item => facilities[item.key] === true).map(item => item.label).join('、');

const fixedAccount = computed(() => props.session?.accountRole === 'staff' || props.session?.accountRole === 'store');
const accountRoleLabel = computed(() => props.session?.accountRole === 'company_admin' ? '公司管理员' : props.session?.accountRole === 'staff' ? '施工人员账号' : props.session?.accountRole === 'store' ? '门店账号' : null);
const isStaff = computed(() => props.session?.role === 'participant' && (props.session.accountRole === 'staff' || (props.session.accountRole == null && props.session.actor !== 'store')));
const isStore = computed(() => props.session?.role === 'participant' && (props.session.accountRole === 'store' || (props.session.accountRole == null && props.session.actor === 'store')) && props.session?.storeTraceSiteId === publicView.value?.site.traceSiteId);
const storeElsewhere = computed(() => props.session?.role === 'participant' && (props.session.accountRole === 'store' || (props.session.accountRole == null && props.session.actor === 'store')) && !isStore.value);
// 施工人员登录后，从公司总览里取本店工单。
const staffOrders = computed(() => overview.value?.orders.filter(row => row.trace_site_id === traceSiteId.value) ?? []);
const orders = computed(() => (isStore.value ? store.value?.orders : isStaff.value ? staffOrders.value : []) ?? []);
const assignedOrders = computed(() => orders.value.filter(row => row.execution_state === 'assigned'));
const signableOrders = computed(() => orders.value.filter(row => row.execution_state === 'pending_signature' && row.signature_state === 'contractor_signed'));

function failure(cause: unknown) {
  error.value = cause instanceof Error ? cause.message : '操作暂未完成';
  if (cause instanceof ApiError && cause.status === 401) emit('error', cause);
}
async function load() {
  error.value = '';
  try {
    const view = await call<PublicView>('/public/trace-sites/' + props.traceCode);
    publicView.value = view;
    traceSiteId.value = view.site.traceSiteId;
    // 扫码页内的工单详情：匿名也可读取，与本店履约公司看到的范围相同（只读）。
    orderDetail.value = props.orderId ? await call<WorkOrderDetailData>('/work-orders/' + props.orderId) : undefined;
    if (isStaff.value) overview.value = await call<Overview>('/overview');
    else if (isStore.value) store.value = await call<StoreOverview>('/store/overview');
  } catch (cause) { failure(cause); }
  finally { loading.value = false; }
}
async function login() {
  if (busy.value) return;
  busy.value = true; error.value = ''; message.value = '';
  try {
    emit('session', await call<Partial<Session>>('/login', { password: password.value, role: loginRole.value }));
    password.value = '';
    message.value = '已进入演示场次，可以办理预约、签到与验收。';
  } catch (cause) { failure(cause); }
  finally { busy.value = false; }
}
async function switchActor(actor: 'staff' | 'store') {
  if (busy.value) return;
  busy.value = true; error.value = '';
  try {
    const result = await call<{ actor: 'staff' | 'store'; storeTraceSiteId: string | null }>('/session/actor', actor === 'store' ? { actor, traceCode: props.traceCode } : { actor });
    emit('session', { role: 'participant', actor: result.actor, storeTraceSiteId: result.storeTraceSiteId });
    message.value = actor === 'store' ? '已切换为门店负责人，可预约清洗和确认验收。' : '已切换为施工人员。';
  } catch (cause) { failure(cause); }
  finally { busy.value = false; }
}
async function checkin(order: TraceOrder) {
  if (busy.value) return;
  if (!checkinName.value.trim()) { error.value = '请填写签到人姓名。'; return; }
  busy.value = true; error.value = ''; message.value = '';
  try {
    await call(`/work-orders/${order.id}/actions/verify_site`, { traceCode: props.traceCode, checkedInBy: checkinName.value, requestId: crypto.randomUUID(), expectedVersion: order.version });
    message.value = '签到成功：' + checkinName.value + ' 已在门店完成扫码签到。';
    await load();
  } catch (cause) { failure(cause); }
  finally { busy.value = false; }
}
async function reserve() {
  if (busy.value) return;
  busy.value = true; error.value = ''; message.value = '';
  try {
    const result = await call<{ request: StoreRequest; replayed: boolean }>('/store/requests', { ...reservation.value, requestId: crypto.randomUUID() });
    message.value = (result.replayed ? '已返回此前提交的预约：' : '预约已提交，等待履约公司接单：') + result.request.preferred_date;
    reservation.value = blankReservation();
    await load();
  } catch (cause) { failure(cause); }
  finally { busy.value = false; }
}
async function confirmAcceptance(order: TraceOrder) {
  if (busy.value) return;
  const signerName = signers.value[order.id]?.trim();
  if (!signerName) { error.value = '请填写验收负责人姓名。'; return; }
  busy.value = true; error.value = ''; message.value = '';
  try {
    const image = signaturePads.value[order.id]?.png();
    const signatureImage = image ? await uploadSignature(order.id, image) : undefined;
    await call(`/work-orders/${order.id}/actions/sign`, { party: 'client', name: signerName, signatureImage, requestId: crypto.randomUUID(), expectedVersion: order.version });
    message.value = '验收已确认，清洗报告正在生成。';
    delete signers.value[order.id];
    signaturePads.value[order.id]?.clear();
    await load();
  } catch (cause) { failure(cause); }
  finally { busy.value = false; }
}
function videoNotice() { error.value = '演示版暂不上传视频，图片可在工单详情中上传。'; }
watch(() => props.session, load);
watch(() => props.orderId, load);
onMounted(load);
</script>

<template>
  <div class="trace-page">
    <section class="trace-hero">
      <div>
        <p class="eyebrow">一店一码 · 门店清洗档案</p>
        <h1>{{ publicView?.site.name ?? '门店溯源' }}</h1>
        <p v-if="publicView" class="trace-hero-meta">{{ publicView.site.address }} · {{ publicView.site.businessType }}</p>
        <p v-if="publicView?.company?.name ?? publicView?.companyOfLatestReport" class="trace-hero-meta">清洗服务单位：{{ publicView.company?.name ?? publicView.companyOfLatestReport }}<span v-if="publicView?.company?.qualification"> · {{ publicView.company.qualification }}</span></p>
      </div>
      <div v-if="publicView" class="trace-identity">
        <span class="state">{{ accountRoleLabel ?? (isStore ? '门店负责人' : isStaff ? '施工人员' : storeElsewhere ? '其他门店负责人' : '访客 · 只读') }}</span>
      </div>
    </section>

    <p v-if="loading" class="panel" role="status">正在读取门店档案…</p>
    <template v-else-if="orderId">
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <WorkOrderDetail v-if="orderDetail" :detail="orderDetail" readonly :back-to="'/s/' + traceCode" />
    </template>
    <template v-else-if="publicView">
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="message" class="success" role="status">{{ message }}</p>

      <div class="stats trace-stats">
        <div><strong>{{ publicView.orders.length }}</strong><span>清洗工单</span></div>
        <div><strong>{{ publicView.reports.length }}</strong><span>已出具报告</span></div>
        <div><strong>{{ publicView.lastCleaningDate ?? '—' }}</strong><span>最近清洗</span></div>
        <div><strong>{{ publicView.suggestedNextDate ?? '—' }}</strong><span>建议下次清洗</span></div>
        <div><strong>{{ cycleLabels[publicView.cycleStatus] }}</strong><span>清洗周期（按北京时间自然日）</span></div>
      </div>

      <section class="panel">
        <h2>门店档案</h2>
        <dl class="facts">
          <dt>清洗服务单位</dt><dd>{{ (publicView.company?.name ?? publicView.companyOfLatestReport) || '—' }}<span v-if="publicView.company?.qualification"> · {{ publicView.company.qualification }}</span></dd>
          <template v-if="publicView.siteRecord">
            <dt>门店编号</dt><dd>{{ publicView.siteRecord.code }}</dd>
            <dt>清洗范围</dt><dd>{{ publicView.siteRecord.cleaningScope }}</dd>
            <dt>门店负责人</dt><dd>{{ publicView.siteRecord.manager }}</dd>
          </template>
          <template v-if="publicView.application">
            <dt>申请联系人</dt><dd>{{ publicView.application.contactName }} · {{ publicView.application.contactPhone }}</dd>
            <dt>排烟设施</dt><dd>{{ facilityNames(publicView.application.facilities) || '未登记' }}</dd>
            <dt>接入时间</dt><dd>{{ publicView.application.createdAt }}</dd>
          </template>
        </dl>
      </section>

      <section class="panel">
        <h2>本店工单</h2>
        <p class="muted">匿名访客可查看本店全部工单的点位核验、安全清单、作业记录、测厚、影像、验收、隐患处置、签署和报告原文，查看范围与履约公司相同；办理业务仍需登录。</p>
        <p v-if="!publicView.orders.length" class="muted">暂无工单。</p>
        <ul class="rows trace-orders">
          <li v-for="order in publicView.orders" :key="order.id">
            <div><strong>{{ order.code }} · {{ labels[order.execution_state] ?? order.execution_state }}</strong><small>{{ order.planned_date }} · 影像 {{ order.media_count }} 张 · {{ labels[order.acceptance_result] ?? order.acceptance_result }} · {{ labels[order.signature_state] ?? order.signature_state }}</small></div>
            <div class="actions"><RouterLink class="ghost button-link" :to="'/s/' + traceCode + '/work-orders/' + order.id">查看工单详情</RouterLink></div>
          </li>
        </ul>
      </section>

      <section v-if="publicView.requests.length" class="panel">
        <h2>预约记录</h2>
        <ul class="rows">
          <li v-for="item in publicView.requests" :key="item.id"><div><strong>{{ item.preferred_date }} · {{ item.contact_name }} · {{ item.contact_phone }}</strong><small>{{ item.note || '无备注' }}</small></div><span class="state">{{ requestLabels[item.status] }}</span><span v-if="item.review_note" class="muted">{{ item.review_note }}</span></li>
        </ul>
      </section>

      <section class="panel">
        <h2>已出具报告</h2>
        <p class="muted">按执行标准 {{ publicView.standard }} 记录。周期依据最近一次合格报告日期及 {{ publicView.cycleDays ?? '—' }} 天周期计算；临近提醒按北京时间自然日计算。历代次报告均可查，当前场次的报告可下载验收报告、两种记录证明和清洗影像。</p>
        <p v-if="publicView.latestResult === 'fail'" class="error" role="status">最近一份报告验收未通过，请按报告结论完成整改并安排复验。</p>
        <ul class="rows">
          <li v-for="record in publicView.reports" :key="record.code">
            <div><strong>{{ record.date ?? '日期未记录' }} · {{ resultLabels[record.result ?? ''] ?? record.result ?? '结论未记录' }}</strong><small>{{ record.company }} · {{ record.code }}</small>
              <div v-if="record.documents.length" class="actions">
                <a v-for="doc in record.documents" :key="doc.kind" class="ghost button-link" :href="doc.url">{{ documentLabels[doc.kind] ?? doc.kind }}</a>
                <a v-if="record.documents.length === 3" class="ghost button-link" :href="assetUrl('/reports/' + record.reportId + '/archive')">下载完整档案 ZIP</a>
              </div>
              <div v-if="record.media.length" class="actions trace-public-media"><a v-for="image in record.media.slice(0, 8)" :key="image.url" class="ghost button-link" :href="image.url" target="_blank" rel="noreferrer">{{ image.label }}</a></div>
              <details v-if="record.media.length > 8"><summary>全部 {{ record.media.length }} 张清洗影像</summary><div class="actions trace-public-media"><a v-for="image in record.media.slice(8)" :key="image.url" class="ghost button-link" :href="image.url" target="_blank" rel="noreferrer">{{ image.label }}</a></div></details>
              <small v-else class="muted">此报告快照未收录可查看的影像。</small>
            </div>
          </li>
        </ul>
        <p v-if="!publicView.reports.length" class="muted">暂无已出具的清洗报告。</p>
      </section>

      <section v-if="!session" class="panel">
        <h2>登录后办理业务</h2>
        <p class="muted">门店负责人可预约清洗、确认验收；施工人员可扫码签到、上传影像。请输入场次口令进入。</p>
        <form class="form-stack trace-login" @submit.prevent="login">
        <label v-if="!fixedAccount">进入身份<select v-model="loginRole"><option value="participant">演示访客</option><option value="organizer">组织者</option></select></label>
          <label>场次口令<input v-model="password" type="password" autocomplete="current-password" required maxlength="200"></label>
          <button class="primary" :disabled="busy">{{ busy ? '正在进入…' : '进入场次' }}</button>
        </form>
      </section>

      <template v-else-if="session.role === 'participant'">
        <section v-if="isStore" class="panel">
          <h2>预约清洗</h2>
          <form class="form-stack trace-reservation" @submit.prevent="reserve">
            <div class="contractor-form-grid">
              <label>联系人<input v-model="reservation.contactName" required maxlength="80"></label>
              <label>联系电话<input v-model="reservation.contactPhone" type="tel" required minlength="5" maxlength="30"></label>
            </div>
            <div class="contractor-form-grid">
              <label>期望上门日期<input v-model="reservation.preferredDate" type="date" required></label>
              <label>备注<input v-model="reservation.note" maxlength="500" placeholder="可选"></label>
            </div>
            <button class="primary" :disabled="busy">{{ busy ? '正在提交…' : '提交预约' }}</button>
          </form>
          <h3>预约记录</h3>
          <p v-if="!store?.requests.length" class="muted">暂无预约记录。</p>
          <ul class="rows">
            <li v-for="item in store?.requests" :key="item.id"><div><strong>{{ item.preferred_date }} · {{ item.contact_name }}</strong><small>{{ item.note || '无备注' }}</small></div><span class="state">{{ requestLabels[item.status] }}</span><span v-if="item.review_note" class="muted">{{ item.review_note }}</span></li>
          </ul>
        </section>

        <section class="panel">
          <h2>本店订单</h2>
          <p v-if="!orders.length" class="muted">暂无工单。{{ isStore ? '提交预约后，履约公司接单即生成工单。' : '' }}</p>
          <ul class="rows trace-orders">
            <li v-for="order in orders" :key="order.id">
              <div><strong>{{ order.code }} · {{ labels[order.execution_state] ?? order.execution_state }}</strong><small>{{ order.planned_date }} · 影像 {{ order.media_count }} 张<span v-if="order.signature_state !== 'pending'"> · {{ labels[order.signature_state] }}</span></small></div>
              <div class="actions">
                <RouterLink v-if="!isStore || order.execution_state !== 'assigned'" class="ghost button-link" :to="'/work-orders/' + order.id">{{ isStore ? '查看清洗影像' : '继续作业 / 上传影像' }}</RouterLink>
                <button class="ghost" type="button" @click="videoNotice">上传视频</button>
              </div>
            </li>
          </ul>
        </section>

        <section v-if="isStore && signableOrders.length" class="panel">
          <h2>验收签字</h2>
          <ul class="rows">
            <li v-for="order in signableOrders" :key="order.id">
              <div>
                <strong>{{ order.code }}</strong><small>清洗方已签字，请门店验收负责人确认。</small>
                <label class="trace-sign-name">验收负责人<input v-model="signers[order.id]" required maxlength="80"></label>
                <SignaturePad :ref="(element: unknown) => { if (element) signaturePads[order.id] = element as { png: () => string | null; clear: () => void }; }" label="请验收负责人手写签名" />
                <div class="actions"><button class="primary" type="button" :disabled="busy" @click="confirmAcceptance(order)">确认验收并签字</button></div>
              </div>
            </li>
          </ul>
        </section>

        <section v-if="isStaff && assignedOrders.length" class="panel">
          <h2>扫码签到</h2>
          <p class="muted">到店后使用门店长期码签到，记录签到人、时间和门店码编号。</p>
          <ul class="rows">
            <li v-for="order in assignedOrders" :key="order.id">
              <div>
                <strong>{{ order.code }} · {{ order.planned_date }}</strong>
                <label class="trace-sign-name">签到人<input v-model="checkinName" required maxlength="80"></label>
                <div class="actions"><button class="primary" type="button" :disabled="busy" @click="checkin(order)">扫码签到</button></div>
              </div>
            </li>
          </ul>
        </section>

        <section v-if="!fixedAccount" class="panel trace-switch">
          <h2>切换身份</h2>
          <p class="muted">{{ isStore ? '当前为门店负责人，只能预约和确认验收。' : storeElsewhere ? '当前以其他门店的负责人身份登录。' : props.session?.accountRole === 'company_admin' ? '公司管理员账号不能切换为门店身份。' : '当前为施工人员，可签到、作业和上传影像。' }}</p>
          <div class="actions">
            <button v-if="!isStore && session?.accountRole !== 'company_admin'" class="ghost" type="button" :disabled="busy" @click="switchActor('store')">{{ storeElsewhere ? '切换为本店负责人' : '切换为门店负责人' }}</button>
            <button v-if="!isStaff && session?.accountRole == null" class="ghost" type="button" :disabled="busy" @click="switchActor('staff')">切换为施工人员</button>
            <RouterLink v-if="isStaff" class="ghost button-link" to="/contractor">返回履约公司页面</RouterLink>
          </div>
        </section>
      </template>
    </template>
    <section v-else-if="!loading" class="panel">
      <h1>页面不存在</h1>
      <p>门店二维码无效或已作废，请确认后重试。</p>
      <RouterLink to="/">返回首页</RouterLink>
    </section>
    <p class="notice trace-notice">{{ DEMO_NOTICE }}</p>
  </div>
</template>
