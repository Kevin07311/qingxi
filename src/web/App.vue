<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { DEMO_NOTICE, DEMO_RULES, STANDARD, labels, type SessionView, type WorkOrderView, type VerificationView } from '../shared/domain';
import { ApiError, call, setApiBase } from './api';
import HomePage from './HomePage.vue';
import ContractorPage from './ContractorPage.vue';
import RecordsPage from './RecordsPage.vue';
import ConsultPage from './ConsultPage.vue';
import ConsultInbox from './ConsultInbox.vue';
import ScanPage from './ScanPage.vue';
import TracePage from './TracePage.vue';
import ClientPage from './ClientPage.vue';
import OrganizerReview from './OrganizerReview.vue';
import WorkOrderDetail from './WorkOrderDetail.vue';
import type { WorkOrderDetailData } from './workOrderTypes';
import AccountsPage from './AccountsPage.vue';
import StoreRegisterPage from './StoreRegisterPage.vue';
import StoreApplicationsPage from './StoreApplicationsPage.vue';

type Session = SessionView & { role: 'participant' | 'organizer'; actor?: 'staff' | 'store'; storeTraceSiteId?: string | null; accountId?: string | null; accountRole?: 'company_admin' | 'staff' | 'store' | null; accountStatus?: 'active' | 'pending' | 'disabled' | null; reset_error?: string };
type Order = WorkOrderView & { kind: string; parent_id: string | null };
interface Site { id: string; scenario: string; name: string; address: string; cycle_days: number; last_pass_date: string }

const route = useRoute();
const session = ref<Session>();
const overview = ref<{ sites: Site[]; orders: Order[] }>();
const detail = ref<WorkOrderDetailData>();
const verification = ref<VerificationView>();
const password = ref('');
const username = ref('');
const accountMode = ref(false);
const role = ref<Session['role']>('participant');
const confirmation = ref('');
const date = ref('');
const error = ref('');
const message = ref('');
const busy = ref(false);
const ready = ref(false);
const scenarios: Record<string, string> = { A:'正常周期清洗', B:'测厚触发加急', C:'验收不合格与复洗', D:'验收合格、委托方拒签' };
const nav = [
  { href:'/', label:'首页' }, { href:'/contractor', label:'履约公司' }, { href:'/accounts', label:'账号与派工' }, { href:'/work-orders', label:'清洗作业' }, { href:'/scan', label:'扫码核点' }, { href:'/client/dashboard', label:'委托方台账' },
  { href:'/archive', label:'报告与检查' }, { href:'/organizer', label:'组织者控制台' },
];
const page = computed(() => route.path === '/presenter' ? '/organizer' : route.path);
// 门店扫码页对匿名访客开放，不经过登录拦截。
const tracePage = computed(() => route.path.startsWith('/s/'));
const traceCode = computed(() => typeof route.params.traceCode === 'string' ? route.params.traceCode : '');
const orderId = computed(() => route.path.startsWith('/work-orders/') && typeof route.params.id === 'string' ? route.params.id : '');
// 门店扫码页内的工单详情走匿名只读镜像，与登录后的 /work-orders/:id 分开。
const traceOrderId = computed(() => route.path.startsWith('/s/') && typeof route.params.id === 'string' ? route.params.id : '');
const orders = computed(() => overview.value?.orders ?? []);
const stats = computed(() => [
  { n: overview.value?.sites.length ?? 0, label:'示例点位' }, { n: orders.value.length, label:'工单总数' },
  { n: orders.value.filter(row => row.acceptance_result === 'fail').length, label:'不合格' },
  { n: orders.value.filter(row => row.signature_state === 'client_refused').length, label:'委托方拒签' },
]);
const label = (value: string) => labels[value] ?? value;
let loadId = 0;
async function load() {
  const attempt = ++loadId;
  // 同一工单内刷新（保存记录后）保留已显示的页面和提示，只更新数据；切换到其他工单时才清空。
  if (detail.value?.order.id !== orderId.value) detail.value = undefined;
  verification.value = undefined;
  error.value = '';
  // 扫码页（含匿名工单详情）的接口指向本店只读镜像；其他页面恢复为登录接口。
  setApiBase(tracePage.value ? '/public/trace-sites/' + traceCode.value : '');
  if (tracePage.value) return;
  if (!session.value || session.value.status !== 'active') return;
  try {
    if (page.value === '/verify') {
      const value = route.hash.slice(1);
      if (!value) { error.value = '请扫描样张上的二维码进入查验。'; return; }
      const result = await call<VerificationView>('/verify', { value });
      if (attempt === loadId) verification.value = result;
    } else if (orderId.value) {
      const result = await call<WorkOrderDetailData>('/work-orders/' + orderId.value);
      if (attempt === loadId) detail.value = result;
    } else if (page.value === '/work-orders') {
      const result = await call<NonNullable<typeof overview.value>>('/overview');
      if (attempt === loadId) overview.value = result;
    }
  } catch (cause) { if (attempt === loadId) showError(cause, true); }
}
function showError(cause: unknown, invalidate = false) {
  if (invalidate && cause instanceof ApiError && cause.status === 401) {
    ++loadId;
    session.value = undefined;
    overview.value = undefined;
    detail.value = undefined;
    verification.value = undefined;
  }
  error.value = cause instanceof Error ? cause.message : '操作暂未完成';
}
function setSession(value: Session) { session.value = value; date.value = value.business_date; }
// 扫码页登录返回完整场次；切换身份只返回身份变化，合并到当前场次。
function patchSession(patch: Partial<Session>) {
  if (session.value) session.value = { ...session.value, ...patch };
  else if (patch.id) setSession(patch as Session);
}
function goToOrganizerLogin() { role.value = 'organizer'; void logout(); }
function goToParticipantLogin() { role.value = 'participant'; void logout(); }
async function login() {
  if (busy.value) return;
  busy.value = true; error.value = ''; message.value = '';
  try {
    if (accountMode.value) {
      setSession(await call<Session>('/account/login', { username: username.value, password: password.value }));
      username.value = ''; password.value = '';
    } else {
      setSession(await call<Session>('/login', { password: password.value, role: role.value }));
      password.value = '';
    }
    await load();
  } catch (cause) { showError(cause); }
  finally { busy.value = false; }
}
async function logout() {
  try {
    await call('/logout', {});
    ++loadId;
    session.value = undefined; overview.value = undefined; detail.value = undefined; verification.value = undefined;
    error.value = ''; message.value = '';
  } catch (cause) { showError(cause); }
}
async function change(action: 'date' | 'reset') {
  if (!session.value || busy.value) return;
  busy.value = true; error.value = ''; message.value = '';
  const generation = session.value.generation;
  try {
    const next = await call<Session>('/organizer/' + action, action === 'reset' ? { generation, confirmation: confirmation.value } : { generation, date: date.value });
    setSession(next);
    if (action === 'reset') { overview.value = undefined; confirmation.value = ''; }
    message.value = action === 'reset' ? '种子已重建，当前为第 ' + next.generation + ' 代。旧登录、查验码和下载均已失效。' : '场次业务日期已设为 ' + next.business_date + '。';
  } catch (cause) {
    if (action === 'reset' && cause instanceof ApiError && cause.status === 500) session.value = undefined;
    showError(cause, true);
  } finally { busy.value = false; }
}
watch(() => [route.path, route.hash], () => { message.value = ''; void load(); });
void (async () => {
  try { setSession(await call<Session>('/session')); await load(); }
  catch (cause) { if (!(cause instanceof ApiError && cause.status === 401)) showError(cause); }
  finally { ready.value = true; }
})();
</script>

<template>
  <header class="topbar"><div class="shell bar-inner">
    <RouterLink class="brand" to="/" aria-label="鉴可查 餐饮油烟清洗履约与证据服务平台首页"><img class="brand-mark" src="/brand/logo-symbol.svg" alt=""><span class="brand-lockup"><strong>鉴可查</strong><span class="brand-sub">餐饮油烟清洗履约与证据服务平台</span></span></RouterLink>
    <button v-if="session" class="ghost" type="button" @click="logout">退出场次</button>
  </div></header>
  <main class="shell">
    <template v-if="tracePage">
      <TracePage :trace-code="traceCode" :order-id="traceOrderId" :session="session" @session="patchSession" @error="showError($event, true)" />
    </template>
    <template v-else>
    <p v-if="page !== '/'" class="notice">{{ DEMO_NOTICE }}</p>
    <p v-if="!ready" role="status">正在连接演示场次…</p>
    <section v-else-if="!session && page === '/store-register'" class="login panel"><StoreRegisterPage /></section>
    <section v-else-if="!session" class="login panel">
      <div class="login-intro"><p class="eyebrow">{{ STANDARD }}</p><h1>{{ accountMode ? '账号登录' : '进入演示场次' }}</h1><p>{{ accountMode ? '使用公司施工账号或已审核门店账号登录。' : page === '/verify' ? '输入场次口令后查看报告版本。' : '使用场次口令查看演示内容，或使用独立账号登录。' }}</p></div>
      <form class="form-stack" @submit.prevent="login">
        <template v-if="accountMode"><label>用户名<input v-model="username" autocomplete="username" required minlength="3" maxlength="80"></label><label>密码<input v-model="password" type="password" autocomplete="current-password" required maxlength="200"></label></template>
        <template v-else><label>进入身份<select v-model="role"><option value="participant">履约公司管理员</option><option value="organizer">组织者</option></select></label><label>场次口令<input v-model="password" type="password" autocomplete="current-password" required maxlength="200"></label></template>
        <p v-if="error" class="error" role="alert">{{ error }}</p><button class="primary" :disabled="busy">{{ busy ? '正在进入…' : '登录' }}</button>
        <button class="ghost" type="button" @click="accountMode = !accountMode; error = ''">{{ accountMode ? '使用场次口令' : '使用独立账号' }}</button><RouterLink class="ghost" to="/store-register">门店注册与申请接入</RouterLink>
      </form>
    </section>
    <template v-else>
      <nav v-if="page !== '/' && session.accountRole !== 'store'" class="navigation" aria-label="演示功能"><RouterLink v-for="item in nav.filter(row => row.href !== '/accounts' || session?.accountRole === 'company_admin')" :key="item.href" :to="item.href" :class="{ current: page === item.href || (orderId && item.href === '/work-orders') || (page.startsWith('/client/') && item.href === '/client/dashboard') }">{{ item.label }}</RouterLink></nav>
      <div v-if="page === '/organizer'" class="scene"><span>第 {{ session.generation }} 代<span class="dot">·</span>业务日期 {{ session.business_date }}</span><span>{{ session.seed_version }}</span></div>
      <p v-if="session.actor === 'store'" class="notice" role="status">当前账号绑定门店 {{ session.storeTraceSiteId }}，仅显示本店内容。</p>
      <p v-if="session.accountStatus === 'pending'" class="notice" role="status">门店申请正在审核。审核通过后重新登录即可使用本店服务。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="message" class="success" role="status">{{ message }}</p>
      <section v-if="page === '/organizer'" class="panel">
        <h1>组织者控制台</h1>
        <template v-if="session.role === 'organizer'">
          <p v-if="session.reset_error" class="error" role="alert">{{ session.reset_error }}</p>
          <div class="split">
            <form v-if="session.status === 'active'" class="form-stack" @submit.prevent="change('date')"><h2>演示日期</h2><p>修改场次业务日期，已生成报告保留原快照。</p><label>业务日期<input v-model="date" type="date" required></label><button class="primary" :disabled="busy">保存日期</button></form>
            <form class="form-stack" @submit.prevent="change('reset')"><h2>{{ session.status === 'resetting' ? '重试场次重建' : '重置演示数据' }}</h2><p>重建 A/B/C/D 数据，现有访客登录、旧查验码与下载链接将失效。</p><label>输入「重置演示」进行确认<input v-model="confirmation" autocomplete="off" required></label><button class="danger" :disabled="busy || confirmation !== '重置演示'">{{ busy ? '正在处理…' : '确认重置' }}</button></form>
          </div>
          <ConsultInbox v-if="session.status === 'active'" :key="session.id + ':' + session.generation" :generation="session.generation" @error="showError($event, true)" />
          <OrganizerReview v-if="session.status === 'active'" :key="session.id + ':' + session.generation + ':' + session.business_date" :generation="session.generation" @error="showError($event, true)" />
        </template>
        <template v-else><p>修改日期和重置场次需要组织者口令。</p><button class="primary" type="button" @click="goToOrganizerLogin">切换为组织者</button></template>
      </section>
      <section v-else-if="session.status !== 'active'" class="panel"><h1>场次重建中</h1><RouterLink to="/organizer">查看控制台</RouterLink></section>
      <section v-else-if="page === '/verify'" class="panel">
        <h1>报告查验</h1>
        <template v-if="verification">
          <dl class="facts">
            <dt>报告编号</dt><dd>{{ verification.code }} · V{{ verification.version }}</dd>
            <dt>版本状态</dt><dd>{{ label(verification.report_status) }}</dd>
            <dt>验收结论</dt><dd>{{ label(verification.result) }}</dd>
            <dt>签署状态</dt><dd>{{ label(verification.signature_state) }}</dd>
            <dt>业务日期</dt><dd>{{ verification.business_date }}</dd>
            <dt>实际生成时间</dt><dd>{{ new Date(verification.generated_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) }}（北京时间）</dd>
            <dt>前后影像</dt><dd>清洗前 {{ verification.evidence.before_count }}，清洗后 {{ verification.evidence.after_count }}</dd>
            <dt>影像来源</dt><dd>现场上传 {{ verification.evidence.native_capture_count }}，演示预置 {{ verification.evidence.demo_count }}，补录 {{ verification.evidence.supplementary_count }}</dd>
            <dt>检测记录</dt><dd>{{ verification.evidence.detection_count }} 条，定量抽检{{ verification.evidence.quantitative_status === 'unrecorded' ? '未形成记录' : label(verification.evidence.quantitative_status) }}</dd>
            <dt>张贴状态</dt><dd>{{ verification.posting.state === 'posted' ? '已张贴回传' : verification.posting.state === 'unable_to_post' ? '无法张贴' : '待回传' }}<span v-if="verification.posting.recorded_at"> · {{ new Date(verification.posting.recorded_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) }}（北京时间）</span></dd>
            <dt>内容摘要</dt><dd>{{ verification.content_digest }}</dd>
          </dl>
          <p>{{ verification.reason }}<span v-if="verification.deadline"> · 复洗或补验期限 {{ verification.deadline }}</span></p>
          <ul class="plain"><li v-for="signature in verification.signatures" :key="signature.party">{{ signature.party === 'contractor' ? '清洗方' : '委托方' }} · {{ signature.name }} · {{ signature.state === 'refused' ? '拒签' : '已签署' }} · {{ signature.signedAt }}<span v-if="signature.reason"> · {{ signature.reason }}</span></li></ul>
          <details><summary>展开完整摘要</summary><p class="digest">报告 {{ verification.content_hash }}</p><p v-if="verification.posting.content_hash" class="digest">最新张贴补充 {{ verification.posting.content_hash }}</p></details>
          <p class="notice">{{ verification.report_notice }}</p>
        </template>
      </section>
      <HomePage v-else-if="page === '/'" />
      <AccountsPage v-else-if="page === '/accounts' && session.accountRole === 'company_admin'" />
      <section v-else-if="page === '/accounts'" class="panel"><h1>账号与派工</h1><p>当前身份无法管理施工账号和工单分配。</p></section>
      <StoreRegisterPage v-else-if="page === '/store-register' && session.accountRole !== 'store'" />
      <StoreApplicationsPage v-else-if="session.accountRole === 'store' && session.accountStatus === 'pending'" />
      <ContractorPage v-else-if="page === '/contractor' && session.role === 'participant' && session.accountRole !== 'staff' && session.accountRole !== 'store'" @error="showError($event, true)" />
      <section v-else-if="page === '/contractor'" class="panel"><h1>履约公司服务中心</h1><p>门店申请和长期码管理需要已绑定履约公司的参与者身份。</p><button class="primary" type="button" @click="goToParticipantLogin">切换为履约公司参与者</button></section>
      <ScanPage v-else-if="page === '/scan'" @error="showError($event, true)" />
      <RecordsPage v-else-if="page === '/archive'" mode="archive" @error="showError($event, true)" />
      <RecordsPage v-else-if="page === '/client/history'" mode="history" @error="showError($event, true)" />
      <RecordsPage v-else-if="page === '/client/rectifications'" mode="rectifications" @error="showError($event, true)" />
      <ConsultPage v-else-if="page === '/consult'" :key="session.id + ':' + session.generation" :generation="session.generation" @error="showError($event, true)" />
      <ClientPage v-else-if="page.startsWith('/client/')" :key="session.id + session.generation + session.business_date" @error="showError($event, true)" />
      <template v-else-if="orderId">
        <WorkOrderDetail v-if="detail" :detail="detail" @refresh="load" />
        <p v-else-if="!error" role="status">正在读取工单…</p>
      </template>
      <template v-else-if="page === '/work-orders'">
        <div class="heading"><div><p class="eyebrow">{{ STANDARD }}</p><h1>清洗工单</h1></div></div>
        <p v-if="!overview && !error" role="status">正在读取演示数据…</p>
        <template v-else-if="overview">
          <div class="stats"><div v-for="stat in stats" :key="stat.label"><strong>{{ stat.n }}</strong><span>{{ stat.label }}</span></div></div>
          <section class="panel">
            <p class="muted">查看工单并按流程完成现场核点、作业记录、验收和签署。</p>
            <ul class="rows">
              <li v-for="order in orders" :key="order.id"><RouterLink :to="'/work-orders/' + order.id"><span class="scenario">{{ order.scenario }}</span><div><strong>{{ scenarios[order.scenario] }}{{ order.kind === 'reclean' ? ' · 复洗单' : '' }}</strong><small>{{ order.site_name }} · {{ order.code }}</small></div><span class="state">{{ label(order.execution_state) }}</span></RouterLink></li>
            </ul>
          </section>
        </template>
      </template>
      <section v-else class="panel"><h1>页面不存在</h1><RouterLink to="/">返回首页</RouterLink></section>
    </template>
    </template>
    <footer><strong>让每一条数据，都经得起查</strong><span>阈值版本 {{ DEMO_RULES.version }} · {{ DEMO_RULES.source }}</span></footer>
  </main>
</template>
