import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { DEMO_NOTICE, DOCUMENT_NOTICE, type PostingRecord, type ReportSnapshot } from '../shared/domain.js';
import type { Config } from './config.js';
import { transaction, type Database } from './db.js';
import { currentMedia } from './media.js';
import { AppError, canonical, digest } from './security.js';
import { renderRecord } from './delivery-pdf.js';
import { zip, type ZipEntry } from './zip.js';
import { orderScope, type Auth } from './access.js';

type Scope = Auth;
interface Asset { name: string; source: string; file?: string; data?: Buffer; render?: () => Promise<Buffer>; expectedHash?: string }

export async function privatePath(config: Config, key: string) {
  const root = await realpath(config.DATA_DIR);
  const candidate = resolve(root, key);
  if (!candidate.startsWith(root + sep)) throw new AppError(404, 'FILE', '文件不可用');
  const file = await realpath(candidate).catch(() => { throw new AppError(409, 'FILE_MISSING', '档案文件缺失，请重新生成或补传'); });
  if (!file.startsWith(root + sep) || !(await stat(file)).isFile()) throw new AppError(404, 'FILE', '文件不可用');
  return file;
}

async function fileHash(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const sourceLabel = (source: string) => source === 'native_capture' ? '现场上传' : source === 'supplementary' ? '补录影像' : '演示预置';
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');

export async function archiveReport(db: Database, config: Config, scope: Scope, reportId: string) {
  const bundle = await transaction(db, async connection => {
    const session = await connection.query("SELECT 1 FROM demo_sessions WHERE id=$1 AND generation=$2 AND status='active' AND expires_at>now() FOR UPDATE", [scope.session_id, scope.generation]);
    if (!session.rowCount) throw new AppError(409, 'SCENE_CHANGED', '场次已更新，请重新进入');
    const args = [scope.session_id, scope.generation, reportId];
    const orderAccess = orderScope(scope, 'w', 's', 4);
    const report = (await connection.query<{ code: string; version: number; snapshot: ReportSnapshot; content_hash: string; file_hash: string; storage_key: string; a4_key: string; label_key: string; certificate_code: string; work_order_id: string; parent_id: string | null }>(
      "SELECT r.*,c.a4_key,c.label_key,c.code AS certificate_code,w.parent_id FROM report_versions r JOIN certificates c ON c.report_id=r.id JOIN work_orders w ON w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id WHERE r.session_id=$1 AND r.generation=$2 AND r.id=$3 AND r.status='issued'"+orderAccess.sql, [...args, ...orderAccess.values],
    )).rows[0];
    if (!report) throw new AppError(404, 'REPORT', '报告尚未出具或已失效');
    const jobs = await connection.query("SELECT kind FROM document_jobs WHERE report_id=$1 AND status='succeeded'", [reportId]);
    if (jobs.rowCount !== 3 || !report.storage_key || !report.a4_key || !report.label_key) throw new AppError(409, 'DOCUMENTS_PENDING', '档案需要报告和两种证明全部生成');
    const media = (await connection.query<{ id: string; code: string; derived_key: string; derived_sha256: string; source: string; details: Record<string, unknown> }>('SELECT id,code,derived_key,derived_sha256,source,details FROM media_evidence WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 AND '+currentMedia(), [scope.session_id, scope.generation, report.work_order_id])).rows;
    const supplements = (await connection.query<PostingRecord>('SELECT id,sequence,state,location,recorder,created_at::text,details,content_hash FROM posting_supplements WHERE session_id=$1 AND generation=$2 AND report_id=$3 ORDER BY sequence', args)).rows;
    const photos = (await connection.query<{ id: string; storage_key: string; sha256: string; supplement_id: string }>('SELECT id,storage_key,sha256,supplement_id FROM posting_photos WHERE session_id=$1 AND generation=$2 AND report_id=$3 AND supplement_id IS NOT NULL', args)).rows;
    const links = (await connection.query('SELECT w.code,w.kind,w.parent_id,p.code AS parent_code,r.code AS report_code,r.version,r.status,r.content_hash FROM work_orders w LEFT JOIN work_orders p ON p.id=w.parent_id LEFT JOIN report_versions r ON r.work_order_id=w.id WHERE w.session_id=$1 AND w.generation=$2 AND (w.id=$3 OR w.id=$4 OR w.parent_id=$3) ORDER BY w.code,r.version', [scope.session_id, scope.generation, report.work_order_id, report.parent_id])).rows;
    const linkedHazards = (await connection.query('SELECT code,description,level,state,responsible_party,details FROM hazards WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 ORDER BY code', [scope.session_id, scope.generation, report.work_order_id])).rows;
    const corrections = (await connection.query('SELECT id,sequence,reason,content,summary,recorded_by,actor,created_at::text,content_hash FROM report_corrections WHERE session_id=$1 AND generation=$2 AND report_id=$3 ORDER BY sequence', args)).rows;
    const hazardHistory = (await connection.query('SELECT hazard_id,event_type,previous_state,state,details,actor,created_at::text FROM hazard_history WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 ORDER BY created_at,id', [scope.session_id, scope.generation, report.work_order_id])).rows;
    const acceptanceHistory = (await connection.query('SELECT event_type,result,checks,recorded_by,created_at::text FROM acceptance_history WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 ORDER BY created_at,id', [scope.session_id, scope.generation, report.work_order_id])).rows;
    const signatures = (await connection.query('SELECT party,name,state,signed_at::text,details,snapshot_hash FROM signatures WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 ORDER BY signed_at,id', [scope.session_id, scope.generation, report.work_order_id])).rows;
    return { report, media, supplements, photos, links, linkedHazards, corrections, hazardHistory, acceptanceHistory, signatures };
  });
  const { report, supplements } = bundle;
  if (digest(canonical(report.snapshot)) !== report.content_hash) throw new AppError(409, 'INTEGRITY', '报告快照摘要校验失败');
  const assets: Asset[] = [
    { name: report.code + '.pdf', source: '冻结报告', file: await privatePath(config, report.storage_key), expectedHash: report.file_hash },
    { name: report.certificate_code + '-A4.pdf', source: '记录证明', file: await privatePath(config, report.a4_key) },
    { name: report.certificate_code + '-100x150.pdf', source: '记录证明', file: await privatePath(config, report.label_key) },
    { name: 'report-snapshot.json', source: '冻结报告快照', data: json({ notice: DEMO_NOTICE, reportCode: report.code, contentHash: report.content_hash, snapshot: report.snapshot }) },
    { name: 'reinspection-links.json', source: '复洗与复检关联索引', data: json({ notice: DEMO_NOTICE, links: bundle.links }) },
    { name: 'report-corrections.json', source: '后续报告更正记录', data: json({ notice: DEMO_NOTICE, originalSnapshotHash: report.content_hash, corrections: bundle.corrections }) },
    { name: 'acceptance-history.json', source: '验收原始事实与后续记录', data: json({ notice: DEMO_NOTICE, originalSnapshotHash: report.content_hash, history: bundle.acceptanceHistory }) },
    { name: 'hazard-history.json', source: '隐患原始事实与后续状态记录', data: json({ notice: DEMO_NOTICE, originalSnapshotHash: report.content_hash, history: bundle.hazardHistory }) },
    { name: 'signatures.json', source: '签署记录及签名关联信息', data: json({ notice: DEMO_NOTICE, originalSnapshotHash: report.content_hash, signatures: bundle.signatures }) },
  ];
  const indexedMedia = [];
  for (const signature of bundle.signatures) {
    const key = signature.details?.signatureImage;
    if (typeof key === 'string' && /^signatures\/[0-9a-f-]{36}\/g\d+\/[0-9a-f-]{36}\.png$/.test(key)) {
      const file = await privatePath(config, key);
      assets.push({ name: 'signatures/' + signature.party + '-' + signature.name.replaceAll(/[\\/:*?"<>|]/g, '_') + '.png', source: '页面展示签名关联文件', file });
    }
  }
  const pairs = new Map<string, { before?: string; after?: string; beforeSource?: string; afterSource?: string }>();
  for (const item of report.snapshot.media) {
    const media = bundle.media.find(row => row.code === item.id);
    if (!media || media.derived_sha256 !== item.hash) throw new AppError(409, 'INTEGRITY', '影像索引与报告快照不一致');
    const file = await privatePath(config, media.derived_key);
    if (await fileHash(file) !== item.hash) throw new AppError(409, 'INTEGRITY', '档案影像摘要校验失败');
    indexedMedia.push({ ...item, sourceLabel: sourceLabel(item.source), details: media.details });
    const pairKey = item.component + '/' + item.position;
    const pair = pairs.get(pairKey) ?? {};
    if (item.phase === 'before') { pair.before = file; pair.beforeSource = sourceLabel(item.source); }
    if (item.phase === 'after') { pair.after = file; pair.afterSource = sourceLabel(item.source); }
    pairs.set(pairKey, pair);
    assets.push({ name: 'media/' + item.id + '.jpg', source: sourceLabel(item.source), render: async () => {
      const image = await sharp(file).resize(1100, 720, { fit: 'contain', background: '#ffffff' }).toBuffer();
      const label = Buffer.from('<svg width="1100" height="60"><rect width="1100" height="60" fill="white"/><text x="16" y="38" font-family="sans-serif" font-size="22">DEMO / NON-PERFORMANCE EVIDENCE / ' + item.id.replaceAll('&', '&amp;').replaceAll('<', '&lt;') + '</text></svg>');
      return sharp(image).composite([{ input: label, gravity: 'southwest' }]).jpeg({ quality: 80 }).toBuffer();
    } });
  }
  let pairIndex = 0;
  const pairRecords = [];
  for (const [position, pair] of pairs) {
    if (!pair.before || !pair.after) continue;
    const name = 'pairs/DEMO-PAIR-' + String(++pairIndex).padStart(3, '0') + '.jpg';
    pairRecords.push({ file: name, position, beforeSource: pair.beforeSource, afterSource: pair.afterSource });
    assets.push({ name, source: '同机位前后配对图', render: async () => {
      const before = await sharp(pair.before!).resize(550, 390, { fit: 'contain', background: '#ffffff' }).toBuffer();
      const after = await sharp(pair.after!).resize(550, 390, { fit: 'contain', background: '#ffffff' }).toBuffer();
      const label = Buffer.from('<svg width="1100" height="70"><rect width="1100" height="70" fill="white"/><text x="15" y="28" font-family="sans-serif" font-size="20">DEMO / NON-PERFORMANCE EVIDENCE</text><text x="15" y="58" font-family="sans-serif" font-size="18">BEFORE</text><text x="565" y="58" font-family="sans-serif" font-size="18">AFTER</text></svg>');
      return sharp({ create: { width: 1100, height: 460, channels: 3, background: '#ffffff' } }).composite([{ input: before, left: 0, top: 0 }, { input: after, left: 550, top: 0 }, { input: label, left: 0, top: 390 }]).jpeg({ quality: 80 }).toBuffer();
    } });
  }
  assets.push({ name: 'media-index.json', source: '冻结影像索引', data: json({ notice: DEMO_NOTICE, media: indexedMedia, pairs: pairRecords }) });
  for (const supplement of supplements) {
    if (digest(canonical(supplement.details)) !== supplement.content_hash) throw new AppError(409, 'INTEGRITY', '张贴补充记录摘要校验失败');
    const images: Array<{ file: string; label: string }> = [];
    for (const item of supplement.details.photos) {
      const photo = bundle.photos.find(row => row.id === item.id && row.supplement_id === supplement.id);
      if (!photo || photo.sha256 !== item.sha256) throw new AppError(409, 'INTEGRITY', '张贴照片索引不完整');
      const file = await privatePath(config, photo.storage_key);
      images.push({ file, label: '现场上传 · ' + item.id + ' · ' + item.received_at });
      assets.push({ name: 'posting/' + item.id + '.jpg', source: '现场上传', file, expectedHash: item.sha256 });
    }
    const details = supplement.details;
    assets.push({ name: 'posting/' + details.code + '.json', source: '张贴归档补充记录', data: json(supplement) });
    assets.push({ name: 'posting/' + details.code + '.pdf', source: '张贴归档补充记录', render: async () => renderRecord('张贴归档补充记录', details.code, [
      '关联报告 ' + details.reportCode + ' / V' + details.reportVersion, '记录证明 ' + details.certificateCode,
      '状态 ' + (supplement.state === 'posted' ? '已张贴回传' : '无法张贴'), '位置 ' + supplement.location, '记录人 ' + supplement.recorder,
      '实际时间 ' + supplement.created_at, '现场说明 ' + details.explanation, '独立摘要 ' + supplement.content_hash,
    ], await Promise.all(images.map(async image => ({ data: await readFile(image.file), label: image.label })))) });
  }
  const hazardSource = report.snapshot.fieldwork ? '冻结报告中的隐患移交记录' : '关联隐患导出快照（导出时）';
  for (const hazard of report.snapshot.fieldwork?.hazards ?? bundle.linkedHazards) {
    if (hazard.state !== 'handed_over') continue;
    assets.push({ name: 'hazards/' + hazard.code + '.json', source: hazardSource, data: json({ source: hazardSource, exportedAt: new Date().toISOString(), ...hazard }) });
    assets.push({ name: 'hazards/' + hazard.code + '.pdf', source: '隐患书面移交单', render: async () => renderRecord('隐患书面移交单', hazard.code, [
      hazardSource, '关联报告 ' + report.code + ' / V' + report.version, '隐患 ' + hazard.description, '等级 ' + hazard.level, '责任方 ' + hazard.responsible_party,
      ...Object.entries(hazard.details).map(([key, value]) => key + '　' + String(value)),
    ]) });
  }
  for (const asset of assets) {
    if (asset.file && asset.expectedHash && await fileHash(asset.file) !== asset.expectedHash) throw new AppError(409, 'INTEGRITY', '档案文件摘要校验失败');
  }
  const active = await db.query("SELECT 1 FROM demo_sessions WHERE id=$1 AND generation=$2 AND status='active' AND expires_at>now()", [scope.session_id, scope.generation]);
  if (!active.rowCount) throw new AppError(409, 'SCENE_CHANGED', '场次已更新，请重新进入');
  async function* entries(): AsyncGenerator<ZipEntry> {
    const files: Array<{ name: string; source: string; sha256: string; size: number; version: number }> = [];
    for (const asset of assets) {
      const hash = createHash('sha256');
      let size = 0;
      const content = asset.file ? createReadStream(asset.file) : [asset.data ?? await asset.render!()];
      async function* chunks() {
        for await (const chunk of content) { hash.update(chunk); size += chunk.length; yield chunk; }
      }
      yield { name: asset.name, data: Readable.from(chunks()) };
      files.push({ name: asset.name, source: asset.source, sha256: hash.digest('hex'), size, version: report.version });
    }
    yield { name: 'manifest.json', data: json({ notice: DEMO_NOTICE, documentNotice: DOCUMENT_NOTICE, reportCode: report.code, version: report.version, reportContentHash: report.content_hash, exportedAt: new Date().toISOString(), postingStatus: supplements.at(-1)?.state ?? 'pending_return', factScope: { original: ['report-snapshot.json', 'media-index.json', 'reinspection-links.json'], laterRecords: ['report-corrections.json', 'acceptance-history.json', 'hazard-history.json', 'signatures.json', ...supplements.map(item => 'posting/' + item.details.code + '.json')] }, files }) };
  }
  return Readable.from(zip(entries()));
}
