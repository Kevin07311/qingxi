import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { renderDocument, type DocumentKind } from '../src/server/pdf.js';
import { renderRecord } from '../src/server/delivery-pdf.js';
import sharp from 'sharp';
import { canonical, digest } from '../src/server/security.js';
import { loadConfig } from '../src/server/config.js';
import { migrate } from '../src/server/migrate.js';
import { seedInitial } from '../src/server/seed.js';
import { DEMO_RULES, RULE_VERSION, STANDARD, type ReportSnapshot } from '../src/shared/domain.js';
import { embedded } from './embedded.js';

const output = resolve(process.argv[2] ?? '../output/20261212-phase1');
const db = embedded();
const documentKinds: ReadonlyArray<[DocumentKind, string]> = [
  ['report', '验收报告-A4'],
  ['certificate_a4', '记录证明-A4'],
  ['certificate_label', '记录证明-100x150mm'],
];

function sampleSnapshot(scenario: string, row: { site: string; address: string; company: string; businessDate: string; media: ReportSnapshot['media']; report?: ReportSnapshot }): ReportSnapshot {
  if (row.report) return { ...row.report, generatedAt: '2026-12-12T04:00:00.000Z' };
  const display = 'DEMO-G1-' + scenario;
  const isThicknessTrigger = scenario === 'B';
  return {
    number: display + '-REPORT',
    version: 1,
    standard: STANDARD,
    ruleVersion: RULE_VERSION,
    site: row.site,
    address: row.address,
    company: row.company,
    businessDate: row.businessDate,
    generatedAt: '2026-12-12T04:00:00.000Z',
    result: isThicknessTrigger ? 'incomplete' : 'pass',
    signatureState: isThicknessTrigger ? 'pending' : 'both_signed',
    reason: isThicknessTrigger
      ? '烟罩测厚演示读数 6.50 mm，达到 5 mm 触发阈值，已关联高优先级清洗工单，待清洗后验收。'
      : 'A 场景完成清洗后的合格版式样张，记录为虚构演示状态。',
    deadline: '',
    signers: isThicknessTrigger ? [] : ['演示负责人', '演示委托人'],
    media: row.media,
  };
}

try {
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'embedded', DATA_DIR: '.data/samples', DEMO_PASSWORD_HASH: 'scrypt$unused', ORGANIZER_PASSWORD_HASH: 'scrypt$unused', DOCUMENT_TOKEN_KEY: '09'.repeat(32) });
  await migrate(db);
  await seedInitial(db, config);
  const rows = (await db.query<{
    scenario: string;
    site: string;
    address: string;
    company: string;
    business_date: string;
    report: ReportSnapshot | null;
    certificate: string | null;
    media: ReportSnapshot['media'];
  }>(`SELECT s.scenario,
             s.name AS site,
             s.address,
             co.name AS company,
             ds.business_date::text AS business_date,
             r.snapshot AS report,
             c.code AS certificate,
             COALESCE((SELECT json_agg(json_build_object(
               'id', me.code,
               'component', co2.name,
               'position', me.position,
               'phase', me.phase,
               'source', me.source,
               'hash', me.sha256
             ) ORDER BY me.code)
             FROM media_evidence me
             JOIN components co2 ON co2.id = me.component_id
             WHERE me.work_order_id = w.id), '[]'::json) AS media
      FROM sites s
      JOIN clients cl ON cl.id = s.client_id
      JOIN companies co ON co.session_id = s.session_id AND co.generation = s.generation
      JOIN work_orders w ON w.site_id = s.id AND w.parent_id IS NULL
      JOIN demo_sessions ds ON ds.id = s.session_id
      LEFT JOIN report_versions r ON r.work_order_id = w.id
      LEFT JOIN certificates c ON c.report_id = r.id
      WHERE s.generation = ds.generation
      ORDER BY s.scenario`)).rows;
  await mkdir(output, { recursive: true });
  for (const row of rows) {
    const snapshot = sampleSnapshot(row.scenario, {
      site: row.site,
      address: row.address,
      company: row.company,
      businessDate: row.business_date,
      media: row.media ?? [],
      report: row.report ?? undefined,
    });
    const certificate = row.certificate ?? 'DEMO-G1-' + row.scenario + '-CERT';
    for (const [kind, filename] of documentKinds) {
      const documentSnapshot = { ...snapshot };
      if (row.scenario === 'C' && kind === 'report') {
        documentSnapshot.reason += ' 复洗安排示例：清洗方与现场管理人核验可进入范围和停机条件后，按复洗工单补做原不合格部位，并保留前后机位和抽检读数。复检结论以新版本报告记录，原验收结果继续保留。本长字段用于验证中文自动换行和打印内容完整性。';
      }
      const sampleUrl = 'https://qingxi.zhiqubao.cn/verify#DEMO-SAMPLE-' + row.scenario;
      const pdf = await renderDocument(kind, documentSnapshot, certificate, sampleUrl, digest(canonical(documentSnapshot)));
      await writeFile(join(output, 'DEMO-' + row.scenario + '-' + filename + '.pdf'), pdf);
    }
  }
  const photo = await sharp({ create: { width: 900, height: 700, channels: 3, background: '#dce6e8' } }).composite([{ input: Buffer.from('<svg width="900" height="700"><text x="90" y="330" font-family="sans-serif" font-size="40">DEMO / POSTING SAMPLE</text></svg>') }]).jpeg().toBuffer();
  const postingSample = await renderRecord('张贴归档补充记录', 'DEMO-POSTING-SAMPLE-S1', [
    '关联报告 DEMO-G1-C-REPORT / V1', '记录证明 DEMO-G1-C-CERT', '状态 已张贴回传',
    '位置 演示厨房入口', '记录人 演示归档员', '实际时间 2026-12-13 12:00:00（北京时间）',
    '现场说明 ' + '演示现场核对张贴位置、保留回传照片和来源标记。'.repeat(60),
  ], Array.from({ length: 3 }, (_, index) => ({ data: photo, label: '演示预置版式校样图片 ' + (index + 1) })));
  await writeFile(join(output, 'DEMO-张贴归档补充记录-A4.pdf'), postingSample);
  await writeFile(join(output, 'DEMO-隐患书面移交单-A4.pdf'), await renderRecord('隐患书面移交单', 'DEMO-HAZARD-SAMPLE', [
    '关联报告 DEMO-G1-C-REPORT / V1', '隐患 防火阀演示故障', '等级 高', '责任方 演示使用单位',
    '移交说明 已向演示现场负责人书面移交，记录后续处理责任和回访安排。',
  ]));

} finally {
  await db.end();
}
