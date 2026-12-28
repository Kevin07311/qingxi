export interface DetailOrder {
  id: string;
  code: string;
  kind: string;
  scenario: string;
  site_name: string;
  site_id: string;
  address: string;
  cleaning_scope: string;
  execution_state: string;
  acceptance_result: string;
  signature_state: string;
  priority: string;
  version: number;
  planned_date: string;
  reclean_deadline: string | null;
  inspection_code: string | null;
  parent_code: string | null;
}

export interface WorkOrderDetailData {
  order: DetailOrder;
  positions: Array<{
    id: string;
    code: string;
    name: string;
    applicability: string;
    reason: string | null;
    positions: string[];
    functional: string[];
  }>;
  measurements: Array<{ point_name: string; thickness_mm: string; recorded_by: string; details: Record<string, unknown> }>;
  media: Array<{
    id: string;
    code: string;
    component_id: string;
    component_code: string;
    component: string;
    position: string;
    phase: string;
    source: string;
    captured_by: string;
    details: Record<string, unknown>;
  }>;
  documents: Array<{ report_id: string; code: string; report_status: string; kind: string; status: string; name: string }>;
  hazards: Array<{
    id: string;
    code: string;
    description: string;
    level: string;
    status: string;
    responsible_party: string;
    details: Record<string, unknown>;
  }>;
  siteVerified: boolean;
  checkin: { trace_code_id: string | null; checked_in_by: string | null; verified_at: string } | null;
  safetyChecklist: Record<string, unknown> | null;
  workRecords: Array<{
    component_code: string;
    component: string;
    methods: string[];
    operator_name: string;
    details: Record<string, unknown>;
  }>;
  acceptanceChecks: Array<{
    component_code: string;
    component: string;
    kind: string;
    state: string;
    result: string;
    details: Record<string, unknown>;
  }>;
  restoration: { confirmed_by: string; confirmed_at: string; details: Record<string, unknown> } | null;
  signatures: Array<{ party: string; name: string; state: string; details: Record<string, unknown> }>;
}
