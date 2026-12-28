import { createReadStream } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { AppError, digest } from './security.js';
import { STANDARD } from '../shared/domain.js';
import type { Auth } from './access.js';
import { archiveReport, privatePath } from './archive.js';
import { postingPhotoRowFor, postingRecordPdfFor, reportCorrectionsFor, reportDeliveryFor, reportFor } from './delivery.js';
import { signatureImageFileFor } from './fieldwork.js';
import { documentKinds, documentRowFor, mediaRowFor, overviewFor, sendFile, workOrderDetailFor } from './reads.js';

const tokenFormat = /^[A-Za-z0-9_-]{43}$/;
// 文本只做控制字符清理和长度限制；演示阶段匿名扫码与履约公司看到相同的内容。
const cleanText = (value: unknown, max = 160) => typeof value === 'string' ? value.replace(/[\r\n\u0000-\u001f]/g, ' ').trim().slice(0, max) : '';
const publicResult = (value: unknown): 'pass' | 'fail' | 'incomplete' | null => value === 'pass' || value === 'fail' || value === 'incomplete' ? value : null;
const dateOnly = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
function beijingToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function addDays(date: string, days: number) {
  const value = new Date(date + 'T00:00:00Z');
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
export function cycleFor(lastPass: string | null, cycleDays: number | null, today = beijingToday()) {
  const due = lastPass && cycleDays ? addDays(lastPass, cycleDays) : null;
  const daysRemaining = due ? Math.floor((Date.parse(due + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000) : null;
  const status = daysRemaining === null ? 'no_record' : daysRemaining < 0 ? 'overdue' : daysRemaining <= 7 ? 'due_soon' : 'normal';
  return { due, status } as const;
}

type SiteRow = { id: string; session_id: string; generation: number; company_id: string | null; code: string; name: string; address: string; business_type: string; cleaning_scope: string; manager: string; cycle_days: number | null; last_pass_date: string | null };
type Reader = Auth & { traceSiteId: string; profile: { name: string; address: string; business_type: string }; site: SiteRow | null };
const idParams = z.object({ id: z.uuid() });
const documentParams = idParams.extend({ kind: documentKinds });
const signatureParams = idParams.extend({ session: z.uuid(), generation: z.coerce.number().int().positive(), image: z.uuid() });
const limit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
const fileLimit = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

export async function registerPublicTrace(app: FastifyInstance, db: Database, config: Config) {
  const codeParam = (request: { params: unknown }) => (request.params as { traceCode: string }).traceCode;
  // 匿名访客按“本店门店负责人”的只读范围读取：当前场次、本公司、本门店；没有写接口。
  async function reader(traceCode: string): Promise<Reader> {
    if (!tokenFormat.test(traceCode)) throw new AppError(404, 'NOT_FOUND', '页面不存在');
    const traceSite = (await db.query<{ id: string; name: string; address: string; business_type: string }>(
      "SELECT t.id,t.name,t.address,t.business_type FROM trace_sites t JOIN site_trace_codes c ON c.trace_site_id=t.id AND c.status='active' AND c.token_hash=$1", [digest(traceCode)],
    )).rows[0];
    if (!traceSite) throw new AppError(404, 'NOT_FOUND', '页面不存在');
    const { name, address, business_type } = traceSite;
    const site = (await db.query<SiteRow>(
      "SELECT s.id,s.session_id,s.generation,s.company_id,s.code,s.name,s.address,s.business_type,s.cleaning_scope,s.manager,s.cycle_days,s.last_pass_date::text FROM sites s JOIN demo_sessions ds ON ds.id=s.session_id AND ds.generation=s.generation WHERE s.trace_site_id=$1 AND ds.status='active' AND ds.expires_at>now() ORDER BY s.generation DESC LIMIT 1",
      [traceSite.id],
    )).rows[0] ?? null;
    return {
      session_id: site?.session_id ?? '', generation: site?.generation ?? 0, role: 'participant', company_id: site?.company_id ?? null,
      actor: 'store', store_trace_site_id: traceSite.id, account_id: null, account_role: null, account_status: null,
      traceSiteId: traceSite.id, profile: { name, address, business_type }, site,
    };
  }
  const scoped = async (request: { params: unknown }) => {
    const current = await reader(codeParam(request));
    if (!current.site) throw new AppError(404, 'NOT_FOUND', '页面不存在');
    return current;
  };

  app.get('/api/public/trace-sites/:traceCode', limit, async request => {
    const current = await reader(codeParam(request));
    const traceSiteId = current.traceSiteId;
    const site = current.site;
    const base = '/api/public/trace-sites/' + encodeURIComponent(codeParam(request));
    // 历代次的已出具报告都列出；只有当前场次生成的报告提供原文和影像下载。
    const reports = (await db.query<{ id: string; code: string; generation: number; snapshot: Record<string, unknown>; business_date: string | null; result: string | null; company: string | null }>(
      "SELECT r.id,r.code,r.generation,r.snapshot,r.snapshot->>'businessDate' AS business_date,r.snapshot->>'result' AS result,r.snapshot->>'company' AS company " +
      'FROM report_versions r JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id ' +
      "WHERE s.trace_site_id=$1 AND r.status='issued' AND EXISTS(SELECT 1 FROM demo_sessions d WHERE d.id=r.session_id AND d.status='active' AND d.expires_at>now()) " +
      "ORDER BY r.snapshot->>'businessDate' DESC,r.created_at DESC,r.version DESC", [traceSiteId],
    )).rows;
    const jobs = site ? (await db.query<{ report_id: string; kind: string }>(
      "SELECT report_id,kind FROM document_jobs WHERE session_id=$1 AND generation=$2 AND report_id=ANY($3::uuid[]) AND status='succeeded'",
      [site.session_id, site.generation, reports.filter(row => row.generation === site.generation).map(row => row.id)],
    )).rows : [];
    const company = site?.company_id ? (await db.query<{ name: string; qualification: string }>(
      'SELECT name,qualification FROM companies WHERE id=$1', [site.company_id],
    )).rows[0] : undefined;
    const application = (await db.query<{ contact_name: string; contact_phone: string; facilities: Record<string, unknown>; review_note: string; created_at: string }>(
      "SELECT contact_name,contact_phone,facilities,review_note,created_at::text FROM site_applications WHERE trace_site_id=$1 AND status='approved' ORDER BY created_at DESC LIMIT 1", [traceSiteId],
    )).rows[0];
    const requests = site ? (await db.query(
      'SELECT id,contact_name,contact_phone,preferred_date::text,note,status,review_note,work_order_id,created_at::text,reviewed_at::text FROM store_requests WHERE session_id=$1 AND generation=$2 AND trace_site_id=$3 ORDER BY created_at DESC,id',
      [site.session_id, site.generation, traceSiteId],
    )).rows : [];
    const orders = site && site.company_id ? (await overviewFor(db, current)).orders : [];
    // 报告快照里的影像以编号引用；下载链接需要换成当前门店工单下的影像记录 id。
    const snapshotMedia = reports.filter(row => row.generation === site?.generation).flatMap(row => Array.isArray(row.snapshot.media) ? row.snapshot.media : []);
    const mediaIds = new Map((await db.query<{ id: string; code: string }>(
      'SELECT m.id,m.code FROM media_evidence m JOIN work_orders w ON w.session_id=m.session_id AND w.generation=m.generation AND w.id=m.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id WHERE s.trace_site_id=$1 AND m.code=ANY($2::text[])',
      [traceSiteId, snapshotMedia.flatMap(item => typeof item?.id === 'string' ? [item.id] : [])],
    )).rows.map(row => [row.code, row.id]));
    const validPassDates = reports.map(row => row.result === 'pass' ? dateOnly(row.business_date) : null).filter((date): date is string => Boolean(date));
    const lastPass = validPassDates.sort().at(-1) ?? dateOnly(site?.last_pass_date);
    const latest = reports[0];
    const { due, status: cycleStatus } = cycleFor(lastPass, site?.cycle_days ?? null, beijingToday());
    return {
      site: { traceSiteId, name: cleanText(current.profile.name), address: cleanText(current.profile.address), businessType: cleanText(current.profile.business_type) },
      company: company ? { name: cleanText(company.name), qualification: cleanText(company.qualification) } : null,
      application: application && { contactName: cleanText(application.contact_name), contactPhone: cleanText(application.contact_phone, 30), facilities: application.facilities, reviewNote: cleanText(application.review_note, 500), createdAt: application.created_at },
      siteRecord: site && { code: site.code, cleaningScope: site.cleaning_scope, manager: site.manager, cycleDays: site.cycle_days },
      companyOfLatestReport: cleanText(latest?.company), standard: STANDARD,
      cycleDays: site?.cycle_days ?? null, lastCleaningDate: lastPass, suggestedNextDate: due, cycleStatus,
      latestResult: publicResult(latest?.result),
      orders, requests,
      reports: reports.map(row => {
        const ready = jobs.filter(job => job.report_id === row.id).map(job => job.kind);
        const media = Array.isArray(row.snapshot.media) ? (row.snapshot.media as Array<{ id?: unknown; hash?: unknown }>).flatMap((item, index) => {
          const id = typeof item?.id === 'string' ? mediaIds.get(item.id) : undefined;
          return id && typeof item.hash === 'string' && /^[a-f0-9]{64}$/i.test(item.hash)
            ? [{ label: '清洗影像 ' + (index + 1), url: `${base}/media/${id}` }]
            : [];
        }) : [];
        return {
          code: row.code, reportId: row.id, date: dateOnly(row.business_date), result: publicResult(row.result), company: cleanText(row.company),
          documents: documentKinds.options.filter(kind => ready.includes(kind)).map(kind => ({ kind, url: `${base}/documents/${row.id}/${kind}` })),
          media: row.generation === site?.generation ? media : [],
        };
      }),
    };
  });

  const mirror = '/api/public/trace-sites/:traceCode';
  app.get(mirror + '/overview', limit, async request => overviewFor(db, await scoped(request)));
  app.get(mirror + '/work-orders/:id', limit, async request => workOrderDetailFor(db, await scoped(request), idParams.parse(request.params).id));
  app.get(mirror + '/media/:id', limit, async (request, reply) => {
    const current = await scoped(request);
    const image = await mediaRowFor(db, current, idParams.parse(request.params).id);
    if (!image) throw new AppError(404, 'NOT_FOUND', '页面不存在');
    return sendFile(reply, config, image.derived_key, image.mime);
  });
  app.get(mirror + '/documents/:id/:kind', fileLimit, async (request, reply) => {
    const current = await scoped(request);
    const { id, kind } = documentParams.parse(request.params);
    const document = await documentRowFor(db, current, id, kind);
    return sendFile(reply, config, document.key, 'application/pdf', document.code + '-' + kind + '.pdf');
  });
  app.get(mirror + '/work-orders/:id/signature-image/:session/:generation/:image', limit, async (request, reply) => {
    const current = await scoped(request);
    return reply.type('image/png').send(createReadStream(await signatureImageFileFor(db, config, current, signatureParams.parse(request.params))));
  });
  app.get(mirror + '/reports/:id/delivery', limit, async request => reportDeliveryFor(db, await scoped(request), idParams.parse(request.params).id));
  app.get(mirror + '/reports/:id/corrections', limit, async request => reportCorrectionsFor(db, await scoped(request), idParams.parse(request.params).id));
  app.get(mirror + '/posting-photos/:id', limit, async (request, reply) => {
    const current = await scoped(request);
    const photo = await postingPhotoRowFor(db, current, idParams.parse(request.params).id);
    if (!photo) throw new AppError(404, 'NOT_FOUND', '页面不存在');
    return reply.type('image/jpeg').send(createReadStream(await privatePath(config, photo.storage_key)));
  });
  app.get(mirror + '/posting-records/:id/pdf', fileLimit, async (request, reply) => {
    const current = await scoped(request);
    const record = await postingRecordPdfFor(db, config, current, idParams.parse(request.params).id);
    return reply.header('Content-Disposition', 'attachment; filename="' + record.code + '.pdf"').type('application/pdf').send(record.pdf);
  });
  app.get(mirror + '/reports/:id/archive', fileLimit, async (request, reply) => {
    const current = await scoped(request);
    const report = await reportFor(db, current, idParams.parse(request.params).id);
    return reply.header('Content-Disposition', 'attachment; filename="' + report.code + '-archive.zip"').type('application/zip').send(await archiveReport(db, config, current, report.id));
  });
}
