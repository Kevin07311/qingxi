import { randomUUID } from 'node:crypto';
import { AppError, canonical, digest } from './security.js';
import type { Connection, Database } from './db.js';
import { transaction } from './db.js';
import type { Auth } from './access.js';
import { assertOrderAccess } from './access.js';

export interface WorkflowOrder {
  id: string;
  session_id: string;
  generation: number;
  site_id: string;
  version: number;
  execution_state: string;
  acceptance_result: string;
  signature_state: string;
  priority: string;
  business_date: string;
}

export interface WorkflowInput {
  sessionId: string;
  generation: number;
  orderId: string;
  companyId: string | null;
  traceSiteId: string | null;
  requestId: string;
  expectedVersion: number;
  action: string;
  payload: unknown;
  auth?: Auth;
}

export async function mutateWorkOrder<T extends Record<string, unknown>>(
  db: Database,
  input: WorkflowInput,
  apply: (connection: Connection, order: WorkflowOrder) => Promise<T>,
): Promise<T & { version: number }> {
  return transaction(db, async connection => {
    const session = (await connection.query<{ business_date: string }>(
      "SELECT business_date::text FROM demo_sessions WHERE id=$1 AND generation=$2 AND status='active' AND expires_at>now() FOR UPDATE",
      [input.sessionId, input.generation],
    )).rows[0];
    if (!session) throw new AppError(409, 'SCENE_CHANGED', '场次已更新或已关闭，请重新进入');

    const order = (await connection.query<WorkflowOrder>(
      'SELECT w.id,w.session_id,w.generation,w.site_id,w.version,w.execution_state,w.acceptance_result,w.signature_state,w.priority,$5::text AS business_date ' +
      'FROM work_orders w JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id ' +
      'WHERE w.session_id=$1 AND w.generation=$2 AND w.id=$3 AND ($4::uuid IS NULL OR s.company_id=$4) AND ($6::uuid IS NULL OR s.trace_site_id=$6) FOR UPDATE OF w',
      [input.sessionId, input.generation, input.orderId, input.companyId, session.business_date, input.traceSiteId],
    )).rows[0];
    if (!order) throw new AppError(404, 'ORDER', '当前场次没有这张工单');
    if (input.auth) await assertOrderAccess(connection, input.auth, input.orderId);

    const payloadHash = digest(canonical(input.payload));
    const previous = (await connection.query<{
      work_order_id: string;
      action: string;
      payload_hash: string;
      response: T & { version: number };
    }>(
      'SELECT work_order_id,action,payload_hash,response FROM work_order_events WHERE session_id=$1 AND generation=$2 AND request_id=$3',
      [input.sessionId, input.generation, input.requestId],
    )).rows[0];
    if (previous) {
      if (previous.work_order_id !== input.orderId || previous.action !== input.action || previous.payload_hash !== payloadHash) {
        throw new AppError(409, 'REQUEST_ID_REUSED', 'requestId 已用于另一条请求，请生成新的请求编号');
      }
      return previous.response;
    }

    if (order.version !== input.expectedVersion) {
      throw new AppError(409, 'VERSION_CONFLICT', '工单已被更新，请刷新后再提交');
    }

    const result = await apply(connection, order);
    const next = (await connection.query<{ version: number }>(
      'UPDATE work_orders SET version=version+1 WHERE session_id=$1 AND generation=$2 AND id=$3 RETURNING version',
      [input.sessionId, input.generation, input.orderId],
    )).rows[0];
    if (!next) throw new AppError(409, 'ORDER_CHANGED', '工单已更新，请刷新后重试');

    const response = { ...result, version: next.version } as T & { version: number };
    await connection.query(
      'INSERT INTO work_order_events(id,session_id,generation,work_order_id,request_id,action,payload_hash,response) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [randomUUID(), input.sessionId, input.generation, input.orderId, input.requestId, input.action, payloadHash, JSON.stringify(response)],
    );
    return response;
  });
}

export function requireState(order: WorkflowOrder, allowed: string[]) {
  if (!allowed.includes(order.execution_state)) {
    throw new AppError(409, 'INVALID_STATE', '当前工单状态不允许此操作');
  }
}

export function parseDetails(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}
