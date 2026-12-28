<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { DEMO_RULES, labels } from '../shared/domain';
import { steps } from './homeContent';
import DeliveryPanel from './DeliveryPanel.vue';
import SignaturePad from './SignaturePad.vue';
import { signatureImageUrl, uploadSignature } from './signatureUpload';
import { ApiError, assetUrl, call } from './api';
import type { WorkOrderDetailData } from './workOrderTypes';

// readonly：匿名门店码访客的只读视图，隐藏全部表单和操作入口。
const props = defineProps<{ detail: WorkOrderDetailData; readonly?: boolean; backTo?: string }>();
const emit = defineEmits<{ refresh: [] }>();
const stepByState: Record<string, { index: number; next: string; target?: string }> = {
  pending_assignment: { index: 0, next: '等待工单派发。' },
  assigned: { index: 0, next: '扫码确认点位。', target: '#order-preflight' },
  preflight: { index: 0, next: '完成安全清单并确认开工。', target: '#order-preflight' },
  in_progress: { index: 1, next: '记录清洗过程及影像，完成验收项目。', target: '#order-work' },
  pending_acceptance: { index: 2, next: '检查验收记录和待补项目。', target: '#order-acceptance-record' },
  pending_restoration: { index: 2, next: '处理或移交隐患，完成恢复确认。', target: '#order-restoration' },
  pending_signature: { index: 3, next: '登记双方签署或委托方拒签。', target: '#order-sign' },
  issued: { index: 4, next: '记录张贴情况，查阅报告或下载档案。', target: '#order-delivery' },
  archived: { index: 4, next: '查阅报告和归档文件。', target: '#order-delivery' },
};
function jumpTo(target: string) {
  const section = document.getElementById(target.slice(1));
  if (section) { section.focus({ preventScroll: true }); section.scrollIntoView({ block: 'start' }); }
}
const stage = computed(() => {
  const state = props.detail.order.execution_state;
  if (state === 'in_progress' && props.detail.order.acceptance_result === 'incomplete') {
    return { index: 2, next: '补齐待验收项目并重新提交验收。', target: '#order-acceptance' };
  }
  const current = stepByState[state];
  if (current?.index === 4 && !props.detail.documents.length) return { ...current, target: undefined };
  return current;
});

interface CheckDraft {
  componentCode: string;
  kind: 'visual' | 'functional' | 'quantitative';
  state: 'tested' | 'not_tested';
  result: 'pass' | 'fail';
  note: string;
}
interface SafetyDraft {
  briefedBy: string;
  safetyOfficer: string;
  siteSupervisor: string;
  warningSigns: boolean;
  combustiblesRemoved: boolean;
  gasPowerIsolated: boolean;
  fireSystemConfirmed: boolean;
  extinguisherType: string;
  extinguisherCount: number;
  openFlameChecked: boolean;
  fireSystemRemoved: boolean;
  fireSystemApprovalName: string;
  fireSystemApprovalMethod: string;
  hotWorkRequired: boolean;
  hotWorkPermitNumber: string;
  hotWorkApprover: string;
}

const applicableParts = computed(() => props.detail.positions.filter(part => part.applicability === 'applicable'));
const error = ref('');
const message = ref('');
const busy = ref(false);
const methodsText = ref('去油剂浸润, 人工刷洗, 高压冲洗');
const operatorName = ref('');
const recordNote = ref('');
const wasteDisposal = ref('');
const recordComponent = ref('');
const measurement = reactive({ pointName: '集油槽边缘', thicknessMm: '', recordedBy: '', note: '' });
const photo = reactive({ componentCode: '', position: '', phase: 'before', capturedBy: '', functionalSafetyConfirmed: false });
const photoFile = ref<File>();
const hazard = reactive({ description: '', level: 'medium', responsibleParty: '' });
const hazardAction = reactive({ mode: 'rectified', confirmedBy: '', rectificationNote: '', handoverNumber: '', recipient: '', attachmentNote: '' });
const restoration = reactive({ confirmedBy: '', gasPower: false, removedComponents: false, fireSystem: false, noGasOrPowerReason: '' });
const signer = reactive({ contractor: '', client: '', refusalReason: '' });
const signaturePad = ref<{ png: () => string | null; clear: () => void }>();
const correctionDraft = reactive({ reason: '', content: '', summary: '', recordedBy: '' });
interface ReportCorrection { id: string; sequence: number; reason: string; content: string; summary: string; recorded_by: string; actor: string; created_at: string; content_hash: string }
const corrections = ref<ReportCorrection[]>([]);
const correctionBusy = ref(false);
const correctionError = ref('');
const correctionReportId = computed(() => props.detail.documents.find(doc => doc.kind === 'report')?.report_id ?? '');
async function loadCorrections() {
  if (!correctionReportId.value) return;
  try { corrections.value = (await call<{ corrections: ReportCorrection[] }>('/reports/' + correctionReportId.value + '/corrections')).corrections; }
  catch (cause) { correctionError.value = cause instanceof Error ? cause.message : '更正记录读取失败'; }
}
watch(correctionReportId, () => { corrections.value = []; correctionError.value = ''; void loadCorrections(); }, { immediate: true });
async function appendCorrection() {
  if (correctionBusy.value || !correctionReportId.value) return;
  correctionBusy.value = true; correctionError.value = '';
  try {
    await call('/reports/' + correctionReportId.value + '/corrections', { ...correctionDraft, requestId: crypto.randomUUID(), expectedVersion: props.detail.order.version });
    correctionDraft.reason = ''; correctionDraft.content = ''; correctionDraft.summary = ''; correctionDraft.recordedBy = '';
    await loadCorrections(); emit('refresh');
  } catch (cause) { correctionError.value = cause instanceof Error ? cause.message : '更正提交失败'; if (cause instanceof ApiError && cause.status === 409) emit('refresh'); }
  finally { correctionBusy.value = false; }
}
const signatureImage = ref('');
const signatureSource = (signature: { details?: Record<string, unknown> }) => {
  const key = signature.details?.signatureImage;
  return typeof key === 'string' ? signatureImageUrl(props.detail.order.id, key) : '';
};
const examiner = ref('');
const checks = ref<CheckDraft[]>([]);
const blankSafety = (): SafetyDraft => ({
  briefedBy: '', safetyOfficer: '', siteSupervisor: '', warningSigns: false, combustiblesRemoved: false,
  gasPowerIsolated: false, fireSystemConfirmed: false, extinguisherType: '', extinguisherCount: 1,
  openFlameChecked: false, fireSystemRemoved: false, fireSystemApprovalName: '', fireSystemApprovalMethod: '',
  hotWorkRequired: false, hotWorkPermitNumber: '', hotWorkApprover: '',
});
// 已保存的清单回填到表单，避免保存后或再次进入页面时显示为空。
function savedSafety(source: Record<string, unknown> | null): SafetyDraft {
  const draft = blankSafety();
  if (!source) return draft;
  const text = (value: unknown) => typeof value === 'string' ? value : '';
  draft.briefedBy = text(source.briefedBy);
  draft.safetyOfficer = text(source.safetyOfficer);
  draft.siteSupervisor = text(source.siteSupervisor);
  draft.extinguisherType = text(source.extinguisherType);
  draft.extinguisherCount = Number(source.extinguisherCount) || 1;
  draft.fireSystemApprovalName = text(source.fireSystemApprovalName);
  draft.fireSystemApprovalMethod = text(source.fireSystemApprovalMethod);
  draft.hotWorkPermitNumber = text(source.hotWorkPermitNumber);
  draft.hotWorkApprover = text(source.hotWorkApprover);
  for (const key of ['warningSigns', 'combustiblesRemoved', 'gasPowerIsolated', 'fireSystemConfirmed', 'openFlameChecked', 'fireSystemRemoved', 'hotWorkRequired'] as const) {
    draft[key] = source[key] === true;
  }
  return draft;
}
// 未保存的填写内容暂存在本机，切换页面再回来不会丢失。
const safetyDraftKey = 'qingxi:safety-draft:' + props.detail.order.id;
function readSafetyDraft(): Partial<SafetyDraft> | undefined {
  try { return JSON.parse(sessionStorage.getItem(safetyDraftKey) ?? 'null') ?? undefined; } catch { return undefined; }
}
const safetyDraft = readSafetyDraft();
const safety = reactive<SafetyDraft>(savedSafety(props.detail.safetyChecklist));
if (safetyDraft) Object.assign(safety, savedSafety({ ...blankSafety(), ...safetyDraft }));
const editingSafety = ref(Boolean(safetyDraft));

const sourceLabel = (source: string) => source === 'native_capture' ? '现场上传' : source === 'seeded' ? '演示预置' : source;
const phaseLabel = (phase: string) => ({ before: '清洗前', process: '作业中', after: '清洗后', reinspection: '补验' }[phase] ?? phase);
const signedParty = (party: string) => party === 'contractor' ? '清洗方' : '委托方';
const selectedPhotoPart = computed(() => applicableParts.value.find(part => part.code === photo.componentCode));
const photoPositions = computed(() => selectedPhotoPart.value?.positions ?? []);
const requiresFunctionalSafety = computed(() => selectedPhotoPart.value?.functional.includes(photo.position) === true && photo.phase === 'process');
const openHazards = computed(() => props.detail.hazards.filter(row => row.status === 'open'));
const contractorSignature = computed(() => props.detail.signatures.some(row => row.party === 'contractor'));
const clientSignature = computed(() => props.detail.signatures.some(row => row.party === 'client'));
const canVerifySite = computed(() => !props.readonly && props.detail.order.execution_state === 'assigned' && !props.detail.siteVerified);
const canEditSafety = computed(() => !props.readonly && props.detail.order.execution_state === 'preflight');
const inPreflight = computed(() => ['assigned', 'preflight'].includes(props.detail.order.execution_state));
const photoLocked = computed(() => !canWork.value && inPreflight.value);
const photoLockedHint = computed(() => props.detail.safetyChecklist
  ? '现场影像在确认开工后上传。请先点击上方「确认开工」。'
  : '现场影像在确认开工后上传。请先填写并保存上方开工安全清单，再点击「确认开工」。');
const savedSafetyAt = computed(() => String(props.detail.safetyChecklist?.capturedAt ?? ''));
const canWork = computed(() => !props.readonly && props.detail.order.execution_state === 'in_progress');
const canMeasure = computed(() => !props.readonly && props.detail.siteVerified && ['assigned', 'preflight', 'in_progress'].includes(props.detail.order.execution_state));
const canRestore = computed(() => !props.readonly && props.detail.order.execution_state === 'pending_restoration');
const canSign = computed(() => !props.readonly && props.detail.order.execution_state === 'pending_signature');

watch(applicableParts, parts => {
  if (!parts.some(part => part.code === recordComponent.value)) recordComponent.value = parts[0]?.code ?? '';
  if (!parts.some(part => part.code === photo.componentCode)) {
    photo.componentCode = parts[0]?.code ?? '';
    photo.position = parts[0]?.positions[0] ?? '';
  }
  checks.value = parts.flatMap(part => {
    const kinds: CheckDraft['kind'][] = ['visual'];
    if (part.functional.length) kinds.push('functional');
    kinds.push('quantitative');
    return kinds.map(kind => {
      const existing = props.detail.acceptanceChecks.find(row => row.component_code === part.code && row.kind === kind);
      return {
        componentCode: part.code,
        kind,
        state: existing?.state === 'tested' ? 'tested' : 'not_tested',
        result: existing?.result === 'fail' ? 'fail' : 'pass',
        note: String(existing?.details?.note ?? ''),
      };
    });
  });
}, { immediate: true });

watch(() => photo.componentCode, () => {
  if (!photoPositions.value.includes(photo.position)) photo.position = photoPositions.value[0] ?? '';
  photo.functionalSafetyConfirmed = false;
});
watch(() => photo.position, () => { photo.functionalSafetyConfirmed = false; });
watch(() => photo.phase, () => { photo.functionalSafetyConfirmed = false; });
const photoPhases = ['before', 'process', 'after', 'reinspection'] as const;
const mediaKey = (componentCode: string, position: string, phase: string) => componentCode + '|' + position + '|' + phase;
// 当前影像按「部件 × 机位 × 阶段」各一张，用于显示上传进度。
const currentMedia = computed(() => new Map(props.detail.media.map(row => [mediaKey(row.component_code, row.position, row.phase), row])));
const mediaFor = (componentCode: string, position: string, phase: string) => currentMedia.value.get(mediaKey(componentCode, position, phase));
const selectedMedia = computed(() => mediaFor(photo.componentCode, photo.position, photo.phase));
const photoPositionsCount = computed(() => applicableParts.value.reduce((sum, part) => sum + part.positions.length, 0));
const pairedPositions = computed(() => applicableParts.value.reduce((sum, part) => sum + part.positions.filter(position => {
  const functional = part.functional.includes(position);
  const staticPair = mediaFor(part.code, position, 'before') && mediaFor(part.code, position, 'after');
  return Boolean(staticPair) && (!functional || Boolean(mediaFor(part.code, position, 'process')));
}).length, 0));

watch(safety, value => {
  try {
    if (canEditSafety.value) sessionStorage.setItem(safetyDraftKey, JSON.stringify(value));
    else sessionStorage.removeItem(safetyDraftKey);
  } catch { /* 隐私模式下不能存储时忽略 */ }
}, { deep: true });

async function action(name: string, payload: Record<string, unknown>, done = '现场记录已保存'): Promise<boolean> {
  if (busy.value) return false;
  busy.value = true;
  error.value = '';
  message.value = '';
  try {
    await call(`/work-orders/${props.detail.order.id}/actions/${name}`, {
      ...payload,
      requestId: crypto.randomUUID(),
      expectedVersion: props.detail.order.version,
    });
    message.value = done;
    emit('refresh');
    return true;
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : '操作暂未完成';
    if (cause instanceof ApiError && cause.status === 409) {
      emit('refresh');
      error.value = detail + '，已刷新工单状态';
    } else error.value = detail;
    return false;
  } finally {
    busy.value = false;
  }
}

async function saveSafety() {
  if (!Object.values({ warningSigns: safety.warningSigns, combustiblesRemoved: safety.combustiblesRemoved, gasPowerIsolated: safety.gasPowerIsolated, fireSystemConfirmed: safety.fireSystemConfirmed, openFlameChecked: safety.openFlameChecked }).every(Boolean)) {
    error.value = '请完成所有开工前安全核对项';
    return;
  }
  const saved = await action('preflight', { ...safety }, '开工安全清单已保存，请点击「确认开工」');
  if (saved) {
    // 已保存的内容以服务器记录为准，不再需要本机草稿。
    try { sessionStorage.removeItem(safetyDraftKey); } catch { /* ignore */ }
    editingSafety.value = false;
  }
}

async function saveWorkRecord() {
  await action('work_record', {
    componentCode: recordComponent.value,
    methods: methodsText.value.split(/[,，、]/).map(value => value.trim()).filter(Boolean),
    operatorName: operatorName.value,
    note: recordNote.value,
    wasteDisposal: wasteDisposal.value,
  });
}

async function saveMeasurement() {
  const saved = await action('measurement', {
    componentCode: 'hood', pointName: measurement.pointName,
    thicknessMm: Number(measurement.thicknessMm), recordedBy: measurement.recordedBy, note: measurement.note,
  });
  if (saved) {
    measurement.thicknessMm = '';
    measurement.note = '';
  }
}

async function uploadPhoto() {
  if (!photoFile.value || busy.value) return;
  busy.value = true;
  error.value = '';
  message.value = '';
  try {
    const query = new URLSearchParams({
      componentId: selectedPhotoPart.value?.id ?? '',
      position: photo.position,
      phase: photo.phase,
      requestId: crypto.randomUUID(),
      expectedVersion: String(props.detail.order.version),
      capturedBy: photo.capturedBy,
      functionalSafetyConfirmed: String(photo.functionalSafetyConfirmed),
    });
    const response = await fetch(`/api/work-orders/${props.detail.order.id}/media?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': photoFile.value.type, 'X-Qingxi-Request': '1' },
      body: photoFile.value,
    });
    const result = await response.json().catch(() => ({})) as { message?: string; replaced?: number };
    if (!response.ok) throw new ApiError(response.status, result.message ?? '图片上传失败');
    photoFile.value = undefined;
    const input = document.querySelector<HTMLInputElement>('#field-photo-file');
    if (input) input.value = '';
    photo.functionalSafetyConfirmed = false;
    message.value = result.replaced ? '现场影像已保存，并替换了该机位原来的照片' : '现场影像已保存';
    emit('refresh');
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '图片上传失败';
    if (cause instanceof ApiError && cause.status === 409) emit('refresh');
  } finally {
    busy.value = false;
  }
}

async function createHazard() {
  const saved = await action('hazard', { mode: 'create', ...hazard });
  if (saved) {
    hazard.description = '';
    hazard.responsibleParty = '';
  }
}

async function resolveHazard(hazardId: string) {
  const mode = hazardAction.mode;
  await action('hazard', {
    mode,
    hazardId,
    confirmedBy: hazardAction.confirmedBy,
    rectificationNote: mode === 'rectified' ? hazardAction.rectificationNote : undefined,
    handoverNumber: mode === 'handed_over' ? hazardAction.handoverNumber : undefined,
    recipient: mode === 'handed_over' ? hazardAction.recipient : undefined,
    attachmentNote: mode === 'handed_over' ? hazardAction.attachmentNote : undefined,
  });
}

async function submitAcceptance() {
  await action('acceptance', {
    examiner: examiner.value,
    checks: checks.value.map(row => ({ ...row, result: row.state === 'tested' ? row.result : null })),
  });
}

async function sign(party: 'contractor' | 'client', refused = false) {
  if (busy.value) return;
  // 手写签名可选：书写后先上传图片，再随签署记录保存。
  const image = !refused ? signaturePad.value?.png() : null;
  if (image) {
    busy.value = true; error.value = '';
    try { signatureImage.value = await uploadSignature(props.detail.order.id, image); }
    catch (cause) { busy.value = false; error.value = cause instanceof Error ? cause.message : '签名上传未完成'; return; }
    busy.value = false;
  }
  await action('sign', {
    party,
    name: party === 'contractor' ? signer.contractor : signer.client,
    refused,
    refusalReason: refused ? signer.refusalReason : '',
    ...(signatureImage.value ? { signatureImage: signatureImage.value } : {}),
  });
  signaturePad.value?.clear();
  signatureImage.value = '';
}
</script>

<template>
  <section class="panel">
    <RouterLink class="back" :to="backTo ?? '/work-orders'">{{ readonly ? '← 返回门店档案' : '← 返回清洗工单' }}</RouterLink>
    <p class="eyebrow">{{ detail.order.code }} · {{ detail.order.kind === 'reclean' ? '复洗工单' : '清洗工单' }}</p>
    <h1>{{ detail.order.site_name }}</h1>
    <p>{{ detail.order.scenario }} · {{ detail.order.priority === 'high' ? '加急' : '常规' }}</p>
    <p v-if="!readonly"><RouterLink :to="{ path: '/consult', query: { site: detail.order.site_id, order: detail.order.id } }">咨询或报修此工单</RouterLink></p>
    <div class="tags"><span>{{ labels[detail.order.execution_state] ?? detail.order.execution_state }}</span><span>{{ labels[detail.order.acceptance_result] ?? detail.order.acceptance_result }}</span><span>{{ labels[detail.order.signature_state] ?? detail.order.signature_state }}</span></div>
    <div v-if="stage" class="order-current-step">
      <p><strong>当前步骤 · {{ steps[stage.index]?.id }} {{ steps[stage.index]?.name }}</strong></p>
      <p><a v-if="stage.target" :href="stage.target" @click.prevent="jumpTo(stage.target)">{{ stage.next }}</a><span v-else>{{ stage.next }}</span></p>
    </div>
    <dl class="facts">
      <dt>地址</dt><dd>{{ detail.order.address }}</dd>
      <dt>计划日期</dt><dd>{{ detail.order.planned_date }}</dd>
      <dt>工单版本</dt><dd>{{ detail.order.version }}</dd>
      <template v-if="detail.order.inspection_code"><dt>触发巡检</dt><dd>{{ detail.order.inspection_code }}</dd></template>
      <template v-if="detail.order.parent_code"><dt>原工单</dt><dd>{{ detail.order.parent_code }}</dd></template>
      <template v-if="detail.order.reclean_deadline"><dt>复洗期限</dt><dd>{{ detail.order.reclean_deadline }}</dd></template>
    </dl>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="message" class="success" role="status">{{ message }}</p>

    <section id="order-preflight" tabindex="-1" class="workflow-step">
      <h2>点位核验与开工</h2>
      <p>现场二维码核验：<strong>{{ detail.siteVerified ? '已核验' : '未核验' }}</strong><span v-if="detail.checkin?.checked_in_by"> · {{ detail.checkin.checked_in_by }} 于 {{ new Date(detail.checkin.verified_at).toLocaleString('zh-CN') }} 扫门店码签到</span></p>
      <RouterLink v-if="canVerifySite" class="primary button-link" to="/scan">前往扫码核点</RouterLink>
      <p v-else-if="detail.siteVerified" class="muted">工单已关联点位二维码核验记录。</p>
      <div v-if="detail.safetyChecklist" class="record-card">
        <strong>开工安全清单已保存</strong>
        <span>{{ detail.safetyChecklist.briefedBy }} 交底 · 安全员 {{ detail.safetyChecklist.safetyOfficer }} · 灭火器 {{ detail.safetyChecklist.extinguisherType }} × {{ detail.safetyChecklist.extinguisherCount }}</span>
        <span v-if="savedSafetyAt" class="muted">保存时间 {{ new Date(savedSafetyAt).toLocaleString('zh-CN') }}</span>
      </div>
      <div v-if="canEditSafety && detail.safetyChecklist" class="actions">
        <button class="primary" type="button" :disabled="busy" @click="action('start_work', {}, '已确认开工，可以上传现场影像、测厚并保存作业记录')">确认开工</button>
        <button class="ghost" type="button" :disabled="busy" @click="editingSafety = !editingSafety">{{ editingSafety ? '收起安全清单' : '修改安全清单' }}</button>
      </div>
      <p v-if="canEditSafety && detail.safetyChecklist" class="muted">确认开工后即可上传现场影像、测厚和保存作业记录。</p>
      <form v-if="canEditSafety && (!detail.safetyChecklist || editingSafety)" class="form-stack workflow-form" @submit.prevent="saveSafety">
        <h3>{{ detail.safetyChecklist ? '修改开工安全清单' : '开工安全清单' }}</h3>
        <div class="form-grid">
          <label>交底人<input v-model="safety.briefedBy" required maxlength="80"></label>
          <label>安全员<input v-model="safety.safetyOfficer" required maxlength="80"></label>
          <label>现场负责人<input v-model="safety.siteSupervisor" required maxlength="80"></label>
          <label>灭火器类型<input v-model="safety.extinguisherType" required maxlength="80"></label>
          <label>灭火器数量<input v-model.number="safety.extinguisherCount" type="number" min="1" max="100" required></label>
        </div>
        <label class="checkline"><input v-model="safety.warningSigns" type="checkbox">已设置警示标识</label>
        <label class="checkline"><input v-model="safety.combustiblesRemoved" type="checkbox">易燃物已清理或隔离</label>
        <label class="checkline"><input v-model="safety.gasPowerIsolated" type="checkbox">燃气、电源隔离已核实</label>
        <label class="checkline"><input v-model="safety.fireSystemConfirmed" type="checkbox">消防系统状态已核实</label>
        <label class="checkline"><input v-model="safety.openFlameChecked" type="checkbox">现场明火风险已检查</label>
        <label class="checkline"><input v-model="safety.fireSystemRemoved" type="checkbox">作业需拆除或遮挡消防装置</label>
        <div v-if="safety.fireSystemRemoved" class="form-grid">
          <label>批准人<input v-model="safety.fireSystemApprovalName" required maxlength="80"></label>
          <label>批准方式<input v-model="safety.fireSystemApprovalMethod" required maxlength="120"></label>
        </div>
        <label class="checkline"><input v-model="safety.hotWorkRequired" type="checkbox">本次涉及动火作业</label>
        <div v-if="safety.hotWorkRequired" class="form-grid">
          <label>动火审批单号<input v-model="safety.hotWorkPermitNumber" required maxlength="80"></label>
          <label>批准人<input v-model="safety.hotWorkApprover" required maxlength="80"></label>
        </div>
        <button class="primary" :disabled="busy">{{ detail.safetyChecklist ? '保存修改' : '保存安全清单' }}</button>
      </form>
    </section>

    <section v-if="canWork || inPreflight" id="order-work" tabindex="-1" class="workflow-step">
      <h2>作业数据</h2>
      <div class="part-list">
        <article v-for="part in detail.positions" :key="part.code" class="record-card">
          <strong>{{ part.name }}</strong>
          <span v-if="part.applicability !== 'applicable'">不适用 · {{ part.reason }}</span>
          <template v-else>
            <span>记录机位：{{ part.positions.join('、') }}</span>
            <span v-if="detail.workRecords.some(row => row.component_code === part.code)">作业记录已保存</span>
          </template>
        </article>
      </div>

      <form v-if="canWork" class="form-stack workflow-form" @submit.prevent="saveWorkRecord">
        <h3>保存部件作业记录</h3>
        <label>设备部件<select v-model="recordComponent" required><option v-for="part in applicableParts" :key="part.code" :value="part.code">{{ part.name }}</option></select></label>
        <label>作业方法<input v-model="methodsText" required maxlength="300" placeholder="用逗号分隔"></label>
        <div class="form-grid">
          <label>操作人员<input v-model="operatorName" required maxlength="80"></label>
          <label>废弃物收集与处置<input v-model="wasteDisposal" maxlength="500"></label>
        </div>
        <label>作业说明<textarea v-model="recordNote" rows="3" maxlength="1000"></textarea></label>
        <button class="primary" :disabled="busy">保存作业记录</button>
      </form>

      <p v-if="!detail.siteVerified && ['assigned','preflight','in_progress'].includes(detail.order.execution_state)" class="notice">完成点位核验后才能保存测厚记录。请先扫码核点。</p>
      <form v-if="canMeasure" class="form-stack workflow-form" @submit.prevent="saveMeasurement">
        <h3>烟罩测厚</h3>
        <p class="muted">达到 {{ DEMO_RULES.thicknessTriggerMm.toFixed(2) }} mm（含）时标记为高优先级。</p>
        <div class="form-grid">
          <label>测量点<select v-model="measurement.pointName"><option>集油槽边缘</option><option>导油板下沿</option></select></label>
          <label>厚度（mm）<input v-model="measurement.thicknessMm" type="number" min="0" max="9999" step="0.01" required></label>
          <label>测量人<input v-model="measurement.recordedBy" required maxlength="80"></label>
        </div>
        <label>备注<input v-model="measurement.note" maxlength="500"></label>
        <button class="primary" :disabled="busy">保存测厚记录</button>
      </form>
      <ul v-if="detail.measurements.length" class="plain measurement-list">
        <li v-for="(row, index) in detail.measurements" :key="row.point_name + index">
          {{ row.point_name }} <strong>{{ row.thickness_mm }} mm</strong> · {{ row.recorded_by }}
          <span v-if="Number(row.thickness_mm) >= DEMO_RULES.thicknessTriggerMm" class="state">达到加急阈值</span>
          <small v-if="row.details?.note">{{ row.details.note }}</small>
        </li>
      </ul>

      <div v-if="photoLocked" class="form-stack workflow-form">
        <h3>现场影像</h3>
        <p class="notice">{{ photoLockedHint }}</p>
        <button v-if="canEditSafety && detail.safetyChecklist" class="primary" type="button" :disabled="busy" @click="action('start_work', {}, '已确认开工，可以上传现场影像、测厚并保存作业记录')">确认开工</button>
      </div>
      <form v-if="canWork" class="form-stack workflow-form" @submit.prevent="uploadPhoto">
        <h3>上传现场影像</h3>
        <div class="form-grid">
          <label>设备部件<select v-model="photo.componentCode" required><option v-for="part in applicableParts" :key="part.code" :value="part.code">{{ part.name }}</option></select></label>
          <label>拍摄影像机位<select v-model="photo.position" required><option v-for="position in photoPositions" :key="position">{{ position }}</option></select></label>
          <label>影像阶段<select v-model="photo.phase"><option value="before">清洗前</option><option value="process">作业中</option><option value="after">清洗后</option><option value="reinspection">补验</option></select></label>
          <label>拍摄人<input v-model="photo.capturedBy" required maxlength="80"></label>
        </div>
        <label>现场图片<input id="field-photo-file" type="file" accept="image/jpeg,image/png,image/webp" required @change="photoFile = ($event.target as HTMLInputElement).files?.[0]"></label>
        <p class="muted">每个机位、每个阶段只保留一张照片。可拍照或从相册选择 JPEG、PNG、WebP 图片，单张不超过 8 MB。</p>
        <div class="actions"><button class="ghost" type="button" @click="message = '演示版暂不上传视频，请上传清洗图片。'">上传视频</button></div>
        <p v-if="selectedMedia" class="notice">该机位的「{{ phaseLabel(photo.phase) }}」影像已有{{ selectedMedia.source === 'native_capture' ? '上传照片' : '演示预置照片' }}，再次上传会替换它。</p>
        <div class="media-progress">
          <p><strong>影像上传进度</strong> <span class="muted">{{ pairedPositions }} / {{ photoPositionsCount }} 个机位已有清洗前后影像</span></p>
          <div class="table-scroll">
            <table class="media-table">
              <thead><tr><th scope="col">机位</th><th v-for="phase in photoPhases" :key="phase" scope="col">{{ phaseLabel(phase) }}</th></tr></thead>
              <tbody>
                <template v-for="part in applicableParts" :key="part.code">
                  <tr class="part-row"><th colspan="5" scope="rowgroup">{{ part.name }}</th></tr>
                  <tr v-for="position in part.positions" :key="part.code + position" :class="{ 'is-selected': part.code === photo.componentCode && position === photo.position }">
                    <th scope="row">{{ position }}</th>
                    <td v-for="phase in photoPhases" :key="phase">
                      <span v-if="mediaFor(part.code, position, phase)?.source === 'native_capture'" class="done" role="img" aria-label="已上传">✓</span>
                      <span v-else-if="mediaFor(part.code, position, phase)" class="muted">演示</span>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          <p class="muted">✓ 已上传现场照片 · 「演示」为演示预置照片，上传后会被替换。验收前每个机位至少需要同一机位的清洗前、清洗后照片。</p>
        </div>
        <p v-if="requiresFunctionalSafety" class="notice">功能运行影像须先确认设备处于安全运行状态。</p>
        <label v-if="requiresFunctionalSafety" class="checkline"><input v-model="photo.functionalSafetyConfirmed" type="checkbox">我已现场确认设备运行安全</label>
        <button class="primary" :disabled="busy || !photoFile || (requiresFunctionalSafety && !photo.functionalSafetyConfirmed)">{{ busy ? '正在上传…' : '上传影像' }}</button>
      </form>

      <form v-if="canWork" id="order-acceptance" tabindex="-1" class="workflow-form acceptance-form" @submit.prevent="submitAcceptance">
        <h3>验收与补验</h3>
        <p>每个适用部件均需完成外观与定量检查，有功能运行项目的部件还需完成运行检查。提交前须保存作业记录和同一静态机位的清洗前、清洗后影像。</p>
        <label>验收人<input v-model="examiner" required maxlength="80"></label>
        <div v-for="check in checks" :key="check.componentCode + check.kind" class="check-row">
          <strong>{{ detail.positions.find(part => part.code === check.componentCode)?.name }} · {{ ({ visual: '外观', functional: '功能运行', quantitative: '定量' } as Record<string, string>)[check.kind] }}</strong>
          <div class="form-grid">
            <label>检查状态<select v-model="check.state"><option value="tested">已检查</option><option value="not_tested">待补验</option></select></label>
            <label>检查结论<select v-model="check.result" :disabled="check.state !== 'tested'"><option value="pass">合格</option><option value="fail">不合格</option></select></label>
          </div>
          <label>检查说明<input v-model="check.note" maxlength="1000"></label>
        </div>
        <button class="primary" :disabled="busy || !examiner">提交验收 / 补验结果</button>
      </form>
    </section>

    <section v-if="canWork || canRestore" class="workflow-step">
      <h2>隐患与处置</h2>
      <form v-if="canWork" class="form-stack workflow-form" @submit.prevent="createHazard">
        <h3>登记现场隐患</h3>
        <label>隐患描述<input v-model="hazard.description" required minlength="2" maxlength="1000"></label>
        <div class="form-grid">
          <label>等级<select v-model="hazard.level"><option value="low">低</option><option value="medium">中</option><option value="high">高</option></select></label>
          <label>责任方<input v-model="hazard.responsibleParty" required maxlength="80"></label>
        </div>
        <button class="ghost" :disabled="busy">登记隐患</button>
      </form>
      <div v-if="detail.hazards.length" class="hazard-list">
        <article v-for="item in detail.hazards" :key="item.id" class="record-card">
          <strong>{{ item.code }} · {{ item.description }}</strong>
          <span>{{ item.level }} · {{ item.responsible_party }} · {{ labels[item.status] ?? item.status }}</span>
          <form v-if="item.status === 'open'" class="form-stack" @submit.prevent="resolveHazard(item.id)">
            <label>处置方式<select v-model="hazardAction.mode"><option value="rectified">现场整改</option><option value="handed_over">书面移交</option></select></label>
            <div v-if="hazardAction.mode === 'rectified'" class="form-grid">
              <label>确认人<input v-model="hazardAction.confirmedBy" required maxlength="80"></label>
              <label>整改说明<input v-model="hazardAction.rectificationNote" required maxlength="1000"></label>
            </div>
            <div v-else class="form-grid">
              <label>移交单编号<input v-model="hazardAction.handoverNumber" required maxlength="100"></label>
              <label>接收人<input v-model="hazardAction.recipient" required maxlength="80"></label>
              <label>附件说明<input v-model="hazardAction.attachmentNote" maxlength="500"></label>
            </div>
            <button class="ghost" :disabled="busy">保存隐患处置</button>
          </form>
          <p v-else-if="item.details?.rectificationNote" class="muted">整改说明：{{ item.details.rectificationNote }}</p>
          <p v-else-if="item.details?.handoverNumber" class="muted">移交单 {{ item.details.handoverNumber }} · 接收人 {{ item.details.recipient }}</p>
        </article>
      </div>
    </section>

    <section v-if="canRestore" id="order-restoration" tabindex="-1" class="workflow-step">
      <h2>现场恢复确认</h2>
      <p v-if="openHazards.length" class="notice">仍有 {{ openHazards.length }} 项隐患未完成整改或书面移交。</p>
      <form class="form-stack workflow-form" @submit.prevent="action('restoration', { ...restoration, gasPower: restoration.gasPower, removedComponents: restoration.removedComponents, fireSystem: restoration.fireSystem })">
        <label>恢复确认人<input v-model="restoration.confirmedBy" required maxlength="80"></label>
        <label class="checkline"><input v-model="restoration.gasPower" type="checkbox">燃气、电源状态已恢复或确认安全</label>
        <label class="checkline"><input v-model="restoration.removedComponents" type="checkbox">已拆部件已复位并确认</label>
        <label class="checkline"><input v-model="restoration.fireSystem" type="checkbox">消防装置已恢复并确认</label>
        <label>无法恢复项目的说明<input v-model="restoration.noGasOrPowerReason" maxlength="200"></label>
        <button class="primary" :disabled="busy || openHazards.length > 0 || !restoration.gasPower || !restoration.removedComponents || !restoration.fireSystem">保存恢复确认</button>
      </form>
      <p v-if="detail.restoration" class="success">已由 {{ detail.restoration.confirmed_by }} 于 {{ detail.restoration.confirmed_at }} 完成恢复确认。</p>
    </section>

    <section v-if="canSign" id="order-sign" tabindex="-1" class="workflow-step">
      <h2>双方签署或拒签</h2>
      <ul class="plain">
        <li v-for="signature in detail.signatures" :key="signature.party">{{ signedParty(signature.party) }}：{{ signature.name }} · {{ signature.state === 'refused' ? '拒签' : '已确认' }}<span v-if="signature.details?.reason"> · {{ signature.details.reason }}</span></li>
      </ul>
      <form v-if="!contractorSignature" class="form-stack workflow-form" @submit.prevent="sign('contractor')">
        <h3>清洗方确认</h3>
        <label>签署人<input v-model="signer.contractor" required maxlength="80"></label>
        <SignaturePad ref="signaturePad" label="施工负责人手写签名（可选）" />
        <button class="primary" :disabled="busy">提交清洗方确认</button>
      </form>
      <form v-if="contractorSignature && !clientSignature" class="form-stack workflow-form" @submit.prevent="sign('client')">
        <h3>委托方确认</h3>
        <label>确认人<input v-model="signer.client" required maxlength="80"></label>
        <SignaturePad ref="signaturePad" label="验收负责人手写签名（可选）" />
        <button class="primary" :disabled="busy">确认验收</button>
      </form>
      <form v-if="contractorSignature && !clientSignature" class="form-stack workflow-form" @submit.prevent="sign('client', true)">
        <label>拒签原因<input v-model="signer.refusalReason" required minlength="1" maxlength="1000"></label>
        <label>拒签记录人<input v-model="signer.client" required maxlength="80"></label>
        <button class="danger" :disabled="busy">记录委托方拒签</button>
      </form>
    </section>

    <section v-if="detail.signatures.length" class="workflow-step">
      <h2>签署记录</h2>
      <ul class="plain">
        <li v-for="signature in detail.signatures" :key="signature.party">{{ signedParty(signature.party) }} · {{ signature.name }} · {{ signature.state === 'refused' ? '拒签' : '已确认' }}<span v-if="signature.details?.reason"> · 原因：{{ signature.details.reason }}</span>
          <img v-if="signatureSource(signature)" class="signature-image" :src="signatureSource(signature)" :alt="signature.name + '的手写签名'">
        </li>
      </ul>
    </section>

    <section v-if="detail.measurements.length || detail.workRecords.length || detail.acceptanceChecks.length || detail.restoration || detail.order.execution_state === 'pending_acceptance'" id="order-acceptance-record" tabindex="-1" class="workflow-step">
      <h2>履约记录摘要</h2>
      <h3 v-if="detail.workRecords.length">作业方法</h3>
      <ul class="plain"><li v-for="row in detail.workRecords" :key="row.component_code">{{ row.component }} · {{ row.methods.join('、') }} · {{ row.operator_name }}<span v-if="row.details?.wasteDisposal"> · 废弃物：{{ row.details.wasteDisposal }}</span></li></ul>
      <h3 v-if="detail.acceptanceChecks.length">验收项目</h3>
      <ul class="plain"><li v-for="(row, index) in detail.acceptanceChecks" :key="row.component_code + row.kind + index">{{ row.component }} · {{ row.kind }} · {{ labels[row.result] ?? row.result }} · {{ row.state === 'tested' ? '已检查' : '待补验' }}</li></ul>
      <p v-if="detail.restoration" class="muted">恢复确认人：{{ detail.restoration.confirmed_by }}</p>
    </section>

    <section v-if="detail.media.length" class="workflow-step">
      <h2>现场影像 <span class="muted">{{ detail.media.length }} 条</span></h2>
      <p>现场上传与演示预置影像均会标注来源。清洗前后影像须对应同一静态机位。</p>
      <p v-if="photoLocked && !readonly" class="notice">{{ photoLockedHint }}</p>
      <div class="media">
        <figure v-for="row in detail.media.filter(item => item.source === 'native_capture').slice(0, 4)" :key="row.id">
          <a v-if="readonly" :href="assetUrl('/media/' + row.id)" target="_blank" rel="noreferrer"><img :src="assetUrl('/media/' + row.id)" :alt="row.component + phaseLabel(row.phase)"></a>
          <img v-else :src="assetUrl('/media/' + row.id)" :alt="row.component + phaseLabel(row.phase)">
          <figcaption>{{ row.component }} · {{ row.position }} · {{ phaseLabel(row.phase) }} · {{ sourceLabel(row.source) }}</figcaption>
        </figure>
      </div>
      <details>
        <summary>展开完整影像索引</summary>
        <ul class="plain"><li v-for="row in detail.media" :key="row.id"><a :href="assetUrl('/media/' + row.id)" target="_blank" rel="noreferrer">{{ row.code }}</a> · {{ row.component }} · {{ row.position }} · {{ phaseLabel(row.phase) }} · {{ sourceLabel(row.source) }}</li></ul>
      </details>
    </section>

    <div v-if="detail.documents[0]" id="order-delivery" tabindex="-1"><DeliveryPanel :key="detail.documents[0].report_id" :readonly="readonly" :report-id="detail.documents[0].report_id" :expected-version="detail.order.version" :jobs="detail.documents.filter(doc => doc.report_id === detail.documents[0]?.report_id)" @refresh="emit('refresh')" /></div>

    <section v-if="correctionReportId" class="workflow-step">
      <h2>报告更正与后续记录</h2>
      <p class="notice">原报告及其 PDF 保持不变。以下更正作为追加记录，不替换报告快照。</p>
      <p v-if="correctionError" class="error" role="alert">{{ correctionError }}</p>
      <form v-if="!readonly && detail.documents.some(doc => doc.report_id === correctionReportId && doc.kind === 'report' && doc.report_status === 'issued')" class="form-stack workflow-form" @submit.prevent="appendCorrection">
        <label>更正原因<input v-model="correctionDraft.reason" required minlength="2" maxlength="500"></label>
        <label>更正内容<textarea v-model="correctionDraft.content" required minlength="2" maxlength="4000" rows="3"></textarea></label>
        <label>摘要<input v-model="correctionDraft.summary" required minlength="2" maxlength="500"></label>
        <label>记录人<input v-model="correctionDraft.recordedBy" required maxlength="80"></label>
        <button class="ghost" :disabled="correctionBusy">追加报告更正</button>
      </form>
      <ul v-if="corrections.length" class="plain">
        <li v-for="item in corrections" :key="item.id">更正 #{{ item.sequence }} · {{ item.summary }} · {{ item.recorded_by }} · {{ new Date(item.created_at).toLocaleString('zh-CN') }}<p>{{ item.reason }}：{{ item.content }}</p></li>
      </ul>
      <p v-else class="muted">尚无报告更正记录。</p>
    </section>
  </section>
</template>
