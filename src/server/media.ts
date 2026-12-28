import type { Connection } from './db.js';

// 同一部件、机位、阶段只保留一张当前影像。重新上传时旧记录标记 replacedBy，
// 不再出现在影像列表、验收核对、报告和档案中，但文件仍可按影像编号读取。
export const currentMedia = (alias = '') => `${alias ? alias + '.' : ''}details->>'replacedBy' IS NULL`;

export async function supersedeMedia(
  connection: Connection, scope: { sessionId: string; generation: number; orderId: string },
  componentId: string, position: string, phase: string, replacementCode: string,
) {
  const previous = (await connection.query<{ id: string; code: string }>(
    `SELECT id,code FROM media_evidence WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 AND component_id=$4 AND position=$5 AND phase=$6 AND ${currentMedia()} ORDER BY received_at FOR UPDATE`,
    [scope.sessionId, scope.generation, scope.orderId, componentId, position, phase],
  )).rows;
  const replacedAt = new Date().toISOString();
  for (const row of previous) {
    await connection.query("UPDATE media_evidence SET details=details||$1::jsonb WHERE id=$2", [JSON.stringify({ replacedBy: replacementCode, replacedAt }), row.id]);
  }
  return previous.map(row => row.code);
}
