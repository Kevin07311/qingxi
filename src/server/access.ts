import { AppError } from './security.js';

export type Role = 'participant' | 'organizer';
export type Actor = 'staff' | 'store';
export type AccountRole = 'company_admin' | 'staff' | 'store';
export type AccountStatus = 'active' | 'pending' | 'disabled';
export interface Auth {
  session_id: string;
  generation: number;
  role: Role;
  company_id: string | null;
  actor: Actor;
  store_trace_site_id: string | null;
  account_id: string | null;
  account_role: AccountRole | null;
  account_status: AccountStatus | null;
}

export function companyValues(auth: Pick<Auth, 'company_id'>): string[] { return auth.company_id ? [auth.company_id] : []; }
export function companyPredicate(auth: Pick<Auth, 'company_id'>, column: string, parameter: number): string {
  return auth.company_id ? ` AND ${column}=$${parameter}::uuid` : '';
}
export function storeValues(auth: Pick<Auth, 'actor' | 'store_trace_site_id'>): string[] {
  return auth.actor === 'store' && auth.store_trace_site_id ? [auth.store_trace_site_id] : [];
}
export function storePredicate(auth: Pick<Auth, 'actor' | 'store_trace_site_id'>, column: string, parameter: number): string {
  return auth.actor === 'store' && auth.store_trace_site_id ? ` AND ${column}=$${parameter}::uuid` : '';
}
export function requireCompany(auth: Auth): string {
  if (!auth.company_id) throw new AppError(403, 'COMPANY_SCOPE', '当前身份未绑定履约公司');
  return auth.company_id;
}
export function requireCompanyAdmin(auth: Auth): string {
  if (auth.actor !== 'staff' || (auth.account_id ? auth.account_role !== 'company_admin' : auth.role !== 'participant')) throw new AppError(403, 'COMPANY_ADMIN', '该操作需要履约公司管理员身份');
  return requireCompany(auth);
}
export function requireStore(auth: Auth): string {
  if (auth.role !== 'participant' || auth.actor !== 'store' || !auth.store_trace_site_id || (auth.account_id && auth.account_role !== 'store')) {
    throw new AppError(403, 'STORE_ROLE', '请以门店负责人身份操作');
  }
  return auth.store_trace_site_id;
}
export function requireStaff(auth: Auth): string {
  const companyId = requireCompany(auth);
  if (auth.actor !== 'staff' || auth.account_role === 'store') throw new AppError(403, 'STAFF_ROLE', '该操作需要施工人员身份');
  return companyId;
}

export interface OrderScope { sql: string; values: string[] }
/** Build the shared work-order visibility predicate for a query that has joined work_orders w and sites s. */
export function orderScope(auth: Auth, orderAlias = 'w', siteAlias = 's', parameter = 1): OrderScope {
  if (auth.role === 'organizer') return { sql: '', values: [] };
  const clauses = [`${siteAlias}.company_id=$${parameter}::uuid`];
  const values = [requireCompany(auth)];
  if (auth.account_role === 'staff') {
    clauses.push(`EXISTS(SELECT 1 FROM order_assignments oa WHERE oa.work_order_id=${orderAlias}.id AND oa.account_id=$${parameter + values.length}::uuid)`);
    values.push(auth.account_id ?? '');
  }
  if (auth.actor === 'store' && auth.store_trace_site_id) {
    clauses.push(`${siteAlias}.trace_site_id=$${parameter + values.length}::uuid`);
    values.push(auth.store_trace_site_id);
  }
  return { sql: ' AND ' + clauses.join(' AND '), values };
}

export async function assertOrderAccess(connection: { query<T>(sql: string, values?: unknown[]): Promise<{ rows: T[] }> }, auth: Auth, orderId: string) {
  const scope = orderScope(auth);
  const row = (await connection.query<{ id: string }>(
    'SELECT w.id FROM work_orders w JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id WHERE w.session_id=$1 AND w.generation=$2 AND w.id=$3' +
    scope.sql.replaceAll('$1', '$4').replaceAll('$2', '$5').replaceAll('$3', '$6'),
    [auth.session_id, auth.generation, orderId, ...scope.values],
  )).rows[0];
  if (!row) throw new AppError(404, 'ORDER', '当前身份无权访问这张工单');
}
