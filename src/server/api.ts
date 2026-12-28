import { resolve } from 'node:path';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import staticFiles from '@fastify/static';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { components, dateSchema, DEMO_NOTICE, DEMO_RULES, labels, loginSchema, resetSchema, RULE_VERSION, STANDARD } from '../shared/domain.js';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { registerClient } from './client.js';
import { registerV2 } from './v2.js';
import { resetSession } from './seed.js';
import { registerDelivery, postingRecords } from './delivery.js';
import { canonical } from './security.js';
import { REPORT_NOTICE, type ReportSnapshot } from '../shared/domain.js';
import { registerFieldwork } from './fieldwork.js';
import { AppError, digest, token, verifyPassword } from './security.js';
import { orderScope, type Auth, type Role } from './access.js';
import { registerAccounts, accountLoginSchema } from './accounts.js';
import { registerSiteApplications } from './site-applications.js';
import { registerTracePortal } from './trace-portal.js';
import { documentKinds, documentRowFor, mediaRowFor, overviewFor, sendFile, workOrderDetailFor } from './reads.js';

const cookieName = 'qingxi_demo';
const kinds = documentKinds;
const idParams = z.object({ id: z.uuid() });
const tokenFormat = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const scope = (auth: Auth) => [auth.session_id, auth.generation];
// 门店负责人身份只允许办理本店事项：公开溯源、本店预约、本店工单的查看与验收签字。
const storeAllowed = /^\/api\/(public\/|store\/|session|login|logout|health|entry|overview|verify|media\/|documents\/|work-orders\/[0-9a-f-]{36}(\/actions\/sign|\/signature-image(\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36})?)?(\?.*)?$)/;

export async function makeApi(db: Database, config: Config, serveWeb = false) {
  const app = Fastify({ trustProxy: config.TRUST_PROXY ?? false, bodyLimit: 16384, requestTimeout: 30000, logger: false });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Referrer-Policy', 'no-referrer').header('X-Content-Type-Options', 'nosniff').header('X-Frame-Options', 'DENY');
    if (!request.url.startsWith('/api/')) return;
    reply.header('Cache-Control', 'no-store');
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
    if (request.headers.origin !== config.APP_BASE_URL || request.headers['x-qingxi-request'] !== '1') {
      throw new AppError(403, 'ORIGIN', '请从演示入口重新操作');
    }
  });
  app.addHook('preHandler', async request => {
    if (!request.url.startsWith('/api/')) return;
    const value = tokenFormat.safeParse(request.cookies[cookieName]);
    if (!value.success) return;
    const actor = (await db.query<{ actor: string; account_role: string | null; status: string | null }>(
      "SELECT a.actor,ac.account_role,ac.status FROM auth_sessions a LEFT JOIN accounts ac ON ac.id=a.account_id WHERE a.token_hash=$1 AND a.expires_at>now()", [digest(value.data)],
    )).rows[0];
    if (actor?.account_role === 'staff' && request.url.startsWith('/api/session/actor') && (request.body as { actor?: string } | undefined)?.actor === 'store') {
      throw new AppError(403, 'STAFF_ROLE', '施工账号不能切换为门店身份');
    }
    if ((actor?.account_role === 'store' || (actor?.actor === 'store' && !actor.account_role)) && !/^\/api\/(public\/|store\/|account\/applications|session|logout|health|entry|login|account\/login|overview|verify|media\/|documents\/|work-orders\/[0-9a-f-]{36}(\/actions\/sign|\/signature-image(\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36})?)?(\?.*)?$)/.test(request.url)) {
      throw new AppError(403, 'STORE_ROLE', '门店负责人身份只能办理本店预约和验收');
    }
    if (actor?.status === 'pending' && actor.account_role === 'store' && !/^\/api\/(?:public\/.*|account\/applications(?:\/[0-9a-f-]{36}\/resubmit)?|session|logout|health|entry)(\?.*)?$/.test(request.url)) {
      throw new AppError(403, 'ACCOUNT_PENDING', '门店账号待审核通过后即可使用');
    }
    if (actor?.status === 'disabled') throw new AppError(403, 'ACCOUNT_DISABLED', '账号已停用');
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) return reply.code(error.statusCode).send({ code: error.code, message: error.message });
    if (error instanceof ZodError) return reply.code(400).send({ code: 'INVALID_INPUT', message: '提交内容格式有误' });
    const status = typeof (error as {statusCode?: unknown})?.statusCode === 'number' ? (error as {statusCode: number}).statusCode : 500;
    if (status === 429) return reply.code(429).send({ code: 'RATE_LIMIT', message: '尝试次数较多，请稍后重试' });
    if (status < 500) return reply.code(status).send({ code: 'REQUEST_REJECTED', message: '请求无法处理' });
    console.error('演示接口内部错误', error instanceof Error ? error.name : 'UnknownError');
    return reply.code(500).send({ code: 'INTERNAL', message: '暂时无法完成操作，请稍后重试' });
  });

  const cookieOptions = { httpOnly: true, secure: config.NODE_ENV === 'production', sameSite: 'lax' as const, path: '/' };
  async function issue(reply: FastifyReply, id: string, generation: number, role: Role) {
    let companyId: string | null = null;
    if (role === 'participant') {
      companyId = (await db.query<{ id: string }>(
        'SELECT id FROM companies WHERE session_id=$1 AND generation=$2 ORDER BY name,id LIMIT 1',
        [id, generation],
      )).rows[0]?.id ?? null;
      if (!companyId) throw new AppError(409, 'COMPANY_UNAVAILABLE', '当前场次尚未配置履约公司');
    }
    const value = token();
    const created = await db.query(
      "INSERT INTO auth_sessions(token_hash,session_id,generation,role,company_id,expires_at) SELECT $1,id,generation,$4,$5,least(expires_at,now()+interval '12 hours') " +
      "FROM demo_sessions WHERE id=$2 AND generation=$3 AND expires_at>now() AND (status='active' OR ($4='organizer' AND status='resetting')) RETURNING role",
      [digest(value), id, generation, role, companyId],
    );
    if (!created.rowCount) throw new AppError(409, 'SCENE_CHANGED', '场次已变化，请重新进入');
    reply.setCookie(cookieName, value, { ...cookieOptions, maxAge: 43200 });
    return companyId;
  }

  async function auth(request: FastifyRequest, organizer = false, allowResetting = false): Promise<Auth> {
    const value = tokenFormat.safeParse(request.cookies[cookieName]);
    if (!value.success) throw new AppError(401, 'LOGIN', '请使用账号或场次口令进入');
    const result = (await db.query<Auth>(
      "SELECT a.session_id,a.generation,a.role,COALESCE(c.id,a.company_id) AS company_id,CASE WHEN ac.account_role='store' THEN 'store' ELSE a.actor END AS actor,COALESCE(ac.trace_site_id,a.store_trace_site_id) AS store_trace_site_id,a.account_id,ac.account_role,ac.status AS account_status " +
      "FROM auth_sessions a JOIN demo_sessions s ON s.id=a.session_id AND s.generation=a.generation LEFT JOIN accounts ac ON ac.id=a.account_id AND ac.session_id=a.session_id LEFT JOIN companies c ON c.session_id=a.session_id AND c.generation=s.generation AND c.credit_code=ac.company_key " +
      "WHERE a.token_hash=$1 AND a.expires_at>now() AND s.expires_at>now() AND (s.status='active' OR ($2 AND a.role='organizer' AND s.status='resetting'))",
      [digest(value.data), allowResetting],
    )).rows[0];
    if (!result) throw new AppError(401, 'SESSION_CHANGED', '场次已更新或登录已失效，请重新进入');
    if (result.account_id && (!result.company_id || result.account_status === 'disabled')) throw new AppError(401, 'SESSION_CHANGED', '账号已停用或履约公司身份已变化');
    if (result.role === 'participant' && !result.company_id) throw new AppError(401, 'SESSION_CHANGED', '公司身份已变化，请重新进入');
    if (organizer && result.role !== 'organizer') throw new AppError(403, 'ROLE', '请使用组织者口令进入');
    return result;
  }

  // 当前登录会话的令牌摘要，供需要更新自身登录记录的接口使用。
  async function currentToken(request: FastifyRequest) {
    const value = tokenFormat.safeParse(request.cookies[cookieName]);
    if (!value.success) throw new AppError(401, 'LOGIN', '请使用场次口令进入');
    return digest(value.data);
  }

  async function scene(current: Auth) {
    const result = (await db.query(
      'SELECT id,title,status,generation,business_date::text,seed_version,expires_at,reset_error FROM demo_sessions WHERE id=$1 AND generation=$2', scope(current),
    )).rows[0];
    if (!result) throw new AppError(401, 'SESSION_CHANGED', '场次已更新，请重新进入');
    const legacyAdmin = !current.account_id && current.role === 'participant' && current.actor === 'staff';
    return { ...result, role: current.role, actor: current.actor, storeTraceSiteId: current.store_trace_site_id, accountId: current.account_id, accountRole: current.account_role ?? (legacyAdmin ? 'company_admin' : null), accountStatus: current.account_status ?? (legacyAdmin ? 'active' : null) };
  }

  await registerFieldwork(app, db, config, request => auth(request));
  await registerDelivery(app, db, config, auth);
  await registerClient(app, db, auth);
  await registerV2(app, db, auth);
  await registerSiteApplications(app, db, config, request => auth(request));
  await registerAccounts(app, db, request => auth(request));
  await registerTracePortal(app, db, config, request => auth(request), currentToken);

  app.get('/api/health', async () => {
    await db.query('SELECT 1 FROM demo_sessions LIMIT 1');
    return { status: 'ok' };
  });
  app.get('/api/entry', async () => ({ notice: DEMO_NOTICE, standard: STANDARD, ruleVersion: RULE_VERSION }));
  app.post('/api/account/login', { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (request, reply) => {
    const input = accountLoginSchema.parse(request.body);
    const account = (await db.query<{ id: string; session_id: string; password_hash: string; account_role: string; status: string; company_key: string | null; trace_site_id: string | null }>(
      'SELECT id,session_id,password_hash,account_role,status,company_key,trace_site_id FROM accounts WHERE username=$1', [input.username],
    )).rows[0];
    if (!account || !(await verifyPassword(input.password, account.password_hash))) throw new AppError(401, 'PASSWORD', '用户名或密码不正确');
    if (account.status === 'disabled') throw new AppError(403, 'ACCOUNT_DISABLED', '账号已停用');
    const active = (await db.query<{ generation: number }>("SELECT generation FROM demo_sessions WHERE id=$1 AND status='active' AND expires_at>now()", [account.session_id])).rows[0];
    if (!active) throw new AppError(409, 'SCENE_UNAVAILABLE', '场次暂未开放');
    const company = (await db.query<{ id: string }>('SELECT id FROM companies WHERE session_id=$1 AND generation=$2 AND credit_code=$3 ORDER BY id LIMIT 1', [account.session_id, active.generation, account.company_key])).rows[0];
    if (!company) throw new AppError(409, 'COMPANY_UNAVAILABLE', '当前场次尚未配置该履约公司');
    const previous = tokenFormat.safeParse(request.cookies[cookieName]);
    if (previous.success) await db.query('DELETE FROM auth_sessions WHERE token_hash=$1', [digest(previous.data)]);
    const value = token();
    await db.query("INSERT INTO auth_sessions(token_hash,session_id,generation,role,company_id,actor,store_trace_site_id,account_id,expires_at) VALUES($1,$2,$3,'participant',$4,$5,$6,$7,now()+interval '12 hours')", [digest(value), account.session_id, active.generation, company.id, account.account_role === 'store' ? 'store' : 'staff', account.trace_site_id, account.id]);
    reply.setCookie(cookieName, value, { ...cookieOptions, maxAge: 43200 });
    return scene({ session_id: account.session_id, generation: active.generation, role: 'participant', company_id: company.id, actor: account.account_role === 'store' ? 'store' : 'staff', store_trace_site_id: account.trace_site_id, account_id: account.id, account_role: account.account_role as Auth['account_role'], account_status: account.status as Auth['account_status'] });
  });
  app.post('/api/login', { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (request, reply) => {
    const input = loginSchema.parse(request.body);
    const hash = input.role === 'organizer' ? config.ORGANIZER_PASSWORD_HASH : config.DEMO_PASSWORD_HASH;
    if (!(await verifyPassword(input.password, hash))) throw new AppError(401, 'PASSWORD', '口令不正确');
    const active = (await db.query(
      "SELECT id,generation FROM demo_sessions WHERE expires_at>now() AND (status='active' OR ($1='organizer' AND status='resetting'))", [input.role],
    )).rows[0];
    if (!active) throw new AppError(409, 'SCENE_UNAVAILABLE', '场次暂未开放');
    const previous = tokenFormat.safeParse(request.cookies[cookieName]);
    if (previous.success) await db.query('DELETE FROM auth_sessions WHERE token_hash=$1', [digest(previous.data)]);
    const companyId = await issue(reply, active.id, active.generation, input.role);
    return scene({ session_id: active.id, generation: active.generation, role: input.role, company_id: companyId, actor: 'staff', store_trace_site_id: null, account_id: null, account_role: input.role === 'participant' ? 'company_admin' : null, account_status: input.role === 'participant' ? 'active' : null });
  });
  app.post('/api/logout', async (request, reply) => {
    const value = tokenFormat.safeParse(request.cookies[cookieName]);
    if (value.success) await db.query('DELETE FROM auth_sessions WHERE token_hash=$1', [digest(value.data)]);
    reply.clearCookie(cookieName, cookieOptions);
    return { ok: true };
  });
  app.get('/api/session', async request => scene(await auth(request, false, true)));
  app.get('/api/dictionary', async request => {
    await auth(request);
    return { standard: STANDARD, ruleVersion: RULE_VERSION, rules: DEMO_RULES, labels, components };
  });
  app.get('/api/overview', async request => overviewFor(db, await auth(request)));
  app.get('/api/work-orders/:id', async request => {
    const current = await auth(request);
    const { id } = idParams.parse(request.params);
    return workOrderDetailFor(db, current, id);
  });
  app.get('/api/media/:id', async (request, reply) => {
    const current = await auth(request);
    const { id } = idParams.parse(request.params);
    const image = await mediaRowFor(db, current, id);
    if (!image) throw new AppError(404, 'MEDIA', '当前场次没有这张图片');
    return sendFile(reply, config, image.derived_key, image.mime);
  });
  app.get('/api/documents/:id/:kind', async (request, reply) => {
    const current = await auth(request);
    const { id, kind } = idParams.extend({ kind: kinds }).parse(request.params);
    const document = await documentRowFor(db, current, id, kind);
    return sendFile(reply, config, document.key, 'application/pdf', document.code + '-' + kind + '.pdf');
  });
  app.post('/api/verify', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async request => {
    const current = await auth(request);
    const { value } = z.object({ value: tokenFormat }).parse(request.body);
    const visibility = orderScope(current, 'w', 's', 4);
    const verified = (await db.query<{ id: string; code: string; version: number; status: string; snapshot: ReportSnapshot; content_hash: string }>(
      "SELECT r.id,r.code,r.version,r.status,r.snapshot,r.content_hash FROM verification_tokens t JOIN report_versions r ON r.id=t.report_id " +
      "JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id " +
      "WHERE t.session_id=$1 AND t.generation=$2 AND t.token_hash=$3 " +
      "AND t.expires_at>now() AND t.revoked_at IS NULL AND r.status='issued'"+visibility.sql, [...scope(current), digest(value), ...visibility.values],
    )).rows[0];
    if (!verified) throw new AppError(404, 'VERIFICATION', '查验码已失效或文件尚未出具');
    const snapshot = verified.snapshot;
    if (digest(canonical(snapshot)) !== verified.content_hash) throw new AppError(409, 'INTEGRITY', '报告摘要校验失败');
    const latest = (await postingRecords(db, current, verified.id)).at(-1);
    if (latest && digest(canonical(latest.details)) !== latest.content_hash) throw new AppError(409, 'INTEGRITY', '张贴补充摘要校验失败');
    const allChecks = snapshot.fieldwork?.acceptanceChecks ?? [];
    const quantitativeRows = allChecks.filter(row => row.kind === 'quantitative');
    const quantitative = quantitativeRows.length ? quantitativeRows : allChecks;
    return {
      code: verified.code, version: verified.version, report_status: verified.status,
      result: snapshot.result, signature_state: snapshot.signatureState, business_date: snapshot.businessDate, generated_at: snapshot.generatedAt,
      content_digest: verified.content_hash.slice(0, 12), content_hash: verified.content_hash,
      signatures: snapshot.signatures ?? [], reason: snapshot.reason, deadline: snapshot.deadline,
      evidence: {
        before_count: snapshot.media.filter(row => row.phase === 'before').length,
        after_count: snapshot.media.filter(row => row.phase === 'after').length,
        native_capture_count: snapshot.media.filter(row => row.source === 'native_capture').length,
        demo_count: snapshot.media.filter(row => ['demo_fixture', 'seeded', '示意图片／演示预置'].includes(row.source)).length,
        supplementary_count: snapshot.media.filter(row => row.source === 'supplementary' || row.phase === 'reinspection').length,
        detection_count: snapshot.fieldwork?.acceptanceChecks.length ?? 0,
        quantitative_status: !quantitative.length ? 'unrecorded' : quantitative.some(row => row.state !== 'tested') ? 'incomplete' : quantitative.some(row => row.result === 'fail') ? 'fail' : 'pass',
      },
      posting: { state: latest?.state ?? 'pending_return', recorded_at: latest?.created_at ?? null, content_hash: latest?.content_hash ?? null },
      notice: DEMO_NOTICE, report_notice: REPORT_NOTICE,
    };
  });
  app.post('/api/organizer/reset', async (request, reply) => {
    const current = await auth(request, true, true);
    const input = resetSchema.parse(request.body);
    if (input.generation !== current.generation) throw new AppError(409, 'GENERATION_CHANGED', '当前场次已更新');
    const generation = await resetSession(db, config, input.generation);
    await issue(reply, current.session_id, generation, 'organizer');
    return scene({ ...current, generation });
  });
  app.post('/api/organizer/date', async request => {
    const current = await auth(request, true);
    const input = dateSchema.parse(request.body);
    if (input.generation !== current.generation) throw new AppError(409, 'GENERATION_CHANGED', '当前场次已更新');
    const changed = await db.query("UPDATE demo_sessions SET business_date=$3 WHERE id=$1 AND generation=$2 AND status='active' RETURNING id", [...scope(current), input.date]);
    if (!changed.rowCount) throw new AppError(409, 'SCENE_CHANGED', '当前场次已更新');
    return scene(current);
  });
  if (serveWeb) {
    await app.register(staticFiles, { root: resolve('dist/web'), index: false, wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/') || !['GET', 'HEAD'].includes(request.method)) return reply.code(404).send({ code: 'NOT_FOUND', message: '页面不存在' });
      return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
    });
  }
  return app;
}


