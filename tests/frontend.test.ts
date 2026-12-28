import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { compile, createSSRApp, defineComponent, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { parse } from 'vue/compiler-sfc';
import { activeHomeItems, banners, homeEntries, relatedEntries, steps } from '../src/web/homeContent.js';
import { contractorProcess, standardSections } from '../src/web/contractorContent.js';
import { DEMO_NOTICE, DEMO_RULES, STANDARD, labels } from '../src/shared/domain.js';

const source = await readFile(new URL('../src/web/App.vue', import.meta.url), 'utf8');
const template = parse(source).descriptor.template;
assert.ok(template);
const render = compile(template.content);
const orders = [
  { id: 'order-a', scenario: 'A', acceptance_result: 'unrecorded', kind: 'initial' },
  { id: 'order-b', scenario: 'B', acceptance_result: 'unrecorded', kind: 'initial' },
  { id: 'order-c', scenario: 'C', acceptance_result: 'fail', kind: 'initial' },
  { id: 'order-c-reclean', scenario: 'C', acceptance_result: 'unrecorded', kind: 'reclean' },
  { id: 'order-d', scenario: 'D', acceptance_result: 'pass', kind: 'initial' },
].map(order => ({ ...order, code: order.id, site_name: '演示点位', execution_state: 'scheduled' }));

// anonymous=true 模拟未登录的扫码访客；sessionOverrides 直接替换整个场次对象。
async function renderPage(page: string, options: { anonymous?: boolean; session?: Record<string, unknown> } = {}) {
  const session = options.anonymous ? undefined : { id: 'scene', generation: 11, business_date: '2026-12-12', seed_version: 'phase3-v1', role: 'organizer', status: 'active', ...options.session };
  const app = createSSRApp({
    data: () => ({
      page, ready: true, tracePage: page.startsWith('/s/'), traceCode: 'trace-code',
      session,
      overview: { sites: [{}, {}, {}, {}], orders }, orders,
      stats: [{ label: '示例点位', n: 4 }], nav: [], scenarios: { A: '正常周期清洗', B: '测厚触发加急', C: '验收不合格与复洗', D: '验收合格、委托方拒签' },
      error: '', message: '', busy: false, date: '2026-12-12', confirmation: '', orderId: '', verification: undefined,
      STANDARD, DEMO_NOTICE, DEMO_RULES,
      label: (value: string) => labels[value] ?? value,
      change: () => {}, logout: () => {}, load: () => {}, showError: () => {}, goToOrganizerLogin: () => {}, goToParticipantLogin: () => {},
      patchSession: () => {}, backToStaff: () => {},
    }),
    render,
  });
  app.component('RouterLink', defineComponent({
    props: ['to'],
    setup: (props, { slots }) => () => h('a', { href: props.to }, slots.default?.()),
  }));
  app.component('OrganizerReview', defineComponent({
    props: ['generation'],
    setup: props => () => h('div', { 'data-organizer-review': props.generation }, '演示进度与反馈'),
  }));
  for (const name of ['ClientPage', 'ScanPage', 'WorkOrderDetail', 'HomePage', 'ContractorPage', 'RecordsPage', 'ConsultPage', 'ConsultInbox', 'TracePage', 'AccountsPage', 'StoreRegisterPage', 'StoreApplicationsPage']) {
    app.component(name, defineComponent({ setup: () => () => h('div', { 'data-page': name }) }));
  }
  return renderToString(app);
}

test('Frontend work-order template renders every scenario and the reclean entry beside statistics', async () => {
  const html = await renderPage('/work-orders');
  assert.match(html, /class="stats"/);
  for (const order of orders) assert.ok(html.includes('href="/work-orders/' + order.id + '"'), order.id + ' link');
  assert.match(html, /复洗单/);
});

test('Frontend mounts the separate home, report, history, rectification and consultation views', async () => {
  for (const [path, component] of [['/', 'HomePage'], ['/archive', 'RecordsPage'], ['/client/history', 'RecordsPage'], ['/client/rectifications', 'RecordsPage'], ['/consult', 'ConsultPage']]) {
    const html = await renderPage(path!);
    assert.ok(html.includes('data-page="' + component + '"'), path);
    assert.doesNotMatch(html, /class="stats"/);
  }
});

test('The demo notice is omitted on the homepage and shown on business pages', async () => {
  assert.ok(!(await renderPage('/')).includes(DEMO_NOTICE));
  assert.ok((await renderPage('/work-orders')).includes(DEMO_NOTICE));
});

test('Home template presents the configured entries and the five steps, in order', async () => {
  const template = parse(await readFile(new URL('../src/web/HomePage.vue', import.meta.url), 'utf8')).descriptor.template!;
  const [slide] = banners;
  const app = createSSRApp({
    data: () => ({
      slide, slides: banners, notices: [], notice: { id: 'notice', title: '示例公告' }, noticeOpen: false,
      activeStep: 0, paused: false, onBannerFocusOut: () => {}, homeEntries, relatedEntries, steps,
    }),
    render: compile(template.content),
  });
  app.component('EntryIcon', defineComponent({ setup: () => () => h('svg') }));
  app.component('RouterLink', defineComponent({ props: ['to'], setup: (props, { slots }) => () => h('a', { href: props.to }, slots.default?.()) }));
  const html = await renderToString(app);
  assert.match(html, /src="\/home\/restaurant-kitchen-chef.webp"/);
  assert.match(html, /href="\/consult"[^>]*>咨询清洗服务/);
  const text = ['专业承接湖南省内', '商业油烟管道清洗和维修', '示例公告', '一店一码', ...homeEntries.map(item => item.text), ...steps.map(item => item.name), ...relatedEntries.map(item => item.text)];
  let previous = -1;
  for (const item of text) {
    const index = html.indexOf(item);
    assert.ok(index > previous, item);
    previous = index;
  }
  const now = Date.parse('2026-12-14T00:00:00Z');
  const item = { id: 'single', title: '首页测试', description: '描述', order: 1, startsAt: '2026-12-14T00:00:00Z', endsAt: '2026-12-15T00:00:00Z' };
  assert.deepEqual(activeHomeItems([item], now), [item]);
  assert.deepEqual(activeHomeItems([item], now - 1), []);
  assert.deepEqual(activeHomeItems([item], Date.parse(item.endsAt)), []);
});

test('Frontend active organizer template mounts the review component with the current generation', async () => {
  const html = await renderPage('/organizer');
  assert.match(html, /data-organizer-review="11"/);
  assert.match(html, /data-page="ConsultInbox"/);
  assert.match(await renderPage('/organizer', { session: { generation: 12 } }), /data-organizer-review="12"/);
});

test('Frontend participant template shows the organizer login action', async () => {
  const html = await renderPage('/organizer', { session: { role: 'participant' } });
  assert.match(html, /切换为组织者/);
  assert.doesNotMatch(html, /data-organizer-review|data-page="ConsultInbox"/);
});

test('Frontend resetting scene keeps organizer review controls unavailable', async () => {
  const html = await renderPage('/organizer', { session: { status: 'resetting' } });
  assert.match(html, /重试场次重建/);
  assert.doesNotMatch(html, /data-organizer-review|data-page="ConsultInbox"/);
});

test('Frontend client routes mount the client view', async () => {
  for (const page of ['/client/dashboard', '/client/sites', '/client/sites/site-a/history', '/client/quotation']) {
    assert.match(await renderPage(page), /data-page="ClientPage"/, page);
  }
});

test('Fulfillment company route mounts for participants and organizer gets a safe identity switch', async () => {
  assert.match(await renderPage('/contractor', { session: { role: 'participant' } }), /data-page="ContractorPage"/);
  assert.match(await renderPage('/contractor'), /切换为履约公司参与者/);
  assert.ok(homeEntries.some(entry => entry.to === '/contractor' && entry.text === '履约公司'));
});

test('Independent account pages expose store registration and restrict assignment management', async () => {
  assert.match(await renderPage('/store-register', { anonymous: true }), /data-page="StoreRegisterPage"/);
  assert.match(await renderPage('/accounts', { session: { role: 'participant', accountRole: 'company_admin' } }), /data-page="AccountsPage"/);
  for (const accountRole of ['staff', 'store']) {
    const html = await renderPage('/accounts', { session: { role: 'participant', accountRole, actor: accountRole === 'store' ? 'store' : 'staff' } });
    assert.doesNotMatch(html, /data-page="AccountsPage"/);
    assert.match(html, /当前身份无法管理施工账号和工单分配/);
  }
});

test('Contractor standards preserve application, code, fieldwork and archive sequence', () => {
  assert.deepEqual(contractorProcess.map(step => step.name), ['免费申请', '审核发码', '预约清洗', '接单派工', '扫码签到', '清洗取证', '报告签字', '归档巡检']);
  assert.deepEqual(standardSections.map(section => section.category), ['清洗频次', '标准作业', '清洗验收', '安全要求', '档案资料']);
  assert.ok(standardSections.every(section => section.items.length >= 3));
});

test('The store trace page mounts without a login and the video button never picks a file', async () => {
  // 扫码页对匿名访客开放：未登录时不再显示通用登录表单。
  const anonymous = await renderPage('/s/trace-code', { anonymous: true });
  assert.match(anonymous, /data-page="TracePage"/);
  assert.doesNotMatch(anonymous, /class="login panel"/);
  assert.match(await renderPage('/s/trace-code'), /data-page="TracePage"/);
  assert.doesNotMatch(await renderPage('/work-orders'), /data-page="TracePage"/);
  const router = await readFile(new URL('../src/web/main.ts', import.meta.url), 'utf8');
  assert.match(router, /'\/s\/:traceCode'/);
  const traceSource = await readFile(new URL('../src/web/TracePage.vue', import.meta.url), 'utf8');
  assert.match(traceSource, /<button class="ghost" type="button" @click="videoNotice">上传视频<\/button>/);
  assert.doesNotMatch(traceSource, /type="file"[^>]*video|accept="video/);
  const detailSource = await readFile(new URL('../src/web/WorkOrderDetail.vue', import.meta.url), 'utf8');
  assert.match(detailSource, /演示版暂不上传视频/);
  assert.doesNotMatch(detailSource, /accept="video/);
});


test('DeliveryPanel posting and retry pass flat business objects to the API helper', async () => {
  const source = await readFile(new URL('../src/web/DeliveryPanel.vue', import.meta.url), 'utf8');
  assert.match(source, /await call\('\/reports\/' \+ props\.reportId \+ '\/posting', \{\s*\.\.\.form,\s*photoIds: selected\.value,\s*requestId: crypto\.randomUUID\(\),\s*expectedVersion: props\.expectedVersion\s*\}\);/);
  assert.match(source, /await call\('\/reports\/' \+ props\.reportId \+ '\/retry', \{\s*kind,\s*requestId: crypto\.randomUUID\(\),\s*expectedVersion: props\.expectedVersion\s*\}\);/);
  assert.doesNotMatch(source, /body:\s*JSON\.stringify/);
});

test('RecordsPage separates report PDF access from mixed certificate archive states', async () => {
  const template = parse(await readFile(new URL('../src/web/RecordsPage.vue', import.meta.url), 'utf8')).descriptor.template!;
  const reports = ['ready', 'pending', 'failed'].map(state => ({
    id: 'report-' + state, work_order_id: 'order-a', code: 'REPORT-' + state.toUpperCase(), version: 1,
    status: 'issued', document_status: 'succeeded',
    certificate_a4_status: state === 'failed' ? 'failed' : 'succeeded',
    certificate_label_status: state === 'pending' ? 'running' : 'succeeded',
    business_date: '2026-12-15', result: 'pass', signature_state: 'both_signed', reason: '', deadline: '',
  }));
  const app = createSSRApp({
    data: () => ({
      mode: 'archive', archiveTab: 'reports', heading: '报告与检查', loading: false, error: '',
      history: { postings: [] }, rectifications: undefined, reports, inspections: [], historyRows: [], rectRows: [],
      length: reports.length, site: '', siteOptions: [], rectCategory: '', rectStates: [], recordLabels: {},
      ordersById: new Map([['order-a', { site_name: '演示点位' }]]),
      totalPages: 1, currentPage: 1,
      query: () => '', text: (value: string | null) => value ?? '未登记', visible: <T,>(rows: T[]) => rows,
      orderLink: (id: string) => '/work-orders/' + id, reportHref: () => ({}), inspectionHref: () => ({}),
      update: () => {}, load: () => {}, pageLink: () => ({}),
    }),
    render: compile(template.content),
  });
  app.component('RouterLink', defineComponent({ props: ['to'], setup: (props, { slots }) => () => h('a', { href: props.to }, slots.default?.()) }));
  const html = await renderToString(app);
  for (const row of reports) assert.ok(html.includes('/api/documents/' + row.id + '/report'), row.id + ' report PDF');
  assert.ok(html.includes('/api/reports/report-ready/archive'));
  assert.ok(!html.includes('/api/reports/report-pending/archive'));
  assert.ok(!html.includes('/api/reports/report-failed/archive'));
  assert.match(html, /完整档案尚未就绪/);
  assert.match(html, /完整档案生成失败/);
  assert.equal((html.match(/下载完整档案/g) ?? []).length, 1);
});

test('Brand lockup and tab icon use the 鉴可查 VI assets', async () => {
  const html = await renderPage('/work-orders');
  assert.match(html, /aria-label="鉴可查 餐饮油烟清洗履约与证据服务平台首页"/);
  assert.match(html, /src="\/brand\/logo-symbol\.svg"/);
  assert.match(html, /鉴可查/);
  assert.match(html, /让每一条数据，都经得起查/);
  const index = await readFile(new URL('../src/web/index.html', import.meta.url), 'utf8');
  assert.match(index, /href="\/brand\/favicon\.svg"/);
});
