export const progressSteps = [
  { key: 'A', label: 'A 正常周期清洗' }, { key: 'B', label: 'B 测厚触发加急' },
  { key: 'C', label: 'C 不合格与复洗' }, { key: 'D', label: 'D 合格与拒签' },
  { key: 'ledger', label: '委托方看板与台账' }, { key: 'quotation', label: '分项报价' },
] as const;
export const progressLabels = { not_started: '待演示', in_progress: '演示中', completed: '已演示' } as const;
export const evaluationLabels = { accepted: '认可', adjust: '需调整', rejected: '不认可' } as const;
export const metricLabels = {
  orders: '本季度工单', pass: '合格', fail: '不合格', incomplete: '待补验',
  refused: '委托方拒签', reclean: '待复洗', due: '到期或立即清洗',
} as const;
export type Metric = keyof typeof metricLabels;
export interface ClientOrder {
  id: string; code: string; site_id: string; site_name: string; scenario: string;
  kind: string; priority: string; planned_date: string; execution_state: string;
  acceptance_result: string; signature_state: string; parent_id: string | null;
  parent_code: string | null; reclean_deadline: string | null;
}
export interface ClientReport {
  id: string; work_order_id: string; code: string; version: number; status: string;
  business_date: string; generated_at: string; result: string; signature_state: string;
  reason: string; deadline: string; retention_date: string; retention_due: boolean;
}
export interface SiteLedger {
  id: string; name: string; address: string; code: string; scenario: string; cycle_days: number;
  last_success_date: string | null; baseline_source: string; due_date: string | null;
  due: boolean; reminder: 'thickness' | 'initial' | 'overdue' | 'due' | 'scheduled';
  initial_task: { id: string; title: string; work_order_id: string | null } | null;
  immediate_order_ids: string[]; latest_result: string; latest_signature: string;
  action_deadlines: Array<{ order_id: string; code: string; result: string; deadline: string | null; overdue: boolean }>;
}
export interface ClientDashboard {
  business_date: string; quarter_start: string; quarter_end: string;
  counts: Record<Metric, number>; orders: ClientOrder[]; sites: SiteLedger[];
  retention: Array<ClientReport & { site_id: string; site_name: string }>;
}
export interface SiteHistory {
  business_date: string; site: SiteLedger; orders: ClientOrder[]; reports: ClientReport[];
  postings: Array<{ id: string; report_id: string; sequence: number; state: string; location: string; recorder: string; created_at: string; content_hash: string }>;
}
export interface ProgressItem {
  key: string; label: string; state: keyof typeof progressLabels; version: number; updated_at: string | null;
}
export interface FeedbackView {
  id: string; item: string; evaluation: keyof typeof evaluationLabels; notes: string;
  created_at: string; context: { title?: string; generation?: number; businessDate?: string; progress?: ProgressItem[] };
}
export interface OrganizerView { progress: ProgressItem[]; feedback: FeedbackView[] }
export interface QuotationLine { name: string; unit: string; quantity: number; unitPriceFen: number; amountFen: number }
export interface QuotationView {
  title: string; notice: string; cleaning: QuotationLine[]; services: QuotationLine[];
  cleaningSubtotalFen: number; servicesSubtotalFen: number; totalFen: number;
  accrual: { basis: string; basisFen: number; basisPoints: number; amountFen: number; explanation: string };
}
