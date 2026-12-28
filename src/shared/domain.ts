import { z } from 'zod';
export const STANDARD = 'DB43/T 300002-2026';
export const SEED_VERSION = 'phase3-v1';
export const RULE_VERSION = 'demo-rules-v1';
export const DEMO_RULES = { version: RULE_VERSION, source: '设计资料预置参数', maxCycleDays: 90, thicknessTriggerMm: 5, residueLimitMgPer100Cm2: 5, labelMm: [100,150] } as const;
export const DEMO_NOTICE = '演示环境 · 示例数据 · 非正式系统 · 不作为履约证据';
export const DOCUMENT_NOTICE = '演示样本 · 非履约证据';
export const REPORT_NOTICE = '本报告为本次作业的验收记录，不构成对场所整体合规状况的认定，不替代监管部门检查结论，不作为排放达标证明。';
export const CERTIFICATE_NOTICE = '本证明由清洗单位出具，用于现场张贴与查验；不作为监管部门认定，不替代使用单位自身的记录义务';
export const executionStates = ['pending_assignment','assigned','preflight','in_progress','pending_acceptance','pending_restoration','pending_signature','issued','archived','voided'] as const;
export const resultStates = ['pending','pass','fail','incomplete'] as const;
export const signatureStates = ['pending','contractor_signed','both_signed','client_refused'] as const;
export const labels: Record<string,string> = { pending_assignment:'待派工', assigned:'已派工',preflight:'开工前置',in_progress:'作业中',pending_acceptance:'待验收',pending_restoration:'待恢复',pending_signature:'待签署',issued:'已出具',archived:'已归档',voided:'已作废',pending:'待完成',pass:'合格',fail:'不合格',incomplete:'待补验',contractor_signed:'清洗方已签',both_signed:'双方已签',client_refused:'委托方拒签',queued:'排队中',running:'生成中',succeeded:'已生成',failed:'生成失败',cancelled:'已取消' };
export const components = [
 { code:'hood',name:'烟罩',positions:['整体含排风口','油槽与内侧','集油槽边缘测厚点','导油板下沿测厚点'],functional:[] },
 { code:'baffle',name:'挡油板',positions:['整体','悬挂静置状态'],functional:[] },
 { code:'water_wheel',name:'运水风轮',positions:['整体','旋转状态'],functional:['旋转状态'] },
 { code:'duct',name:'排油烟管道',positions:['内部断面一','内部断面二','接缝与密封胶'],functional:[] },
 { code:'fan',name:'排油烟风机',positions:['机箱四壁','机壳底部','叶轮','运行状态'],functional:['运行状态'] },
 { code:'purifier',name:'油烟净化器',positions:['电场或极板','四壁与挡油网','线路连接','通电指示灯','通透性'],functional:['通电指示灯'] },
 { code:'photolysis',name:'光解净化装置',positions:['发光管与管框','发光状态','挡光挡油板安装'],functional:['发光状态'] },
] as const;
export const loginSchema = z.object({ password:z.string().min(1).max(200),role:z.enum(['participant','organizer']).default('participant') });
export const resetSchema = z.object({ generation:z.number().int().positive(),confirmation:z.literal('重置演示') });
export const dateSchema = z.object({ date:z.iso.date(),generation:z.number().int().positive() });
export interface SessionView { id:string;title:string;generation:number;business_date:string;status:string;expires_at:string;seed_version:string; }
export interface WorkOrderView { id:string;code:string;scenario:string;site_name:string;execution_state:string;acceptance_result:string;signature_state:string;priority:string;media_count:number; }
export interface ReportFieldworkSnapshot {
  safetyChecklist: Record<string, unknown> | null;
  measurements: Array<{ point_name: string; thickness_mm: string; recorded_by: string; details: Record<string, unknown> }>;
  workRecords: Array<{ code: string; name: string; methods: string[]; operator_name: string; details: Record<string, unknown> }>;
  acceptanceChecks: Array<{ code: string; name: string; kind: string; state: string; result: string; details: Record<string, unknown> }>;
  hazards: Array<{ code: string; description: string; level: string; state: string; responsible_party: string; details: Record<string, unknown> }>;
  restoration: { confirmed_by: string; confirmed_at: string; details: Record<string, unknown> } | null;
}
export interface ReportSignatureSnapshot { party: 'contractor' | 'client'; name: string; state: 'signed' | 'refused'; signedAt: string; reason: string; }
export interface ReportSnapshot { number:string;version:number;standard:string;ruleVersion:string;site:string;address:string;company:string;businessDate:string;generatedAt:string;result:'pass'|'fail'|'incomplete';signatureState:string;reason:string;deadline:string;signers:string[];media:Array<{id:string;component:string;position:string;phase:string;source:string;hash:string}>;fieldwork?: ReportFieldworkSnapshot;signatures?: ReportSignatureSnapshot[]; }


export interface PostingRecord {
  id: string;
  sequence: number;
  state: 'posted' | 'unable_to_post';
  location: string;
  recorder: string;
  created_at: string;
  content_hash: string;
  details: {
    code: string;
    reportCode: string;
    reportVersion: number;
    certificateCode: string;
    createdAt: string;
    state: string;
    location: string;
    recorder: string;
    explanation: string;
    notice: string;
    photos: Array<{ id: string; sha256: string; source: string; received_at: string }>;
  };
}
export interface VerificationView {
  code: string;
  version: number;
  result: string;
  signature_state: string;
  business_date: string;
  generated_at: string;
  report_status: string;
  content_digest: string;
  content_hash: string;
  signatures: ReportSignatureSnapshot[];
  evidence: {
    before_count: number;
    after_count: number;
    native_capture_count: number;
    demo_count: number;
    supplementary_count: number;
    detection_count: number;
    quantitative_status: string;
  };
  deadline: string;
  reason: string;
  posting: { state: string; recorded_at: string | null; content_hash: string | null };
  notice: string;
  report_notice: string;
}
