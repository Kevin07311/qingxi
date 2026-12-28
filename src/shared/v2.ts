export type ConsultationCategory = 'business' | 'fault';
export type ConsultationStatus = 'received' | 'accepted' | 'resolved';
export interface ConsultationReceipt {
  code: string;
  created_at: string;
}
export interface ConsultationProgress extends ConsultationReceipt {
  status: ConsultationStatus;
  organizer_note: string;
  updated_at: string;
}
export interface ConsultationItem extends ConsultationReceipt {
  id: string;
  category: ConsultationCategory;
  message: string;
  site_id: string | null;
  work_order_id: string | null;
  status: ConsultationStatus;
  site_name: string | null;
  order_code: string | null;
  organizer_note: string;
  version: number;
  updated_at: string;
}
export interface HistoryData {
  business_date: string;
  sites: Array<{ id: string; code: string; name: string; address: string; scenario: string }>;
  orders: Array<{ id: string; code: string; site_id: string; site_name: string; scenario: string; kind: string; planned_date: string; business_date: string | null; execution_state: string; acceptance_result: string; signature_state: string; parent_id: string | null; parent_code: string | null; reclean_deadline: string | null }>;
  reports: Array<{ id: string; work_order_id: string; code: string; version: number; status: string; document_status: string | null; certificate_a4_status: string | null; certificate_label_status: string | null; business_date: string; generated_at: string; result: string; signature_state: string; reason: string; deadline: string; retention_date: string; retention_due: boolean; corrections: Array<{ id: string; sequence: number; reason: string; content: string; summary: string; recorded_by: string; created_at: string; content_hash: string }> }>;
  inspections: Array<{ id: string; code: string; site_id: string; site_name: string; business_date: string; inspector: string; kind: string; state: string; triggered: boolean; trigger_threshold_mm: number | null; order_id: string | null; order_code: string | null; order_priority: string | null; measurements: Array<{ point_name: string; thickness_mm: string; recorded_by: string }> }>;
  postings: Array<{ id: string; report_id: string; sequence: number; state: string; location: string; recorder: string; created_at: string }>;
}
export interface RectificationData {
  sites: Array<{ id: string; name: string }>;
  hazards: Array<{ id: string; code: string; site_id: string; site_name: string; order_id: string; order_code: string; description: string; level: string; status: string; responsible_party: string; details: Record<string, unknown>; updated_at: string }>;
  acceptance: Array<{ order_id: string; order_code: string; site_id: string; site_name: string; result: 'fail' | 'incomplete'; responsible_party: string; status: string; deadline: string | null; overdue: boolean; reclean_order_id: string | null; reclean_code: string | null; source_report_id: string | null; source_report_code: string | null; reinspection_result: string | null }>;
}
export const consultationCategoryLabels: Record<ConsultationCategory, string> = { business: '业务咨询', fault: '故障报修' };
export const consultationStatusLabels: Record<ConsultationStatus, string> = { received: '待处理', accepted: '已受理', resolved: '已处理' };
