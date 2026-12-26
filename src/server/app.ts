import { registerP1, extendedStats } from './p1.ts';
import { vapidSender, pushTo } from './push.ts';
import crypto from 'node:crypto';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import { hasPermission } from '../shared/registry.ts';
import type {
  AlertLevel,
  CaseState,
  DrillRecord,
  FeatureStatus,
  RoleCode,
  RuntimeEnvironment,
  SignalMode,
  SignalType,
  UserAccount,
  VerifyResult,
} from '../shared/types.ts';
import { APPENDIX_A_REASON_CODES } from '../shared/registry.ts';
import { computeQualityReport } from '../shared/metrics.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { burnWatermark } from './edge/watermark.ts';
import type { EdgeManager } from './edge/manager.ts';
import { ALL_SIGNAL_TYPES, ALL_SIGNAL_MODES } from '../shared/types.ts';
import {
  AppStore,
  RiskInputError,
  APPROVER_ROLES,
  formatVnIso,
  hashPassword,
  validatePasswordStrength,
  verifyPassword,
} from './store.ts';

declare global {
  namespace Express {
    interface Request {
      currentUser?: UserAccount | null;
      traceId?: string;
    }
  }
}

const SESSION_COOKIE_NAME = 'sw_session';

function sendError(res: Response, status: number, code: string, message: string, traceId: string = crypto.randomUUID(), details?: Record<string, unknown>) {
  return res.status(status).json({
    code,
    message,
    details,
    trace_id: traceId,
    server_time: formatVnIso(),
  });
}

function sendOk(res: Response, payload: Record<string, unknown>, status = 200) {
  return res.status(status).json({
    ...payload,
    server_time: formatVnIso(),
  });
}

const VALID_ROLES: RoleCode[] = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'];
const FEATURE_STATUSES: FeatureStatus[] = ['DEVELOPING', 'READY_FOR_TEST', 'ACCEPTED', 'LIVE', 'LOCKED'];
const SAFETY_FEATURE_GROUPS = ['3. Sự kiện, cảnh báo, thông báo', '4. Xác minh và bằng chứng', '11. Tín hiệu AI', '12. Quy tắc Risk Engine'];

export interface ApiAppOptions {
  /** Bật bộ định thời (leo thang, tạm hoãn, bảo trì, xóa theo chính sách). Mặc định bật, trừ khi chạy test. */
  scheduler?: boolean;
  /** Tầng Edge (Ingest camera IP thật). Không có thì dịch vụ chỉ chạy ở chế độ mô phỏng. */
  edge?: EdgeManager;
}

export function createApiApp(store = new AppStore(), options: ApiAppOptions = {}) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  // Tiêu đề bảo mật (Hồ sơ 01 mục 7: CSP chặt, không tải tài nguyên ngoài); API không được lưu đệm
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self'; base-uri 'self'; form-action 'self'"
      );
    }
    next();
  });

  // Bộ định thời phía máy chủ (ALT-06, ALT-09, CAM-09, STORE-04): không có thì cảnh báo không bao giờ tự leo thang
  const schedulerEnabled = options.scheduler ?? !(process.env.VITEST || process.env.NODE_ENV === 'test');
  if (schedulerEnabled) {
    const timer = setInterval(() => {
      try { store.tick(); } catch (e) { console.error('scheduler tick failed', e); }
    }, 1000);
    timer.unref?.();
  }

  // Trace ID & UTF-8 JSON helper
  app.use((req: Request, _res: Response, next: NextFunction) => {
    req.traceId = String(crypto.randomUUID());
    const token = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    req.currentUser = store.getSessionUser(token);
    next();
  });

  // CSRF Origin / Custom Header check for state-changing requests under /api/v1
  app.use('/api/v1', (req: Request, res: Response, next: NextFunction) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const origin = req.headers.origin;
      const host = (req.headers['x-forwarded-host'] as string) || req.headers.host;
      const hasCustomHeader = req.headers['x-requested-with'] === 'SchoolWatch-UI';
      if (origin && host) {
        try {
          const parsed = new URL(origin);
          if (parsed.host !== host && !hasCustomHeader) {
            return sendError(res, 403, 'CSRF_REJECTED', 'Yêu cầu bị từ chối do kiểm tra nguồn gốc CSRF.', req.traceId);
          }
        } catch {
          if (!hasCustomHeader) {
            return sendError(res, 403, 'CSRF_REJECTED', 'Origin không hợp lệ.', req.traceId);
          }
        }
      } else if (!hasCustomHeader && !req.path.startsWith('/auth/')) {
        // Allow API clients that send X-Requested-With or same-origin requests
      }
    }
    next();
  });

  const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!req.currentUser) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Phiên đăng nhập đã hết hạn hoặc không hợp lệ.', req.traceId);
    }
    next();
  };

  const requirePermission = (perm: string) => (req: Request, res: Response, next: NextFunction) => {
    if (!req.currentUser) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Vui lòng đăng nhập.', req.traceId);
    }
    if (!hasPermission(req.currentUser.role, perm)) {
      return sendError(res, 403, 'FORBIDDEN', `Vai trò ${req.currentUser.role} không có quyền thực hiện thao tác này.`, req.traceId, { required_permission: perm });
    }
    next();
  };

  const requireFeature = (code: string) => (req: Request, res: Response, next: NextFunction) => {
    const check = store.isFeatureEnabled(code);
    if (!check.enabled) {
      return sendError(
        res,
        404,
        'FEATURE_NOT_AVAILABLE',
        `Chức năng ${code} hiện đang ở trạng thái ${check.status} theo Sổ đăng ký.`,
        req.traceId,
        { feature_code: code, status: check.status }
      );
    }
    next();
  };

  const requireIdempotency = (req: Request, res: Response, next: NextFunction) => {
    const key = req.headers['idempotency-key'] as string | undefined;
    if (!key || key.trim().length < 4) {
      return sendError(res, 400, 'IDEMPOTENCY_KEY_REQUIRED', 'Bắt buộc có header Idempotency-Key hợp lệ cho hành động này.', req.traceId);
    }
    const cacheKey = `${req.currentUser?.id ?? 'anon'}:${req.method}:${req.path}:${key}`;
    const cached = store.idempotencyCache.get(cacheKey);
    if (cached) {
      return res.status(cached.status).json(cached.body);
    }
    const origJson = res.json.bind(res);
    res.json = (body: unknown) => {
      if (res.statusCode < 500) {
        store.idempotencyCache.set(cacheKey, { status: res.statusCode, body });
        if (store.idempotencyCache.size > 5000) {
          const oldest = store.idempotencyCache.keys().next().value;
          if (oldest !== undefined) store.idempotencyCache.delete(oldest);
        }
      }
      return origJson(body);
    };
    next();
  };

  /** Phân trang theo Hồ sơ 00, mục 9.1 (limit + cursor). Không truyền limit thì trả toàn bộ như trước. */
  function paginate<T>(items: T[], req: Request): { items: T[]; next_cursor?: string | null } {
    if (req.query.limit === undefined) return { items };
    const limit = Math.min(Math.max(parseInt(String(req.query.limit), 10) || 50, 1), 500);
    let offset = 0;
    if (req.query.cursor) {
      const n = Number(Buffer.from(String(req.query.cursor), 'base64url').toString());
      offset = Number.isFinite(n) && n >= 0 ? n : 0;
    }
    const next = offset + limit < items.length ? Buffer.from(String(offset + limit)).toString('base64url') : null;
    return { items: items.slice(offset, offset + limit), next_cursor: next };
  }

  const VERIFY_RESULTS: VerifyResult[] = ['CONFIRMED', 'FALSE_POSITIVE', 'INCONCLUSIVE', 'NEED_ONSITE_CHECK', 'DUPLICATE'];
  const reasonGroupsFor: Record<string, string[]> = {
    FALSE_POSITIVE: ['FALSE_POSITIVE'],
    INCONCLUSIVE: ['INCONCLUSIVE'],
    NEED_ONSITE_CHECK: ['INCONCLUSIVE', 'NEED_ONSITE_CHECK'],
    CONFIRMED: ['CONFIRMED'],
    DUPLICATE: ['DUPLICATE'],
  };
  const reasonCodesFor = (result: string): string[] =>
    (reasonGroupsFor[result] || []).flatMap((g) => (APPENDIX_A_REASON_CODES[g] || []).map((o) => o.code));

  const pushAlertLog = (alert: { actions: Array<{ id: string; action: string; actor_id: string; actor_name: string; note: string; created_at: string }> }, action: string, actor: UserAccount, note: string) => {
    alert.actions.push({ id: crypto.randomUUID(), action, actor_id: actor.id, actor_name: actor.full_name, note, created_at: formatVnIso() });
  };

  /** Tạo vụ việc từ cảnh báo đã xác minh (idempotent: mỗi cảnh báo tối đa một vụ việc). */
  function ensureCaseForAlert(alert: (typeof store.alerts)[number], actor: UserAccount, title?: string) {
    if (alert.case_id) {
      const existing = store.cases.find((c) => c.id === alert.case_id);
      if (existing) return { item: existing, created: false };
    }
    const zone = store.zones.find((z) => z.id === alert.zone_id);
    const nowIso = formatVnIso();
    const newCase = {
      id: `case-${crypto.randomUUID().slice(0, 6)}`,
      title: title?.trim() || `Vụ việc từ cảnh báo ${alert.id}${zone ? ` tại ${zone.name}` : ''}`,
      state: 'OPEN' as const,
      zone_id: alert.zone_id,
      assignee_id: actor.id,
      assignee_name: actor.full_name,
      linked_alert_ids: [alert.id],
      linked_event_ids: [alert.event_id],
      final_outcome: null,
      is_manual_report: false,
      entries: [{ id: crypto.randomUUID(), author_id: actor.id, author_name: actor.full_name, content: 'Khởi tạo hồ sơ vụ việc từ cảnh báo đã xác minh.', created_at: nowIso }],
      version: 1,
      created_at: nowIso,
      updated_at: nowIso,
    };
    store.cases.unshift(newCase);
    alert.case_id = newCase.id;
    alert.state = 'CASE_LINKED';
    alert.version += 1;
    alert.updated_at = nowIso;
    store.appendAudit(actor.id, actor.role, 'CASE_CREATED', newCase.id);
    return { item: newCase, created: true };
  }

  // Mặc định Secure + SameSite=None (nhúng iframe/AI Studio). Demo qua HTTP trong mạng LAN: COOKIE_SECURE=false COOKIE_SAMESITE=lax.
  // Môi trường vận hành thật nên dùng HTTPS + SameSite=lax.
  const cookieSecure = process.env.COOKIE_SECURE !== 'false';
  const cookieSameSite = (process.env.COOKIE_SAMESITE as 'none' | 'lax' | 'strict' | undefined) || (cookieSecure ? 'none' : 'lax');
  const cookieOpts = { httpOnly: true, secure: cookieSecure, sameSite: cookieSameSite, path: '/', ...(cookieSecure && cookieSameSite === 'none' ? { partitioned: true } : {}) };
  function setSessionCookie(res: Response, token: string) {
    res.cookie(SESSION_COOKIE_NAME, token, { ...cookieOpts, maxAge: 12 * 60 * 60 * 1000 });
  }

  // Health & Readiness (WP-DEV-13 / Spec 3.7)
  app.get('/healthz', (_req, res) => sendOk(res, { status: 'ok', service: 'schoolwatch-api' }));
  app.get('/readyz', (_req, res) => sendOk(res, { status: 'ready', components: store.components.length }));

  // Public bootstrap status (tells UI if workspace users need initial passcode claim)
  app.get('/api/v1/auth/status', (_req, res) => {
    sendOk(res, {
      initialized: store.users.length > 0,
      roles_available: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'],
    });
  });

  // Khởi tạo lần đầu: chỉ tạo tài khoản quản trị kỹ thuật R1. Môi trường production cần BOOTSTRAP_TOKEN
  // để người truy cập đầu tiên không thể chiếm quyền quản trị.
  app.post('/api/v1/auth/bootstrap', (req: Request, res: Response) => {
    if (store.users.length > 0) {
      return sendError(res, 409, 'ALREADY_INITIALIZED', 'Hệ thống đã được khởi tạo tài khoản trước đó.', req.traceId);
    }
    if (process.env.NODE_ENV === 'production') {
      const expected = process.env.BOOTSTRAP_TOKEN || '';
      const given = String(req.body?.bootstrap_token ?? '');
      const ok = expected.length >= 16 && given.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
      if (!ok) {
        return sendError(res, 403, 'BOOTSTRAP_FORBIDDEN', 'Khởi tạo ở môi trường vận hành cần BOOTSTRAP_TOKEN hợp lệ.', req.traceId);
      }
    }
    const passcode = String(req.body?.passcode ?? '').trim();
    const weak = validatePasswordStrength(passcode);
    if (weak) return sendError(res, 400, 'WEAK_PASSCODE', weak, req.traceId);
    const users = store.bootstrapWorkspaceUsers(passcode);
    const admin = store.users[0];
    const token = store.createSession(admin);
    setSessionCookie(res, token);
    const { password_hash: _ph, ...safeUser } = admin;
    return sendOk(res, { user: safeUser, users_count: users.length }, 201);
  });

  // Feature Registry (Hồ sơ 00 mục 5 & 9.3)
  app.get('/api/v1/feature-status', (_req, res) => {
    return sendOk(res, { ...store.featureStatus });
  });

  // Chỉ QLDA được sửa Sổ đăng ký (Hồ sơ 00, mục 5.3.1): công cụ QLDA gọi bằng X-QLDA-Token (biến môi trường QLDA_API_TOKEN).
  // Các vai trò R1..R7 của nhà trường KHÔNG có quyền ghi.
  const requireQlda = (req: Request, res: Response, next: NextFunction) => {
    const expected = process.env.QLDA_API_TOKEN || '';
    const given = String(req.headers['x-qlda-token'] ?? '');
    const ok = expected.length >= 16 && given.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) {
      return sendError(res, 403, 'FORBIDDEN', 'Chỉ QLDA được sửa Sổ đăng ký chức năng (Hồ sơ 00, mục 5.3).', req.traceId);
    }
    next();
  };

  app.put('/api/v1/feature-status', requireQlda, (req: Request, res: Response) => {
    const { environment, updates, reset_all_status, build } = (req.body || {}) as {
      environment?: RuntimeEnvironment;
      reset_all_status?: FeatureStatus;
      build?: string;
      updates?: Array<{ code: string; status: FeatureStatus; note?: string; evidence?: string; g2_approval?: string }>;
    };
    if (environment !== undefined && environment !== store.featureStatus.environment) {
      return sendError(res, 400, 'ENVIRONMENT_IMMUTABLE', 'Môi trường chạy là cấu hình triển khai, không đổi được bằng API.', req.traceId);
    }
    if (reset_all_status !== undefined && reset_all_status !== 'DEVELOPING') {
      return sendError(res, 400, 'BULK_RESET_ONLY_DEVELOPING', 'Chỉ được đặt lại hàng loạt về DEVELOPING; các trạng thái khác phải chuyển từng bước, có bằng chứng.', req.traceId);
    }
    // Chuyển trạng thái theo thứ tự, không nhảy cóc; chỉ "Tạm khóa" được lùi ngay (Hồ sơ 00, 5.3.2)
    const forward: Record<FeatureStatus, FeatureStatus[]> = {
      DEVELOPING: ['READY_FOR_TEST', 'LOCKED'],
      READY_FOR_TEST: ['ACCEPTED', 'LOCKED'],
      ACCEPTED: ['LIVE', 'LOCKED'],
      LIVE: ['LOCKED'],
      LOCKED: ['DEVELOPING'],
    };
    const planned: Array<{ feat: (typeof store.featureStatus.features)[number]; u: NonNullable<typeof updates>[number] }> = [];
    if (Array.isArray(updates)) {
      for (const u of updates) {
        const feat = store.featureStatus.features.find((f) => f.code === u.code);
        if (!feat) return sendError(res, 404, 'FEATURE_CODE_NOT_FOUND', `Không có mã chức năng ${String(u.code)} trong Sổ đăng ký.`, req.traceId);
        if (!FEATURE_STATUSES.includes(u.status)) {
          return sendError(res, 400, 'INVALID_STATUS', `Trạng thái không hợp lệ: ${String(u.status)}.`, req.traceId);
        }
        const lockedFrom = (feat as unknown as { locked_from?: FeatureStatus }).locked_from;
        const allowed = [...forward[feat.status], ...(feat.status === 'LOCKED' && lockedFrom ? [lockedFrom] : [])];
        if (feat.status !== u.status && !allowed.includes(u.status)) {
          return sendError(res, 409, 'INVALID_STATUS_TRANSITION', `Không thể nhảy cóc trạng thái chức năng ${feat.code} từ ${feat.status} sang ${u.status}.`, req.traceId);
        }
        const isForward = u.status === 'READY_FOR_TEST' || u.status === 'ACCEPTED' || u.status === 'LIVE';
        if (feat.status !== u.status && isForward && !(typeof u.evidence === 'string' && u.evidence.trim().length > 0)) {
          return sendError(res, 400, 'EVIDENCE_REQUIRED', `Chuyển ${feat.code} sang ${u.status} cần đường dẫn bằng chứng (Hồ sơ 00, 5.3.3).`, req.traceId);
        }
        if (feat.status !== u.status && u.status === 'LOCKED' && !(typeof u.note === 'string' && u.note.trim().length > 0)) {
          return sendError(res, 400, 'LOCK_REASON_REQUIRED', 'Tạm khóa phải có lý do.', req.traceId);
        }
        if (feat.status !== u.status && u.status === 'LIVE' && SAFETY_FEATURE_GROUPS.includes(feat.group) &&
            !(typeof u.g2_approval === 'string' && u.g2_approval.trim().length > 0)) {
          return sendError(res, 400, 'G2_APPROVAL_REQUIRED', `Chức năng an toàn ${feat.code} chỉ được LIVE khi cổng G2 đã duyệt (Hồ sơ 00, 5.3.4).`, req.traceId);
        }
        planned.push({ feat, u });
      }
    }
    const now = formatVnIso();
    if (reset_all_status === 'DEVELOPING') {
      for (const f of store.featureStatus.features) {
        f.status = 'DEVELOPING'; f.since = now; f.proposed_by = 'QLDA';
        f.note = 'Đặt lại mặc định M0 theo Hồ sơ 00';
      }
    }
    for (const { feat, u } of planned) {
      if (feat.status !== u.status) {
        if (u.status === 'LOCKED') (feat as unknown as { locked_from?: FeatureStatus }).locked_from = feat.status;
        feat.status = u.status;
        feat.since = now;
        feat.proposed_by = 'QLDA';
      }
      if (u.note !== undefined) feat.note = u.note;
      if (u.evidence !== undefined) feat.evidence = u.evidence;
    }
    if (typeof build === 'string' && build.trim()) store.featureStatus.build = build.trim();
    store.saveFeatureStatusToDisk();
    store.appendAudit('qla-tool', 'R1', 'FEATURE_STATUS_UPDATED', 'feature-status.json');
    store.broadcastSse('feature.status', { feature_status: store.featureStatus });
    return sendOk(res, { ...store.featureStatus });
  });

  // SSE Stream with 15s heartbeat and 5-minute Last-Event-ID replay (Master Plan 9.4)
  app.get('/api/v1/stream', requireAuth, (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const lastEventId = req.headers['last-event-id'] as string | undefined;
    if (lastEventId) {
      const lastSeq = Number(lastEventId);
      if (Number.isFinite(lastSeq)) {
        for (const item of store.sseBuffer) {
          if (Number(item.id) > lastSeq) {
            res.write(`id: ${item.id}\nevent: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`);
          }
        }
      }
    }

    // Immediate initial heartbeat
    res.write(`event: heartbeat\ndata: ${JSON.stringify({ server_time: formatVnIso(), ok: true })}\n\n`);

    const listener = (evt: { id: string; event: string; data: Record<string, unknown> }) => {
      res.write(`id: ${evt.id}\nevent: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`);
    };
    store.sseListeners.add(listener);

    const timer = setInterval(() => {
      res.write(`event: heartbeat\ndata: ${JSON.stringify({ server_time: formatVnIso(), ok: true })}\n\n`);
    }, 15000);

    req.on('close', () => {
      clearInterval(timer);
      store.sseListeners.delete(listener);
    });
  });

  // Auth endpoints (USER-04, USER-03, §3.9 lockout)
  app.post('/api/v1/auth/login', (req: Request, res: Response) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '');
    const lock = store.isLoginLocked(email);
    if (lock.locked) {
      return sendError(
        res,
        423,
        'ACCOUNT_LOCKED',
        `Tài khoản tạm khóa do đăng nhập sai nhiều lần. Vui lòng thử lại sau ${lock.retryAfterSec} giây.`,
        req.traceId,
        { retry_after_sec: lock.retryAfterSec }
      );
    }
    const user = store.users.find((u) => u.email.toLowerCase() === email);
    if (!user || !user.active || !verifyPassword(password, user.password_hash)) {
      const attempt = store.recordFailedLogin(email);
      if (attempt.lockedNow) {
        store.appendAudit(user?.id || email || 'unknown', user?.role || 'UNKNOWN', 'AUTH_LOCKED', email);
        return sendError(
          res,
          423,
          'ACCOUNT_LOCKED',
          'Tài khoản bị khóa tạm thời 15 phút do nhập sai mật khẩu quá 5 lần.',
          req.traceId
        );
      }
      return sendError(res, 401, 'INVALID_CREDENTIALS', 'Email hoặc mật khẩu không đúng.', req.traceId);
    }
    store.clearLoginAttempts(email);
    const token = store.createSession(user);
    setSessionCookie(res, token);
    store.appendAudit(user.id, user.role, 'AUTH_LOGIN', user.email);
    const { password_hash: _ph, ...safe } = user;
    return sendOk(res, { user: safe });
  });

  app.post('/api/v1/auth/logout', (req: Request, res: Response) => {
    const token = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    if (req.currentUser) {
      store.appendAudit(req.currentUser.id, req.currentUser.role, 'AUTH_LOGOUT', req.currentUser.email);
    }
    if (token) store.sessions.delete(token);
    res.clearCookie(SESSION_COOKIE_NAME, cookieOpts);
    return sendOk(res, { logged_out: true });
  });

  app.post('/api/v1/auth/password', requireAuth, requireFeature('USER-04'), (req: Request, res: Response) => {
    const currentPassword = String(req.body?.current_password ?? '');
    const newPassword = String(req.body?.new_password ?? '');
    const weak = validatePasswordStrength(newPassword);
    if (weak) return sendError(res, 400, 'WEAK_PASSWORD', weak, req.traceId);
    if (newPassword === currentPassword) {
      return sendError(res, 400, 'PASSWORD_UNCHANGED', 'Mật khẩu mới phải khác mật khẩu hiện tại.', req.traceId);
    }
    const user = store.users.find((u) => u.id === req.currentUser!.id);
    if (!user || !verifyPassword(currentPassword, user.password_hash)) {
      return sendError(res, 400, 'INVALID_PASSWORD', 'Mật khẩu hiện tại không chính xác.', req.traceId);
    }
    user.password_hash = hashPassword(newPassword);
    // Đổi mật khẩu thu hồi mọi phiên cũ (kể cả phiên bị lộ); cấp phiên mới cho thiết bị hiện tại
    user.session_version += 1;
    for (const [tok, sess] of store.sessions.entries()) {
      if (sess.user_id === user.id) store.sessions.delete(tok);
    }
    setSessionCookie(res, store.createSession(user));
    store.appendAudit(user.id, user.role, 'PASSWORD_CHANGED', user.id);
    return sendOk(res, { updated: true });
  });

  app.get('/api/v1/me', requireAuth, (req: Request, res: Response) => {
    return sendOk(res, { user: req.currentUser });
  });

  // Users & Roles (USER-01, 02, 03, 05)
  app.get('/api/v1/roles', requireAuth, (_req: Request, res: Response) => {
    return sendOk(res, {
      roles: [
        { code: 'R1', name: 'Quản trị kỹ thuật' },
        { code: 'R2', name: 'Quản trị dữ liệu & Riêng tư' },
        { code: 'R3', name: 'Người đánh giá / Gán nhãn AI' },
        { code: 'R4', name: 'Người trực / Bảo vệ' },
        { code: 'R5', name: 'Quản lý nhà trường' },
        { code: 'R6', name: 'Người giám sát' },
        { code: 'R7', name: 'Kiểm toán / Thanh tra' },
      ],
    });
  });

  app.get('/api/v1/users', requireAuth, requirePermission('users:read'), requireFeature('USER-01'), (_req, res) => {
    const list = store.users.map(({ password_hash: _ph, ...safe }) => safe);
    return sendOk(res, { items: list });
  });

  app.post('/api/v1/users', requireAuth, requirePermission('users:write'), requireFeature('USER-01'), (req: Request, res: Response) => {
    const { email, full_name, role, password } = req.body as { email?: string; full_name?: string; role?: RoleCode; password?: string };
    if (!email || !full_name || !role || !password) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Thiếu thông tin tạo tài khoản.', req.traceId);
    }
    if (!VALID_ROLES.includes(role)) {
      return sendError(res, 400, 'INVALID_ROLE', 'Vai trò không hợp lệ (R1 đến R7).', req.traceId);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendError(res, 400, 'INVALID_EMAIL', 'Email không hợp lệ.', req.traceId);
    }
    const weakPw = validatePasswordStrength(password);
    if (weakPw) return sendError(res, 400, 'WEAK_PASSWORD', weakPw, req.traceId);
    if (store.users.some((u) => u.email.toLowerCase() === email.toLowerCase())) {
      return sendError(res, 409, 'DUPLICATE_EMAIL', 'Email đã tồn tại trong hệ thống.', req.traceId);
    }
    const created = {
      id: `u-${crypto.randomUUID().slice(0, 6)}`,
      email: email.trim().toLowerCase(),
      full_name: full_name.trim(),
      role,
      active: true,
      mfa_enabled: false,
      session_version: 1,
      created_at: formatVnIso(),
      password_hash: hashPassword(password),
    };
    store.users.push(created);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'USER_CREATED', created.id);
    const { password_hash: _ph, ...safe } = created;
    return sendOk(res, { item: safe }, 201);
  });

  app.patch('/api/v1/users/:id', requireAuth, requirePermission('users:write'), requireFeature('USER-02'), (req: Request, res: Response) => {
    const user = store.users.find((u) => u.id === req.params.id);
    if (!user) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy tài khoản.', req.traceId);
    if (req.body?.role !== undefined && !VALID_ROLES.includes(req.body.role)) {
      return sendError(res, 400, 'INVALID_ROLE', 'Vai trò không hợp lệ (R1 đến R7).', req.traceId);
    }
    // Không để hệ thống mất toàn bộ quản trị viên kỹ thuật
    const demotesAdmin = user.role === 'R1' && (req.body?.active === false || (req.body?.role && req.body.role !== 'R1'));
    if (demotesAdmin && store.users.filter((u) => u.role === 'R1' && u.active).length <= 1) {
      return sendError(res, 409, 'LAST_ADMIN', 'Không thể vô hiệu hóa hoặc đổi vai trò của quản trị kỹ thuật cuối cùng.', req.traceId);
    }
    if (typeof req.body?.active === 'boolean') user.active = req.body.active;
    if (req.body?.role) user.role = req.body.role as RoleCode;
    if (typeof req.body?.mfa_enabled === 'boolean') user.mfa_enabled = req.body.mfa_enabled;
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'USER_UPDATED', user.id);
    const { password_hash: _ph, ...safe } = user;
    return sendOk(res, { item: safe });
  });

  app.post('/api/v1/users/:id/sessions/revoke', requireAuth, requirePermission('users:write'), requireFeature('USER-05'), (req: Request, res: Response) => {
    const user = store.users.find((u) => u.id === req.params.id);
    if (!user) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy tài khoản.', req.traceId);
    user.session_version += 1;
    for (const [tok, sess] of store.sessions.entries()) {
      if (sess.user_id === user.id) store.sessions.delete(tok);
    }
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'SESSION_REVOKED', user.id);
    return sendOk(res, { revoked: true, user_id: user.id, session_version: user.session_version });
  });

  // Dashboard Summary (DASH-01..09)
  app.get('/api/v1/dashboard/summary', requireAuth, requirePermission('dashboard:read'), requireFeature('DASH-01'), (_req, res) => {
    const activeShadowSignals = (Object.entries(store.signalModes) as Array<[SignalType, SignalMode]>)
      .filter(([, mode]) => mode === 'SHADOW')
      .map(([type]) => type);
    const openSafetyAlerts = store.alerts.filter((a) => a.kind === 'SAFETY' && a.state !== 'CLOSED');
    const openTechAlerts = store.alerts.filter((a) => a.kind === 'TECHNICAL' && a.state !== 'CLOSED');
    const enrichedCams = store.getCamerasEnriched();
    const onlineCams = enrichedCams.filter((c) => c.state === 'ONLINE').length;
    const usableCams = enrichedCams.filter((c) => c.state === 'ONLINE' || c.state === 'DEGRADED').length;
    const c06 = store.components.find((c) => c.id === 'c06');
    const aiRunning = c06?.status === 'MONITORED';
    // Fail-visible (Đặc tả 1.3.6-7): không có camera, hoặc không camera nào dùng được → KHÔNG được hiển thị MONITORED
    let systemState: 'MONITORED' | 'PARTIAL' | 'DEGRADED' | 'NOT_MONITORED' | 'UNKNOWN' | 'MAINTENANCE';
    if (enrichedCams.length === 0) systemState = 'NOT_MONITORED';
    else if (usableCams === 0) {
      systemState = enrichedCams.every((c) => c.state === 'MAINTENANCE') ? 'MAINTENANCE'
        : enrichedCams.every((c) => c.state === 'UNKNOWN') ? 'UNKNOWN' : 'NOT_MONITORED';
    } else if (onlineCams === enrichedCams.length && aiRunning) systemState = 'MONITORED';
    else if (enrichedCams.some((c) => c.state === 'DEGRADED' || c.state === 'OFFLINE') || !aiRunning) systemState = 'DEGRADED';
    else systemState = 'PARTIAL';

    return sendOk(res, {
      monitoring_status: systemState,
      cameras_online: onlineCams,
      cameras_total: enrichedCams.length,
      cameras: enrichedCams,
      active_safety_alerts: openSafetyAlerts.length,
      active_technical_incidents: store.incidents.filter((i) => i.status === 'OPEN').length + openTechAlerts.length,
      open_cases: store.cases.filter((c) => c.state !== 'CLOSED' && c.state !== 'CANCELLED').length,
      shadow_signal_types: activeShadowSignals,
      has_shadow_signals: activeShadowSignals.length > 0,
      signal_modes: store.signalModes,
      snoozed_alerts: store.alerts.filter((a) => a.state === 'SNOOZED'),
      current_duty: store.dutyShifts.filter((s) => s.checked_in),
      backup_duty: store.dutyShifts.filter((s) => s.is_backup),
      recent_events: store.events.slice(0, 6),
      zones: store.zones,
      ai_status: {
        // Không hiển thị FPS/tải như đang chạy khi AI suy giảm hoặc chưa kết nối
        tier1_fps: aiRunning ? c06?.tier1_fps ?? null : c06?.status === 'UNKNOWN' || !c06 ? null : 0,
        tier2_fps: aiRunning ? c06?.tier2_fps ?? null : c06?.status === 'UNKNOWN' || !c06 ? null : 0,
        gpu_cpu_pct: aiRunning ? c06?.cpu_pct ?? null : c06?.status === 'UNKNOWN' || !c06 ? null : 0,
        status: c06?.status ?? 'UNKNOWN',
      },
    });
  });

  // System Health & Incidents (SYS-01..09)
  app.get('/api/v1/system/components', requireAuth, requirePermission('system:read'), requireFeature('SYS-01'), (_req, res) => {
    return sendOk(res, {
      items: store.components,
      external_heartbeat: store.externalHeartbeat,
      ups: { status: 'UNKNOWN', battery_pct: null, runtime_min: null, on_ac: null, note: 'Chưa kết nối giám sát UPS (SYS-08)' },
      ntp_drift_max_ms: Math.max(...store.cameras.map((c) => c.ntp_offset_ms), 0),
    });
  });

  app.get('/api/v1/system/ai-status', requireAuth, requirePermission('system:read'), requireFeature('DASH-04'), (_req, res) => {
    return sendOk(res, {
      workers: store.components.filter((c) => c.code.includes('C06') || c.code.includes('C08')),
      signal_modes: store.signalModes,
    });
  });

  app.get('/api/v1/system/incidents', requireAuth, requirePermission('system:read'), requireFeature('SYS-03'), (_req, res) => {
    return sendOk(res, { items: store.incidents });
  });

  // Tiêm lỗi giả lập cho kiểm thử chịu lỗi TST-07 (Đặc tả 3.8) — KHÔNG dùng ở môi trường vận hành thật (PILOT)
  app.post('/api/v1/system/simulate-fault', requireAuth, requirePermission('system:manage'), (req: Request, res: Response) => {
    if (store.featureStatus.environment === 'PILOT') {
      return sendError(res, 403, 'SIMULATION_DISABLED_IN_PILOT', 'Không được tiêm lỗi giả lập ở môi trường vận hành thật (PILOT).', req.traceId);
    }
    const { fault_type, target_id, restore } = (req.body || {}) as {
      fault_type: 'CAMERA_OFFLINE' | 'AI_WORKER_STOP' | 'DISK_HIGH_85' | 'EXTERNAL_HEARTBEAT_LOST';
      target_id?: string;
      restore?: boolean;
    };
    if (!['CAMERA_OFFLINE', 'AI_WORKER_STOP', 'DISK_HIGH_85', 'EXTERNAL_HEARTBEAT_LOST'].includes(String(fault_type))) {
      return sendError(res, 400, 'INVALID_FAULT_TYPE', 'Loại lỗi giả lập không hợp lệ.', req.traceId);
    }
    const closeTechAlerts = (ruleId: string, cameraId: string) => {
      for (const a of store.alerts) {
        if (a.kind === 'TECHNICAL' && a.rule_id === ruleId && a.camera_id === cameraId && a.state !== 'CLOSED') {
          a.state = 'CLOSED'; a.updated_at = formatVnIso(); a.version += 1;
        }
      }
    };
    if (fault_type === 'CAMERA_OFFLINE') {
      const cam = store.cameras.find((c) => c.id === (target_id || 'cam-01'));
      if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
      store.setCameraState(cam, restore ? 'ONLINE' : 'OFFLINE', restore ? 'Khôi phục kết nối (mô phỏng)' : 'Mất kết nối (mô phỏng)');
      const zone = store.zones.find((z) => z.id === cam.zone_id);
      if (zone) zone.state = restore ? 'MONITORED' : 'NOT_MONITORED';
      if (!restore) {
        store.incidents.unshift({
          id: `inc-${crypto.randomUUID().slice(0, 6)}`,
          component_id: cam.id,
          title: `${cam.name} ngắt kết nối (Mất khả năng giám sát)`,
          severity: 'HIGH',
          status: 'OPEN',
          detected_at: formatVnIso(),
          resolved_at: null,
        });
        // Đặc tả 3.8: mất camera phải sinh cảnh báo kỹ thuật (tách khỏi cảnh báo an toàn)
        store.createTechnicalAlert({
          camera_id: cam.id, zone_id: cam.zone_id, rule_id: 'CAM-OFFLINE',
          explanation_vi: `${cam.name} mất kết nối: khu vực ở trạng thái Mất khả năng giám sát.`,
          actor_id: 'ingest-c02', actor_name: 'Ingest (C02)',
        });
      } else {
        for (const inc of store.incidents) {
          if (inc.component_id === cam.id && inc.status === 'OPEN') {
            inc.status = 'RESOLVED';
            inc.resolved_at = formatVnIso();
          }
        }
        closeTechAlerts('CAM-OFFLINE', cam.id);
      }
      store.broadcastSse('status.camera', { camera: cam, zone });
    } else if (fault_type === 'AI_WORKER_STOP') {
      const worker = store.components.find((c) => c.id === 'c06');
      if (!worker) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy AI Worker.', req.traceId);
      worker.status = restore ? 'MONITORED' : 'DEGRADED';
      const anyCam = store.cameras[0];
      if (!restore) {
        worker.restart_count += 1;
        store.incidents.unshift({
          id: `inc-${crypto.randomUUID().slice(0, 6)}`,
          component_id: worker.id,
          title: 'AI Video Tier 1 & 2 Worker dừng / hạ cấp có kiểm soát (Watchdog phát hiện <60s)',
          severity: 'HIGH',
          status: 'OPEN',
          detected_at: formatVnIso(),
          resolved_at: null,
        });
        store.createTechnicalAlert({
          camera_id: anyCam?.id || 'system', zone_id: anyCam?.zone_id || 'system', rule_id: 'AI-WORKER-STOP',
          explanation_vi: 'AI Worker (video tầng 1 và 2) dừng hoặc bị hạ cấp: giám sát bằng AI suy giảm.',
          actor_id: 'watchdog-c19', actor_name: 'Watchdog (C19)',
        });
      } else {
        for (const inc of store.incidents) {
          if (inc.component_id === worker.id && inc.status === 'OPEN') {
            inc.status = 'RESOLVED';
            inc.resolved_at = formatVnIso();
          }
        }
        closeTechAlerts('AI-WORKER-STOP', anyCam?.id || 'system');
      }
      store.broadcastSse('status.ai', { component: worker });
    } else if (fault_type === 'DISK_HIGH_85') {
      store.retentionPolicy.storage_used_gb = restore ? 118 : 428; // 85.6%
      if (!restore) {
        store.incidents.unshift({
          id: `inc-${crypto.randomUUID().slice(0, 6)}`,
          component_id: 'storage',
          title: 'Dung lượng lưu trữ đạt 85% (>80% ngưỡng cảnh báo STORE-02)',
          severity: 'MEDIUM',
          status: 'OPEN',
          detected_at: formatVnIso(),
          resolved_at: null,
        });
      }
    } else if (fault_type === 'EXTERNAL_HEARTBEAT_LOST') {
      store.externalHeartbeat.status = restore ? 'MONITORED' : 'DEGRADED';
    }
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'FAULT_SIMULATED', `${fault_type}:${restore ? 'restore' : 'inject'}`);
    return sendOk(res, { applied: true, fault_type, restore: Boolean(restore) });
  });

  // Cameras (CAM-01..10, QLT-01..07)
  app.get('/api/v1/cameras', requireAuth, requirePermission('cameras:read'), requireFeature('CAM-01'), (_req, res) => {
    return sendOk(res, { items: store.getCamerasEnriched() });
  });

  app.post('/api/v1/cameras', requireAuth, requirePermission('cameras:write'), requireFeature('CAM-02'), (req: Request, res: Response) => {
    const { name, zone_id, rtsp_ref } = (req.body || {}) as { name?: string; zone_id?: string; rtsp_ref?: string };
    if (typeof name !== 'string' || !name.trim() || name.length > 120 || !zone_id || typeof rtsp_ref !== 'string' || !rtsp_ref) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Cần cung cấp tên camera, khu vực và tham chiếu RTSP.', req.traceId);
    }
    const zone = store.zones.find((z) => z.id === zone_id);
    if (!zone) return sendError(res, 400, 'ZONE_NOT_FOUND', 'Khu vực không tồn tại.', req.traceId);
    let parsed: URL | null = null;
    try { parsed = new URL(rtsp_ref); } catch { parsed = null; }
    if (!parsed || !['rtsp:', 'rtsps:'].includes(parsed.protocol)) {
      return sendError(res, 400, 'INVALID_RTSP_REF', 'Tham chiếu luồng phải là địa chỉ rtsp:// hoặc rtsps://.', req.traceId);
    }
    if (parsed.username || parsed.password) {
      // Đặc tả 3.9: thông tin đăng nhập camera nằm trong kho bí mật, không nằm trong dữ liệu cấu hình
      return sendError(res, 400, 'CREDENTIALS_IN_URL', 'Không nhúng tài khoản/mật khẩu vào địa chỉ luồng; lưu trong kho bí mật.', req.traceId);
    }
    const cam = {
      id: `cam-${crypto.randomUUID().slice(0, 6)}`,
      name: name.trim(),
      zone_id,
      rtsp_ref,
      secret_ref: `vault://cameras/${crypto.randomUUID().slice(0, 6)}`,
      state: 'UNKNOWN' as const, // chưa có kết nối thật từ Ingest thì không được hiển thị ONLINE
      fps: 0,
      brightness: 0,
      sharpness: 0,
      frozen: false,
      occluded: false,
      ntp_offset_ms: 0,
      max_connections: 4,
      active_connections: 0,
      maintenance_until: null,
      qualification_passed: false,
      qualification_notes: 'Chưa kiểm định bảng 2.4',
      privacy_masks: [],
      preview_image: '/src/assets/images/cam_courtyard_synthetic_1796699204715.jpg',
      version: 1,
      updated_at: formatVnIso(),
    };
    store.cameras.push(cam);
    if (!zone.camera_ids.includes(cam.id)) zone.camera_ids.push(cam.id);
    store.setCameraState(cam, 'UNKNOWN', 'Thêm camera, chờ kết nối từ Ingest');
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'CAMERA_CREATED', cam.id);
    return sendOk(res, { item: cam }, 201);
  });

  app.get('/api/v1/cameras/:id', requireAuth, requirePermission('cameras:read'), requireFeature('CAM-01'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    return sendOk(res, { item: cam });
  });

  app.patch('/api/v1/cameras/:id', requireAuth, requirePermission('cameras:write'), requireFeature('CAM-03'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    const expectedVersion = req.body?.version as number | undefined;
    if (expectedVersion !== undefined && expectedVersion !== cam.version) {
      return sendError(res, 409, 'VERSION_CONFLICT', 'Dữ liệu camera đã được cập nhật bởi phiên khác.', req.traceId);
    }
    // Trạng thái camera do hệ thống đo (Ingest/Quality Monitor), không cho sửa tay để tránh giả mạo ONLINE
    const changed: string[] = [];
    if (req.body?.name !== undefined) {
      if (typeof req.body.name !== 'string' || !req.body.name.trim() || req.body.name.length > 120) {
        return sendError(res, 400, 'VALIDATION_ERROR', 'Tên camera không hợp lệ.', req.traceId);
      }
      cam.name = req.body.name.trim(); changed.push('name');
    }
    if (req.body?.max_connections !== undefined) {
      const mc = req.body.max_connections;
      if (!Number.isInteger(mc) || mc < 1 || mc > 16) {
        return sendError(res, 400, 'VALIDATION_ERROR', 'Giới hạn kết nối phải là số nguyên từ 1 đến 16.', req.traceId);
      }
      cam.max_connections = mc; changed.push('max_connections');
    }
    if (req.body?.zone_id !== undefined) {
      const nz = store.zones.find((z) => z.id === req.body.zone_id);
      if (!nz) return sendError(res, 400, 'ZONE_NOT_FOUND', 'Khu vực không tồn tại.', req.traceId);
      for (const z of store.zones) z.camera_ids = z.camera_ids.filter((x) => x !== cam.id);
      nz.camera_ids.push(cam.id);
      cam.zone_id = nz.id; changed.push('zone_id');
    }
    cam.version += 1;
    cam.updated_at = formatVnIso();
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'CAMERA_UPDATED', `${cam.id}:${changed.join(',') || 'no-op'}`);
    store.broadcastSse('status.camera', { camera: cam });
    return sendOk(res, { item: cam });
  });

  app.post('/api/v1/cameras/:id/test', requireAuth, requirePermission('cameras:test'), requireFeature('CAM-05'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    const reachable = cam.state === 'ONLINE' || cam.state === 'DEGRADED' ? true : cam.state === 'OFFLINE' ? false : null;
    return sendOk(res, { camera_id: cam.id, reachable, latency_ms: null, simulated: true, note: 'Chưa có kiểm tra RTSP thật từ Ingest; kết quả suy ra từ trạng thái đã biết.', rtsp_ref: cam.rtsp_ref });
  });

  app.post('/api/v1/cameras/:id/qualification', requireAuth, requirePermission('cameras:qualify'), requireFeature('CAM-10'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    if (typeof req.body?.passed !== 'boolean' || typeof req.body?.notes !== 'string' || !req.body.notes.trim()) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Kết quả kiểm định cần "passed" (true/false) và ghi chú đo thực tế.', req.traceId);
    }
    cam.qualification_passed = req.body.passed;
    cam.qualification_notes = req.body.notes.trim();
    cam.version += 1;
    cam.updated_at = formatVnIso();
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'CAMERA_QUALIFIED', `${cam.id}:${cam.qualification_passed ? 'PASS' : 'FAIL'}`);
    return sendOk(res, { item: cam });
  });

  app.post('/api/v1/cameras/:id/maintenance', requireAuth, requirePermission('cameras:maintenance'), requireFeature('CAM-09'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    const minutes = Number(req.body?.duration_minutes ?? 30);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Thời lượng bảo trì phải là số nguyên phút từ 1 đến 1440.', req.traceId);
    }
    store.setCameraState(cam, 'MAINTENANCE', `Bảo trì ${minutes} phút`);
    cam.maintenance_until = formatVnIso(new Date(Date.now() + minutes * 60 * 1000));
    cam.version += 1;
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'CAMERA_MAINTENANCE_STARTED', `${cam.id}:${minutes}m`);
    store.broadcastSse('status.camera', { camera: cam });
    return sendOk(res, { item: cam });
  });

  app.get('/api/v1/cameras/:id/status-history', requireAuth, requirePermission('cameras:read'), requireFeature('CAM-07'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    return sendOk(res, { camera_id: cam.id, items: [...(store.cameraHistory[cam.id] || [])].reverse() });
  });

  // R1 Temporary Live-View Window by R2 (Spec §9.3)
  app.get('/api/v1/r1-live-grants', requireAuth, requirePermission('r1_grant:read'), (_req, res) => {
    return sendOk(res, { items: store.r1LiveGrants });
  });

  app.post('/api/v1/r1-live-grants', requireAuth, requirePermission('r1_grant:write'), (req: Request, res: Response) => {
    const cameraId = String(req.body?.camera_id ?? 'cam-01');
    const rawMinutes = Number(req.body?.duration_minutes ?? 15);
    if (!Number.isFinite(rawMinutes)) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Thời lượng cửa sổ phải là số phút.', req.traceId);
    }
    const durationMinutes = Math.min(Math.max(Math.round(rawMinutes), 1), 60);
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 5) {
      return sendError(res, 400, 'REASON_REQUIRED', 'Cần ghi rõ lý do cài đặt hoặc xử lý sự cố (tối thiểu 5 ký tự) khi cấp quyền cho R1.', req.traceId);
    }
    const cam = store.cameras.find((c) => c.id === cameraId);
    if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    const grant = {
      id: `r1g-${crypto.randomUUID().slice(0, 8)}`,
      camera_id: cam.id,
      granted_by: req.currentUser!.id,
      granted_by_name: req.currentUser!.full_name,
      reason,
      expires_at: formatVnIso(new Date(Date.now() + durationMinutes * 60 * 1000)),
      revoked: false,
      created_at: formatVnIso(),
    };
    store.r1LiveGrants.unshift(grant);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'R1_LIVE_GRANTED', `${cam.id}:${durationMinutes}m`);
    return sendOk(res, { item: grant }, 201);
  });

  app.get('/api/v1/cameras/:id/live-session', requireAuth, requirePermission('cameras:live'), requireFeature('CAM-06'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    if (req.currentUser!.role === 'R1') {
      const grant = store.getActiveR1Grant(cam.id);
      if (!grant) {
        return sendError(
          res,
          403,
          'R1_LIVE_WINDOW_REQUIRED',
          'Quản trị kỹ thuật (R1) chỉ được xem trực tiếp khi đang có cửa sổ hỗ trợ có thời hạn do R2 cấp (Đặc tả 9.3).',
          req.traceId
        );
      }
      store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'R1_LIVE_ACCESSED', `${cam.id}:grant=${grant.id}`);
      store.broadcastSse('r1.live_access', { camera_id: cam.id, actor: req.currentUser!.full_name, grant_id: grant.id });
    }
    // Không phát ảnh tĩnh như thể trực tiếp khi camera không có luồng (Đặc tả 1.3.7)
    if (cam.state !== 'ONLINE' && cam.state !== 'DEGRADED') {
      return sendError(res, 409, 'CAMERA_NOT_STREAMING', `Camera đang ở trạng thái ${cam.state}, không có luồng để xem trực tiếp.`, req.traceId, { camera_state: cam.state });
    }
    if (!store.acquireLiveLease(cam, req.currentUser!.id)) {
      return sendError(res, 429, 'CONNECTION_LIMIT_REACHED', 'Đã đạt giới hạn kết nối xem trực tiếp cho camera này.', req.traceId);
    }
    if (req.currentUser!.role !== 'R1') {
      store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'LIVE_VIEWED', cam.id);
    }
    const zone = store.zones.find((z) => z.id === cam.zone_id);
    const watermark = `${req.currentUser!.full_name} · ${formatVnIso()}`;
    return sendOk(res, {
      camera_id: cam.id,
      masked_at_ingest: true,
      audio_stripped: zone ? !zone.audio_approved : true,
      watermark_text: watermark,
      // Camera thật: luồng MJPEG đã che riêng tư tại Ingest; giao diện hiển thị bằng thẻ <img> như trước
      preview_image: options.edge?.getIngest(cam.id) ? `/api/v1/cameras/${cam.id}/live.mjpeg` : cam.preview_image,
      live_source: options.edge?.getIngest(cam.id) ? 'REAL_CAMERA' : 'SIMULATED',
      privacy_masks: cam.privacy_masks,
    });
  });

  /** Kiểm tra quyền xem trực tiếp dùng chung cho luồng MJPEG và ảnh chụp (R1 chỉ trong cửa sổ do R2 cấp) */
  const authorizeLive = (req: Request, res: Response, cam: (typeof store.cameras)[number]): boolean => {
    if (req.currentUser!.role === 'R1') {
      const grant = store.getActiveR1Grant(cam.id);
      if (!grant) {
        sendError(res, 403, 'R1_LIVE_WINDOW_REQUIRED', 'Quản trị kỹ thuật (R1) chỉ được xem trực tiếp khi đang có cửa sổ hỗ trợ có thời hạn do R2 cấp (Đặc tả 9.3).', req.traceId);
        return false;
      }
    }
    if (cam.state !== 'ONLINE' && cam.state !== 'DEGRADED') {
      sendError(res, 409, 'CAMERA_NOT_STREAMING', `Camera đang ở trạng thái ${cam.state}, không có luồng để xem trực tiếp.`, req.traceId, { camera_state: cam.state });
      return false;
    }
    return true;
  };

  app.get('/api/v1/cameras/:id/live.mjpeg', requireAuth, requirePermission('cameras:live'), requireFeature('CAM-06'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    const ingest = cam && options.edge?.getIngest(cam.id);
    if (!cam || !ingest) return sendError(res, 404, 'NO_LIVE_STREAM', 'Camera này chưa có luồng thật (Edge chưa bật).', req.traceId);
    if (!authorizeLive(req, res, cam)) return;
    const uid = req.currentUser!.id;
    // Một kết nối RTSP mỗi camera; nhiều người xem dùng chung khung hình, giới hạn theo max_connections (CAM-08)
    if (!store.acquireLiveLease(cam, uid)) return sendError(res, 429, 'CONNECTION_LIMIT_REACHED', 'Đã đạt giới hạn kết nối xem trực tiếp cho camera này.', req.traceId);
    store.appendAudit(uid, req.currentUser!.role, req.currentUser!.role === 'R1' ? 'R1_LIVE_ACCESSED' : 'LIVE_VIEWED', `${cam.id}:mjpeg`);
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (jpg: Buffer) => {
      if (res.writableNeedDrain) return; // người xem chậm: bỏ khung, không dồn bộ nhớ
      res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`);
      res.write(jpg);
      res.write('\r\n');
    };
    const first = ingest.latestJpeg();
    if (first) send(first);
    ingest.on('jpeg', send);
    const renew = setInterval(() => {
      store.renewLiveLease(cam.id, uid);
      // camera mất luồng thì ngắt để giao diện không hiển thị khung cuối như thể trực tiếp
      if (cam.state !== 'ONLINE' && cam.state !== 'DEGRADED') res.end();
    }, 10_000);
    req.on('close', () => { clearInterval(renew); ingest.off('jpeg', send); store.releaseLiveLease(cam.id, uid); });
  });

  app.get('/api/v1/cameras/:id/snapshot.jpg', requireAuth, requirePermission('cameras:live'), requireFeature('CAM-06'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    const jpg = cam && options.edge?.getIngest(cam.id)?.latestJpeg();
    if (!cam || !jpg) return sendError(res, 404, 'NO_SNAPSHOT', 'Chưa có ảnh từ camera này.', req.traceId);
    if (!authorizeLive(req, res, cam)) return;
    res.setHeader('Content-Type', 'image/jpeg');
    res.send(jpg);
  });

  app.get('/api/v1/system/edge', requireAuth, requirePermission('system:read'), (_req, res) => {
    return sendOk(res, options.edge ? { enabled: true, ...options.edge.status() } : { enabled: false, note: 'Chế độ mô phỏng: chưa bật Edge (EDGE_ENABLED=true).' });
  });

  app.get('/api/v1/cameras/:id/quality', requireAuth, requirePermission('quality:read'), requireFeature('QLT-01'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    return sendOk(res, {
      camera_id: cam.id,
      brightness: cam.brightness,
      sharpness: cam.sharpness,
      frozen: cam.frozen,
      occluded: cam.occluded,
      ntp_offset_ms: cam.ntp_offset_ms,
      ntp_alert: cam.ntp_offset_ms > 200,
    });
  });

  app.put('/api/v1/cameras/:id/privacy-masks', requireAuth, requirePermission('privacy_mask:propose'), requireFeature('ZONE-05'), (req: Request, res: Response) => {
    const cam = store.cameras.find((c) => c.id === req.params.id);
    if (!cam) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    const masks = req.body?.privacy_masks;
    const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
    const validMasks = Array.isArray(masks) && masks.length <= 20 && masks.every(
      (m: Record<string, unknown>) =>
        m && typeof m === 'object' && num(m.x) && num(m.y) && num(m.w) && num(m.h) &&
        (m.x as number) >= 0 && (m.y as number) >= 0 && (m.w as number) > 0 && (m.h as number) > 0 &&
        (m.x as number) + (m.w as number) <= 100 && (m.y as number) + (m.h as number) <= 100 &&
        (m.label === undefined || typeof m.label === 'string')
    );
    if (!validMasks) {
      return sendError(res, 400, 'INVALID_PRIVACY_MASKS', 'privacy_masks phải là mảng (tối đa 20) các vùng {x,y,w,h} trong khoảng 0–100% khung hình.', req.traceId);
    }
    const approval = store.createTypeDApproval({
      operation_type: 'PRIVACY_MASK_UPDATE',
      target_id: cam.id,
      summary_vi: masks.length === 0 ? `XÓA TOÀN BỘ vùng che riêng tư của ${cam.name}` : `Cập nhật vùng che riêng tư cho ${cam.name} (${masks.length} vùng)`,
      payload: { privacy_masks: masks },
      requester: req.currentUser!,
    });
    return sendOk(res, { requires_two_person_approval: true, approval }, 202);
  });

  // Zones (ZONE-01..07)
  app.get('/api/v1/zones', requireAuth, requirePermission('zones:read'), requireFeature('ZONE-01'), (_req, res) => {
    return sendOk(res, { items: store.zones });
  });

  app.post('/api/v1/zones', requireAuth, requirePermission('zones:write'), requireFeature('ZONE-02'), (req: Request, res: Response) => {
    const { name, location_type, audio_approved } = (req.body || {}) as { name?: string; location_type?: string; audio_approved?: boolean };
    if (typeof name !== 'string' || !name.trim() || name.length > 120) return sendError(res, 400, 'VALIDATION_ERROR', 'Cần nhập tên khu vực hợp lệ.', req.traceId);
    // Quyền thu âm là quyết định chính sách của nhà trường (R2/R5), không phải của quản trị kỹ thuật
    if (audio_approved === true && !['R2', 'R5'].includes(req.currentUser!.role)) {
      return sendError(res, 403, 'AUDIO_APPROVAL_FORBIDDEN', 'Chỉ quản trị dữ liệu (R2) hoặc người quản lý (R5) được duyệt thu âm cho khu vực.', req.traceId);
    }
    const zone = {
      id: `zone-${crypto.randomUUID().slice(0, 6)}`,
      name: name.trim(),
      location_type: location_type || 'Khu vực chung',
      state: 'UNKNOWN' as const,
      audio_approved: Boolean(audio_approved),
      roi_polygons: [],
      camera_ids: [],
      level_threshold_override: null,
      version: 1,
    };
    store.zones.push(zone);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'ZONE_CREATED', zone.id);
    return sendOk(res, { item: zone }, 201);
  });

  app.patch('/api/v1/zones/:id', requireAuth, requirePermission('zones:write'), requireFeature('ZONE-02'), (req: Request, res: Response) => {
    const zone = store.zones.find((z) => z.id === req.params.id);
    if (!zone) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy khu vực.', req.traceId);
    const changed: string[] = [];
    if (req.body?.name !== undefined) {
      if (typeof req.body.name !== 'string' || !req.body.name.trim() || req.body.name.length > 120) {
        return sendError(res, 400, 'VALIDATION_ERROR', 'Tên khu vực không hợp lệ.', req.traceId);
      }
      zone.name = req.body.name.trim(); changed.push('name');
    }
    if (req.body?.audio_approved !== undefined) {
      if (typeof req.body.audio_approved !== 'boolean') return sendError(res, 400, 'VALIDATION_ERROR', 'audio_approved phải là true/false.', req.traceId);
      if (!['R2', 'R5'].includes(req.currentUser!.role)) {
        return sendError(res, 403, 'AUDIO_APPROVAL_FORBIDDEN', 'Chỉ quản trị dữ liệu (R2) hoặc người quản lý (R5) được thay đổi quyền thu âm của khu vực.', req.traceId);
      }
      if (zone.audio_approved !== req.body.audio_approved) {
        zone.audio_approved = req.body.audio_approved;
        changed.push(`audio_approved=${zone.audio_approved}`);
        for (const cid of zone.camera_ids) store.hooks.onCameraConfigChanged?.(cid); // Ingest khởi động lại: cắt/mở track âm thanh
      }
    }
    if (req.body?.camera_ids !== undefined) {
      const ids = req.body.camera_ids;
      if (!Array.isArray(ids) || !ids.every((id: unknown) => typeof id === 'string' && store.cameras.some((c) => c.id === id))) {
        return sendError(res, 400, 'INVALID_CAMERA_IDS', 'camera_ids phải là danh sách camera có thật.', req.traceId);
      }
      // Đồng bộ hai chiều: camera chỉ thuộc đúng một khu vực (ZONE-03)
      for (const z of store.zones) z.camera_ids = z.camera_ids.filter((x) => !ids.includes(x));
      zone.camera_ids = [...new Set<string>(ids)];
      for (const c of store.cameras) if (zone.camera_ids.includes(c.id)) c.zone_id = zone.id;
      changed.push('camera_ids');
    }
    zone.version += 1;
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'ZONE_UPDATED', `${zone.id}:${changed.join(',') || 'no-op'}`);
    store.broadcastSse('status.zone', { zone });
    return sendOk(res, { item: zone });
  });

  app.put('/api/v1/zones/:id/roi', requireAuth, requirePermission('roi:write'), requireFeature('ZONE-04'), (req: Request, res: Response) => {
    const zone = store.zones.find((z) => z.id === req.params.id);
    if (!zone) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy khu vực.', req.traceId);
    const polys = req.body?.roi_polygons;
    const okPoint = (p: unknown) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100);
    const valid = Array.isArray(polys) && polys.length <= 20 && polys.every(
      (g: { id?: unknown; points?: unknown }) => g && typeof g === 'object' && typeof g.id === 'string' && Array.isArray(g.points) && g.points.length >= 3 && g.points.every(okPoint)
    );
    if (!valid) return sendError(res, 400, 'INVALID_ROI', 'roi_polygons phải là danh sách vùng {id,label,points} với ít nhất 3 điểm [x,y] trong 0–100%.', req.traceId);
    zone.roi_polygons = polys;
    zone.version += 1;
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'ZONE_ROI_UPDATED', zone.id);
    return sendOk(res, { item: zone });
  });

  // Events (EVT-01, EVT-02)
  app.get('/api/v1/events', requireAuth, requirePermission('events:read'), requireFeature('EVT-01'), (req: Request, res: Response) => {
    return sendOk(res, paginate(store.events, req));
  });

  app.get('/api/v1/events/:id', requireAuth, requirePermission('events:read'), requireFeature('EVT-02'), (req: Request, res: Response) => {
    const evt = store.events.find((e) => e.id === req.params.id);
    if (!evt) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy sự kiện.', req.traceId);
    return sendOk(res, { item: evt });
  });

  // Tiêm tín hiệu giả lập cho kiểm thử / diễn tập (Hồ sơ 00 mục 9.1: dịch vụ vận hành thật không trả dữ liệu mô phỏng).
  // Chỉ vai trò có quyền events:simulate, không dùng ở PILOT, và mọi bản ghi sinh ra luôn gắn is_drill.
  app.post('/api/v1/events/simulate', requireAuth, requirePermission('events:simulate'), (req: Request, res: Response) => {
    if (store.featureStatus.environment === 'PILOT') {
      return sendError(res, 403, 'SIMULATION_DISABLED_IN_PILOT', 'Không được tiêm sự kiện mô phỏng ở môi trường vận hành thật (PILOT).', req.traceId);
    }
    const { camera_id, signals, low_image_quality, trigger_real_siren } = (req.body || {}) as {
      camera_id?: string;
      trigger_real_siren?: boolean;
      signals?: Array<{ type: SignalType; confidence: number; duration_sec?: number; self_recovered?: boolean; repeat_count?: number; high_speed?: boolean }>;
      low_image_quality?: boolean;
    };
    try {
      const result = store.triggerRiskEvent({
        camera_id: camera_id || 'cam-01',
        signals: signals && signals.length > 0 ? signals : [{ type: 'VID-04', confidence: 0.9, duration_sec: 4 }, { type: 'AUD-02', confidence: 0.86 }],
        low_image_quality,
        is_drill: true,
        trigger_real_siren: Boolean(trigger_real_siren),
        actor: req.currentUser!,
      });
      return sendOk(res, { ...result, simulated: true }, 201);
    } catch (e) {
      if (e instanceof RiskInputError) return sendError(res, e.status, e.code, e.message, req.traceId);
      throw e;
    }
  });

  // Alerts (ALT-01..11, VER-01..12)
  app.get('/api/v1/alerts', requireAuth, requirePermission('alerts:read'), requireFeature('ALT-01'), (req: Request, res: Response) => {
    // Đặc tả 7.10: cảnh báo thật luôn trước diễn tập. ALT-01: theo thời gian VÀ mức ưu tiên:
    // chưa đóng trước đã đóng, Mức 1 trước Mức 4, mới trước cũ.
    const sorted = [...store.alerts].sort((a, b) => {
      const drillDiff = Number(Boolean(a.is_drill)) - Number(Boolean(b.is_drill));
      if (drillDiff !== 0) return drillDiff;
      const closedDiff = Number(a.state === 'CLOSED') - Number(b.state === 'CLOSED');
      if (closedDiff !== 0) return closedDiff;
      if (a.level !== b.level) return a.level - b.level;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });
    return sendOk(res, paginate(sorted, req));
  });

  app.get('/api/v1/alerts/:id', requireAuth, requirePermission('alerts:read'), requireFeature('ALT-02'), (req: Request, res: Response) => {
    const alert = store.alerts.find((a) => a.id === req.params.id);
    if (!alert) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy cảnh báo.', req.traceId);
    return sendOk(res, { item: alert });
  });

  app.get('/api/v1/alerts/:id/notifications', requireAuth, requirePermission('alerts:read'), requireFeature('ALT-10'), (req: Request, res: Response) => {
    const alert = store.alerts.find((a) => a.id === req.params.id);
    if (!alert) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy cảnh báo.', req.traceId);
    return sendOk(res, {
      alert_id: alert.id,
      items: alert.actions,
      attempts: store.notificationAttempts.filter((n) => n.alert_id === alert.id),
      outbox: store.outbox.filter((o) => o.alert_id === alert.id),
    });
  });

  app.post('/api/v1/alerts/:id/escalate', requireAuth, requirePermission('alerts:ack'), requireFeature('ALT-06'), (req: Request, res: Response) => {
    const alert = store.alerts.find((a) => a.id === req.params.id);
    if (!alert) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy cảnh báo.', req.traceId);
    if (alert.state !== 'NOTIFIED' && alert.state !== 'ESCALATED') {
      return sendError(res, 409, 'INVALID_STATE', 'Chỉ leo thang được cảnh báo đang chờ tiếp nhận (NOTIFIED hoặc ESCALATED).', req.traceId);
    }
    store.advanceEscalation(alert, alert.escalation_step_index + 1);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'ALERT_ESCALATED_MANUAL', alert.id);
    return sendOk(res, { item: alert });
  });

  app.post('/api/v1/alerts/:id/ack', requireAuth, requirePermission('alerts:ack'), requireFeature('ALT-04'), requireIdempotency, (req: Request, res: Response) => {
    const alert = store.alerts.find((a) => a.id === req.params.id);
    if (!alert) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy cảnh báo.', req.traceId);
    // Máy trạng thái (Đặc tả 4.3): chỉ NOTIFIED, ESCALATED, ESCALATION_EXHAUSTED mới chuyển sang ACKNOWLEDGED
    if (alert.state === 'CLOSED') return sendError(res, 409, 'ALREADY_CLOSED', 'Cảnh báo đã đóng.', req.traceId);
    if (alert.state === 'SNOOZED') return sendError(res, 409, 'ALERT_SNOOZED', 'Cảnh báo đang tạm hoãn; chờ hết hạn hoặc mở xác minh.', req.traceId);
    if (!['NOTIFIED', 'ESCALATED', 'ESCALATION_EXHAUSTED', 'NEW'].includes(alert.state)) {
      return sendError(res, 409, 'ALREADY_ACKNOWLEDGED', `Cảnh báo đã được tiếp nhận (trạng thái ${alert.state}).`, req.traceId, { acknowledged_by: alert.acknowledged_by });
    }
    const nowIso = formatVnIso();
    alert.state = 'ACKNOWLEDGED';
    alert.acknowledged_by = req.currentUser!.id;
    alert.acknowledged_at = nowIso;
    alert.assigned_to = req.currentUser!.full_name;
    alert.version += 1;
    alert.updated_at = nowIso;
    pushAlertLog(alert, 'ACKNOWLEDGED', req.currentUser!, 'Đã tiếp nhận xử lý một chạm');
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'ALERT_ACK', alert.id);
    store.broadcastSse('alert.updated', { alert });
    return sendOk(res, { item: alert });
  });

  app.post('/api/v1/alerts/:id/verifying', requireAuth, requirePermission('alerts:verify'), requireFeature('VER-01'), (req: Request, res: Response) => {
    const alert = store.alerts.find((a) => a.id === req.params.id);
    if (!alert) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy cảnh báo.', req.traceId);
    if (['VERIFIED', 'CASE_LINKED', 'CLOSED'].includes(alert.state)) {
      return sendError(res, 409, 'INVALID_STATE', `Cảnh báo đang ở trạng thái ${alert.state}, không thể mở xác minh.`, req.traceId);
    }
    const nowIso = formatVnIso();
    if (alert.state !== 'ACKNOWLEDGED' && alert.state !== 'VERIFYING') {
      // Mở xác minh khi chưa tiếp nhận: ghi nhận tiếp nhận ngầm theo đúng người mở (NOTIFIED → ACKNOWLEDGED → VERIFYING)
      alert.acknowledged_by = alert.acknowledged_by ?? req.currentUser!.id;
      alert.acknowledged_at = alert.acknowledged_at ?? nowIso;
      alert.snoozed_until = null;
      alert.snooze_reason = null;
      pushAlertLog(alert, 'ACKNOWLEDGED', req.currentUser!, 'Tiếp nhận ngầm khi mở màn hình xác minh');
    }
    if (alert.state !== 'VERIFYING') {
      alert.state = 'VERIFYING';
      alert.updated_at = nowIso;
      alert.version += 1;
      store.broadcastSse('alert.updated', { alert });
    }
    return sendOk(res, { item: alert });
  });

  app.post('/api/v1/alerts/:id/snooze', requireAuth, requirePermission('alerts:snooze'), requireFeature('ALT-09'), requireIdempotency, (req: Request, res: Response) => {
    const alert = store.alerts.find((a) => a.id === req.params.id);
    if (!alert) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy cảnh báo.', req.traceId);
    if (alert.level === 1) {
      return sendError(res, 400, 'LEVEL_1_CANNOT_SNOOZE', 'Cảnh báo Mức 1 (Khẩn cấp) không được phép tạm hoãn.', req.traceId);
    }
    if (alert.state !== 'NOTIFIED') {
      return sendError(res, 409, 'INVALID_STATE', `Chỉ tạm hoãn được cảnh báo đang chờ tiếp nhận (NOTIFIED); hiện là ${alert.state}.`, req.traceId);
    }
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 3) {
      return sendError(res, 400, 'SNOOZE_REASON_REQUIRED', 'Tạm hoãn cảnh báo bắt buộc phải ghi lý do.', req.traceId);
    }
    const rawMinutes = Number(req.body?.minutes ?? 5);
    if (!Number.isFinite(rawMinutes)) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Số phút tạm hoãn phải là số.', req.traceId);
    }
    const minutes = Math.min(Math.max(Math.round(rawMinutes), 1), 60); // tối đa 60 phút (Đặc tả 6.5, KĐ)
    alert.state = 'SNOOZED';
    alert.snoozed_until = formatVnIso(new Date(Date.now() + minutes * 60 * 1000));
    alert.snooze_reason = reason;
    alert.version += 1;
    alert.updated_at = formatVnIso();
    pushAlertLog(alert, 'SNOOZED', req.currentUser!, `Tạm hoãn ${minutes} phút — Lý do: ${reason}`);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'ALERT_SNOOZED', `${alert.id}:${minutes}m`);
    store.broadcastSse('alert.updated', { alert });
    return sendOk(res, { item: alert });
  });

  app.post('/api/v1/alerts/:id/verify', requireAuth, requirePermission('alerts:verify'), requireFeature('VER-05'), requireIdempotency, (req: Request, res: Response) => {
    const alert = store.alerts.find((a) => a.id === req.params.id);
    if (!alert) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy cảnh báo.', req.traceId);
    const { verify_result, reason_code, note, evidence_unavailable, evidence_unavailable_reason, follow_up_action } = (req.body || {}) as {
      verify_result?: VerifyResult;
      reason_code?: string;
      note?: string;
      evidence_unavailable?: boolean;
      evidence_unavailable_reason?: string;
      follow_up_action?: 'CREATE_CASE' | 'CLOSE_WITH_NOTE';
    };
    if (!verify_result) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Cần chọn kết quả xác minh.', req.traceId);
    }
    if (!VERIFY_RESULTS.includes(verify_result)) {
      return sendError(res, 400, 'INVALID_VERIFY_RESULT', 'Kết quả xác minh không hợp lệ.', req.traceId);
    }
    // Không xác minh lại cảnh báo đã đóng hoặc đã gắn vụ việc (xác minh chỉ thêm, sửa sai bằng bản bổ chính khi còn mở)
    if (alert.state === 'CLOSED' || alert.state === 'CASE_LINKED') {
      return sendError(res, 409, 'INVALID_STATE', `Cảnh báo đã ${alert.state === 'CLOSED' ? 'đóng' : 'gắn vụ việc'}, không thể xác minh lại.`, req.traceId);
    }
    const cleanUnavailableReason = String(evidence_unavailable_reason ?? '').trim();
    const canBypassForUnavailable = Boolean(evidence_unavailable) && cleanUnavailableReason.length >= 5;
    const evtRef = store.events.find((e) => e.id === alert.event_id);
    const viewedByVerifier = alert.kind === 'TECHNICAL' || (evtRef?.evidence_id
      ? store.evidenceAccessLogs.some((l) => l.evidence_id === evtRef.evidence_id && l.actor_id === req.currentUser!.id && (l.action === 'VIEW_STREAM' || l.action === 'VIEW_SNAPSHOT'))
      : false);
    if ((verify_result === 'CONFIRMED' || verify_result === 'FALSE_POSITIVE') && !viewedByVerifier && !canBypassForUnavailable) {
      return sendError(
        res,
        400,
        'EVIDENCE_NOT_VIEWED',
        'Chính người xác minh phải mở xem bằng chứng trước khi chọn CONFIRMED hoặc FALSE_POSITIVE (hoặc ghi rõ lý do clip không khả dụng).',
        req.traceId
      );
    }
    const cleanReasonCode = String(reason_code ?? '').trim();
    const allowedCodes = reasonCodesFor(verify_result);
    if (verify_result === 'FALSE_POSITIVE' && !cleanReasonCode) {
      return sendError(res, 400, 'REASON_CODE_REQUIRED', 'Kết quả Báo nhầm (FALSE_POSITIVE) bắt buộc phải chọn mã lý do (Phụ lục A).', req.traceId);
    }
    if (cleanReasonCode && !allowedCodes.includes(cleanReasonCode)) {
      return sendError(res, 400, 'INVALID_REASON_CODE', `Mã lý do ${cleanReasonCode} không thuộc danh mục Phụ lục A cho kết quả ${verify_result}.`, req.traceId);
    }
    const cleanNote = String(note ?? '').trim();
    if (cleanReasonCode === 'FP-15' && cleanNote.length < 3) {
      return sendError(res, 400, 'NOTE_REQUIRED', 'Mã lý do FP-15 (Khác) bắt buộc phải nhập ghi chú chi tiết.', req.traceId);
    }

    const nowIso = formatVnIso();
    const defaults: Record<string, string> = { CONFIRMED: 'CF-01', DUPLICATE: 'DP-01', NEED_ONSITE_CHECK: 'IN-04', INCONCLUSIVE: 'IN-02' };
    const finalReasonCode = cleanReasonCode || defaults[verify_result] || '';
    // Xác minh ngầm các bước trước nếu chưa có (NOTIFIED → ACKNOWLEDGED → VERIFYING)
    if (!alert.acknowledged_by) {
      alert.acknowledged_by = req.currentUser!.id;
      alert.acknowledged_at = nowIso;
      pushAlertLog(alert, 'ACKNOWLEDGED', req.currentUser!, 'Tiếp nhận ngầm khi ghi kết quả xác minh');
    }
    alert.verifications = [
      ...(alert.verifications || []),
      {
        id: crypto.randomUUID(),
        verify_result,
        reason_code: finalReasonCode,
        note: cleanNote,
        evidence_unavailable: Boolean(evidence_unavailable),
        evidence_unavailable_reason: canBypassForUnavailable ? cleanUnavailableReason : null,
        verifier_id: req.currentUser!.id,
        verifier_name: req.currentUser!.full_name,
        verifier_role: req.currentUser!.role,
        created_at: nowIso,
      },
    ];
    alert.verify_result = verify_result;
    alert.reason_code = finalReasonCode;
    alert.evidence_viewed = alert.evidence_viewed || viewedByVerifier;
    alert.snoozed_until = null;
    alert.snooze_reason = null;
    if (verify_result === 'FALSE_POSITIVE' || verify_result === 'DUPLICATE') {
      alert.state = 'CLOSED';
    } else if (verify_result === 'INCONCLUSIVE' && follow_up_action === 'CLOSE_WITH_NOTE') {
      alert.state = 'CLOSED';
    } else {
      alert.state = 'VERIFIED';
    }
    alert.version += 1;
    alert.updated_at = nowIso;
    pushAlertLog(alert, `VERIFIED_${verify_result}`, req.currentUser!,
      cleanNote || `Kết quả xác minh: ${verify_result} (${finalReasonCode})${canBypassForUnavailable ? ` [Clip không khả dụng: ${cleanUnavailableReason}]` : ''}`);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'ALERT_VERIFIED', `${alert.id}:${verify_result}:${finalReasonCode}`);

    // Hệ quả theo Đặc tả 4.3: CONFIRMED tạo/cập nhật vụ việc; INCONCLUSIVE + theo dõi tạo vụ việc OPEN;
    // NEED_ONSITE_CHECK tạo nhiệm vụ kiểm tra hiện trường gắn vào cảnh báo.
    let caseInfo: { item: { id: string }; created: boolean } | null = null;
    if (verify_result === 'CONFIRMED' || (verify_result === 'INCONCLUSIVE' && follow_up_action === 'CREATE_CASE')) {
      if (alert.kind === 'SAFETY') caseInfo = ensureCaseForAlert(alert, req.currentUser!);
    } else if (verify_result === 'NEED_ONSITE_CHECK') {
      alert.onsite_check_required = true;
      pushAlertLog(alert, 'ONSITE_CHECK_REQUESTED', req.currentUser!, 'Nhiệm vụ kiểm tra hiện trường: kết quả kiểm tra quyết định tạo vụ việc hay đóng cảnh báo.');
    }
    if (evtRef) store.applyEvidenceRetentionForVerification(evtRef.id, verify_result);
    store.broadcastSse('alert.updated', { alert });
    return sendOk(res, { item: alert, case_id: caseInfo?.item.id ?? alert.case_id ?? null });
  });

  app.post('/api/v1/alerts/:id/actions', requireAuth, requirePermission('alerts:action'), requireFeature('VER-07'), requireIdempotency, (req: Request, res: Response) => {
    const alert = store.alerts.find((a) => a.id === req.params.id);
    if (!alert) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy cảnh báo.', req.traceId);
    const { action, note, assigned_to } = (req.body || {}) as { action?: string; note?: string; assigned_to?: string };
    if (alert.state === 'CLOSED') return sendError(res, 409, 'ALREADY_CLOSED', 'Cảnh báo đã đóng.', req.traceId);
    if (assigned_to) {
      // VER-08: chỉ chuyển cho tài khoản có thật (khớp mã hoặc họ tên), không nhập tự do
      const target = store.users.find((u) => u.active && (u.id === assigned_to || u.full_name === assigned_to));
      if (!target) return sendError(res, 400, 'ASSIGNEE_NOT_FOUND', 'Người xử lý phải là tài khoản có thật trong hệ thống.', req.traceId);
      alert.assigned_to = target.full_name;
    }
    alert.version += 1;
    alert.updated_at = formatVnIso();
    pushAlertLog(alert, action || 'FIELD_ACTION', req.currentUser!, note || 'Ghi nhận hành động xử lý');
    store.broadcastSse('alert.updated', { alert });
    return sendOk(res, { item: alert });
  });

  // Evidence (VER-02, 03, EVD-01..05)
  app.get('/api/v1/evidence/:id/stream', requireAuth, requirePermission('evidence:read'), requireFeature('VER-02'), (req: Request, res: Response) => {
    const evd = store.evidence.find((e) => e.id === req.params.id);
    if (!evd) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy bằng chứng.', req.traceId);
    // Hết thời hạn lưu thì không còn xem được, dù tác vụ xóa chưa chạy (Đặc tả 8.2)
    if (new Date(evd.expires_at).getTime() <= Date.now()) {
      return sendError(res, 410, 'EVIDENCE_EXPIRED', 'Bằng chứng đã hết thời hạn lưu.', req.traceId);
    }
    const evtRef = store.events.find((e) => e.id === evd.event_id);
    // Phạm vi G của người đánh giá (R3): chỉ clip SHADOW để gán nhãn, không xem clip của cảnh báo thật (Đặc tả 9.2)
    if (req.currentUser!.role === 'R3' && !(evtRef && evtRef.signal_mode === 'SHADOW' && !evtRef.is_drill)) {
      return sendError(res, 403, 'SCOPE_FORBIDDEN', 'Người đánh giá chỉ được xem clip SHADOW trong phạm vi gán nhãn.', req.traceId);
    }
    const watermark = `${req.currentUser!.full_name} · ${formatVnIso()}`;
    store.evidenceAccessLogs.unshift({
      id: crypto.randomUUID(),
      evidence_id: evd.id,
      actor_id: req.currentUser!.id,
      actor_name: req.currentUser!.full_name,
      action: 'VIEW_STREAM',
      watermark_text: watermark,
      created_at: formatVnIso(),
    });
    // Cờ tham khảo trên cảnh báo; điều kiện xác minh dùng nhật ký truy cập theo từng người (xem /verify)
    if (hasPermission(req.currentUser!.role, 'alerts:verify')) {
      for (const alt of store.alerts) if (alt.event_id === evd.event_id) alt.evidence_viewed = true;
    }
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'EVIDENCE_VIEWED', evd.id, evd.sha256_hash);
    return sendOk(res, {
      item: evd,
      watermark_text: watermark,
      clip_status: evd.clip_status ?? 'NONE',
      clip_url: evd.clip_file ? `/api/v1/evidence/${evd.id}/clip.mp4` : null,
    });
  });

  /** Kiểm tra chung khi truy cập tệp bằng chứng: quyền, hết hạn, phạm vi R3 */
  const evidenceGuard = (req: Request, res: Response) => {
    const evd = store.evidence.find((e) => e.id === req.params.id);
    if (!evd) { sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy bằng chứng.', req.traceId); return null; }
    if (new Date(evd.expires_at).getTime() <= Date.now()) { sendError(res, 410, 'EVIDENCE_EXPIRED', 'Bằng chứng đã hết thời hạn lưu.', req.traceId); return null; }
    const evtRef = store.events.find((e) => e.id === evd.event_id);
    if (req.currentUser!.role === 'R3' && !(evtRef && evtRef.signal_mode === 'SHADOW' && !evtRef.is_drill)) {
      sendError(res, 403, 'SCOPE_FORBIDDEN', 'Người đánh giá chỉ được xem clip SHADOW trong phạm vi gán nhãn.', req.traceId);
      return null;
    }
    return evd;
  };
  const logEvidenceAccess = (req: Request, evdId: string, action: 'VIEW_STREAM' | 'VIEW_SNAPSHOT') => {
    store.evidenceAccessLogs.unshift({
      id: crypto.randomUUID(), evidence_id: evdId, actor_id: req.currentUser!.id, actor_name: req.currentUser!.full_name,
      action, watermark_text: `${req.currentUser!.full_name} · ${formatVnIso()}`, created_at: formatVnIso(),
    });
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, action === 'VIEW_SNAPSHOT' ? 'EVIDENCE_SNAPSHOT_VIEWED' : 'EVIDENCE_CLIP_VIEWED', evdId);
  };

  app.get('/api/v1/evidence/:id/snapshot.jpg', requireAuth, requirePermission('evidence:read'), requireFeature('VER-03'), (req: Request, res: Response) => {
    const evd = evidenceGuard(req, res);
    if (!evd) return;
    if (!evd.snapshot_file || !fs.existsSync(evd.snapshot_file)) return sendError(res, 404, 'NO_SNAPSHOT', 'Bằng chứng này chưa có ảnh chụp thật.', req.traceId);
    logEvidenceAccess(req, evd.id, 'VIEW_SNAPSHOT');
    res.setHeader('Content-Type', 'image/jpeg');
    res.sendFile(path.resolve(evd.snapshot_file));
  });

  // Clip xem trong ứng dụng: ghi hình mờ động đúng người xem vào chính video (lưu đệm tạm 10 phút)
  const wmDir = path.join(os.tmpdir(), 'schoolwatch-wm');
  const serveWatermarked = async (req: Request, res: Response, evd: (typeof store.evidence)[number], disposition: 'inline' | 'attachment') => {
    if (!evd.clip_file || !fs.existsSync(evd.clip_file)) return sendError(res, 404, 'NO_CLIP', `Chưa có clip thật (trạng thái: ${evd.clip_status ?? 'NONE'}).`, req.traceId);
    fs.mkdirSync(wmDir, { recursive: true });
    for (const f of fs.readdirSync(wmDir)) { // dọn tệp quá 10 phút
      const full = path.join(wmDir, f);
      if (Date.now() - fs.statSync(full).mtimeMs > 600_000) fs.rmSync(full, { force: true });
    }
    const dest = path.join(wmDir, `${evd.id}-${req.currentUser!.id}-${disposition}.mp4`);
    const text = `${req.currentUser!.full_name} · ${formatVnIso()} · ${evd.id}`;
    if (!(fs.existsSync(dest) && disposition === 'inline')) {
      const ok = await burnWatermark(evd.clip_file, dest, text);
      if (!ok) return sendError(res, 503, 'WATERMARK_UNAVAILABLE', 'Không ghi được hình mờ (thiếu phông chữ hoặc ffmpeg lỗi). Đặt WATERMARK_FONT tới tệp .ttf.', req.traceId);
    }
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `${disposition}; filename="${evd.id}.mp4"`);
    res.sendFile(dest, (err) => { if (disposition === 'attachment') fs.rmSync(dest, { force: true }); void err; });
  };

  app.get('/api/v1/evidence/:id/clip.mp4', requireAuth, requirePermission('evidence:read'), requireFeature('VER-02'), async (req: Request, res: Response) => {
    const evd = evidenceGuard(req, res);
    if (!evd) return;
    logEvidenceAccess(req, evd.id, 'VIEW_STREAM');
    await serveWatermarked(req, res, evd, 'inline');
  });

  app.get('/api/v1/evidence/:id/access-log', requireAuth, requirePermission('evidence:access_log'), requireFeature('EVD-03'), (req: Request, res: Response) => {
    const items = store.evidenceAccessLogs.filter((l) => l.evidence_id === req.params.id);
    return sendOk(res, { evidence_id: req.params.id, items });
  });

  app.post('/api/v1/evidence/:id/download-requests', requireAuth, requirePermission('evidence:request_download'), requireFeature('EVD-05'), (req: Request, res: Response) => {
    const evd = store.evidence.find((e) => e.id === req.params.id);
    if (!evd) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy bằng chứng.', req.traceId);
    if (new Date(evd.expires_at).getTime() <= Date.now()) {
      return sendError(res, 410, 'EVIDENCE_EXPIRED', 'Bằng chứng đã hết thời hạn lưu.', req.traceId);
    }
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 5) {
      return sendError(res, 400, 'REASON_REQUIRED', 'Yêu cầu tải clip bắt buộc có lý do (tối thiểu 5 ký tự).', req.traceId);
    }
    const approval = store.createTypeDApproval({
      operation_type: 'EVIDENCE_DOWNLOAD',
      target_id: evd.id,
      summary_vi: `Yêu cầu tải clip bằng chứng ${evd.id} (SHA-256: ${evd.sha256_hash.slice(0, 12)}…) — Lý do: ${reason}`,
      payload: { evidence_id: evd.id, reason },
      requester: req.currentUser!,
    });
    store.evidenceAccessLogs.unshift({
      id: crypto.randomUUID(), evidence_id: evd.id, actor_id: req.currentUser!.id, actor_name: req.currentUser!.full_name,
      action: 'REQUEST_DOWNLOAD', watermark_text: `${req.currentUser!.full_name} · ${formatVnIso()}`, created_at: formatVnIso(),
    });
    return sendOk(res, { requires_two_person_approval: true, approval }, 202);
  });

  // Tải bằng chứng sau khi được duyệt hai người: liên kết có chữ ký, hết hạn ngắn, dùng một lần, chỉ người yêu cầu (Đặc tả 3.9)
  app.get('/api/v1/evidence/:id/download', requireAuth, requirePermission('evidence:request_download'), requireFeature('EVD-05'), (req: Request, res: Response) => {
    const evd = store.evidence.find((e) => e.id === req.params.id);
    if (!evd) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy bằng chứng.', req.traceId);
    const chk = store.consumeDownloadToken(evd.id, String(req.query.token ?? ''), req.currentUser!.id);
    if (!chk.ok) return sendError(res, chk.status, chk.code, chk.message, req.traceId);
    const watermark = `${req.currentUser!.full_name} · ${formatVnIso()}`;
    store.evidenceAccessLogs.unshift({
      id: crypto.randomUUID(), evidence_id: evd.id, actor_id: req.currentUser!.id, actor_name: req.currentUser!.full_name,
      action: 'DOWNLOAD_SIGNED', watermark_text: watermark, created_at: formatVnIso(),
    });
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'EVIDENCE_DOWNLOADED', evd.id, evd.sha256_hash);
    if (req.query.format === 'file') return void serveWatermarked(req, res, evd, 'attachment');
    return sendOk(res, { item: evd, watermark_text: watermark, sha256_hash: evd.sha256_hash });
  });

  // Two-person approval box (Type D operations)
  app.get('/api/v1/approvals', requireAuth, requirePermission('approvals:read'), (req: Request, res: Response) => {
    // Người yêu cầu chỉ xem yêu cầu của mình; vai trò có quyền duyệt xem toàn bộ hộp việc
    const seesAll = hasPermission(req.currentUser!.role, 'approvals:decide');
    const items = seesAll ? store.approvals : store.approvals.filter((a) => a.requester_id === req.currentUser!.id);
    return sendOk(res, { items });
  });

  app.post('/api/v1/approvals/:id/decision', requireAuth, requirePermission('approvals:decide'), requireIdempotency, (req: Request, res: Response) => {
    const approved = Boolean(req.body?.approved);
    const note = String(req.body?.note ?? (approved ? 'Đã phê duyệt' : 'Từ chối'));
    const result = store.decideApproval(req.params.id, req.currentUser!, approved, note);
    if (!result.ok) {
      return sendError(res, result.status, result.code, result.message, req.traceId);
    }
    return sendOk(res, { item: result.approval });
  });

  // Cases (CASE-01..12)
  app.get('/api/v1/cases', requireAuth, requirePermission('cases:read'), requireFeature('CASE-02'), (req: Request, res: Response) => {
    return sendOk(res, paginate(store.cases, req));
  });

  app.post('/api/v1/cases', requireAuth, requirePermission('cases:create'), requireFeature('CASE-01'), (req: Request, res: Response) => {
    const { title, zone_id, alert_id, event_id } = (req.body || {}) as { title?: string; zone_id?: string; alert_id?: string; event_id?: string };
    if (alert_id) {
      // Vụ việc từ cảnh báo: chỉ cảnh báo ĐÃ xác minh mới được gắn (VERIFIED → CASE_LINKED); mỗi cảnh báo tối đa một vụ việc
      const alt = store.alerts.find((a) => a.id === alert_id);
      if (!alt) return sendError(res, 404, 'ALERT_NOT_FOUND', 'Không tìm thấy cảnh báo.', req.traceId);
      if (alt.case_id) {
        const existing = store.cases.find((c) => c.id === alt.case_id);
        if (existing) return sendOk(res, { item: existing, existing: true }, 200);
      }
      if (alt.state !== 'VERIFIED' || !['CONFIRMED', 'INCONCLUSIVE', 'NEED_ONSITE_CHECK'].includes(String(alt.verify_result))) {
        return sendError(res, 409, 'ALERT_NOT_VERIFIED', 'Chỉ tạo vụ việc từ cảnh báo đã xác minh cần xử lý (CONFIRMED, hoặc INCONCLUSIVE/NEED_ONSITE_CHECK cần theo dõi).', req.traceId);
      }
      const made = ensureCaseForAlert(alt, req.currentUser!, title);
      return sendOk(res, { item: made.item }, 201);
    }
    if (typeof title !== 'string' || !title.trim()) return sendError(res, 400, 'VALIDATION_ERROR', 'Cần nhập tiêu đề vụ việc.', req.traceId);
    const zoneId = zone_id || store.zones[0]?.id;
    if (!zoneId || !store.zones.some((z) => z.id === zoneId)) return sendError(res, 400, 'ZONE_NOT_FOUND', 'Khu vực không tồn tại.', req.traceId);
    if (event_id && !store.events.some((e) => e.id === event_id)) return sendError(res, 404, 'EVENT_NOT_FOUND', 'Không tìm thấy sự kiện.', req.traceId);
    const nowIso = formatVnIso();
    const newCase = {
      id: `case-${crypto.randomUUID().slice(0, 6)}`,
      title: title.trim(),
      state: 'OPEN' as const,
      zone_id: zoneId,
      assignee_id: req.currentUser!.id,
      assignee_name: req.currentUser!.full_name,
      linked_alert_ids: [] as string[],
      linked_event_ids: event_id ? [event_id] : [],
      final_outcome: null,
      is_manual_report: false,
      entries: [{ id: crypto.randomUUID(), author_id: req.currentUser!.id, author_name: req.currentUser!.full_name, content: 'Khởi tạo hồ sơ vụ việc.', created_at: nowIso }],
      version: 1,
      created_at: nowIso,
      updated_at: nowIso,
    };
    store.cases.unshift(newCase);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'CASE_CREATED', newCase.id);
    return sendOk(res, { item: newCase }, 201);
  });

  app.get('/api/v1/cases/:id', requireAuth, requirePermission('cases:read'), requireFeature('CASE-03'), (req: Request, res: Response) => {
    const c = store.cases.find((item) => item.id === req.params.id);
    if (!c) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy vụ việc.', req.traceId);
    return sendOk(res, { item: c });
  });

  app.patch('/api/v1/cases/:id', requireAuth, requirePermission('cases:write'), requireFeature('CASE-06'), (req: Request, res: Response) => {
    const c = store.cases.find((item) => item.id === req.params.id);
    if (!c) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy vụ việc.', req.traceId);
    if (req.body?.assignee_id) {
      const targetUser = store.users.find((u) => u.id === req.body.assignee_id && u.active);
      if (!targetUser) return sendError(res, 404, 'ASSIGNEE_NOT_FOUND', 'Người phụ trách phải là tài khoản có thật trong hệ thống.', req.traceId);
      c.assignee_id = targetUser.id;
      c.assignee_name = targetUser.full_name;
      store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'CASE_ASSIGNED', `${c.id}:${targetUser.id}`);
    }
    c.version += 1;
    c.updated_at = formatVnIso();
    return sendOk(res, { item: c });
  });

  app.post('/api/v1/cases/:id/entries', requireAuth, requirePermission('cases:write'), requireFeature('CASE-05'), (req: Request, res: Response) => {
    const c = store.cases.find((item) => item.id === req.params.id);
    if (!c) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy vụ việc.', req.traceId);
    const content = String(req.body?.content ?? '').trim();
    if (!content) return sendError(res, 400, 'VALIDATION_ERROR', 'Nội dung diễn biến không được trống.', req.traceId);
    // Append-only entry
    c.entries.push({
      id: crypto.randomUUID(),
      author_id: req.currentUser!.id,
      author_name: req.currentUser!.full_name,
      content,
      created_at: formatVnIso(),
    });
    c.version += 1;
    c.updated_at = formatVnIso();
    return sendOk(res, { item: c }, 201);
  });

  app.post('/api/v1/cases/:id/events', requireAuth, requirePermission('cases:write'), requireFeature('CASE-04'), (req: Request, res: Response) => {
    const c = store.cases.find((item) => item.id === req.params.id);
    if (!c) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy vụ việc.', req.traceId);
    const { event_id, alert_id } = req.body as { event_id?: string; alert_id?: string };
    if (!event_id && !alert_id) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Cần cung cấp mã sự kiện hoặc mã cảnh báo để liên kết.', req.traceId);
    }
    if (c.state === 'CLOSED' || c.state === 'CANCELLED') {
      return sendError(res, 409, 'CASE_NOT_OPEN', 'Không liên kết thêm vào vụ việc đã đóng hoặc đã hủy.', req.traceId);
    }
    if (event_id && !store.events.some((e) => e.id === event_id)) {
      return sendError(res, 404, 'EVENT_NOT_FOUND', 'Không tìm thấy sự kiện.', req.traceId);
    }
    const altToLink = alert_id ? store.alerts.find((a) => a.id === alert_id) : undefined;
    if (alert_id && !altToLink) return sendError(res, 404, 'ALERT_NOT_FOUND', 'Không tìm thấy cảnh báo.', req.traceId);
    if (altToLink && altToLink.state !== 'VERIFIED' && altToLink.case_id !== c.id) {
      return sendError(res, 409, 'ALERT_NOT_VERIFIED', 'Chỉ liên kết cảnh báo đã xác minh vào vụ việc.', req.traceId);
    }
    if (event_id && !c.linked_event_ids.includes(event_id)) {
      c.linked_event_ids.push(event_id);
    }
    if (altToLink) {
      if (!c.linked_alert_ids.includes(altToLink.id)) c.linked_alert_ids.push(altToLink.id);
      if (!c.linked_event_ids.includes(altToLink.event_id)) c.linked_event_ids.push(altToLink.event_id);
      altToLink.case_id = c.id;
      if (altToLink.state === 'VERIFIED') altToLink.state = 'CASE_LINKED';
    }
    c.entries.push({
      id: crypto.randomUUID(),
      author_id: req.currentUser!.id,
      author_name: req.currentUser!.full_name,
      content: `Liên kết thủ công ${event_id ? `sự kiện ${event_id}` : ''}${alert_id ? ` cảnh báo ${alert_id}` : ''} vào vụ việc (CASE-04).`,
      created_at: formatVnIso(),
    });
    c.version += 1;
    c.updated_at = formatVnIso();
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'CASE_LINK_EVENT', `${c.id}:${event_id || alert_id}`);
    return sendOk(res, { item: c });
  });

  app.post('/api/v1/cases/:id/transition', requireAuth, requirePermission('cases:write'), requireFeature('CASE-08'), requireIdempotency, (req: Request, res: Response) => {
    const c = store.cases.find((item) => item.id === req.params.id);
    if (!c) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy vụ việc.', req.traceId);
    const { target_state, final_outcome, reason } = req.body as { target_state?: CaseState; final_outcome?: string; reason?: string };
    if (!target_state) return sendError(res, 400, 'VALIDATION_ERROR', 'Thiếu trạng thái đích.', req.traceId);

    // Spec §4.3 strict 6-state case workflow transitions
    const allowedCaseTransitions: Record<CaseState, CaseState[]> = {
      OPEN: ['IN_PROGRESS', 'CANCELLED'],
      IN_PROGRESS: ['WAITING', 'CLOSED'],
      WAITING: ['IN_PROGRESS', 'CLOSED'],
      CLOSED: ['REOPENED'],
      REOPENED: ['IN_PROGRESS'],
      CANCELLED: [],
    };
    if (!allowedCaseTransitions[c.state].includes(target_state)) {
      return sendError(
        res,
        409,
        'INVALID_CASE_TRANSITION',
        `Không thể chuyển vụ việc từ trạng thái ${c.state} sang ${target_state} theo quy trình 6 trạng thái.`,
        req.traceId
      );
    }

    if (target_state === 'REOPENED' && !hasPermission(req.currentUser!.role, 'cases:reopen')) {
      return sendError(res, 403, 'FORBIDDEN', 'Chỉ Quản lý nhà trường (R5) mới có quyền mở lại vụ việc đã đóng.', req.traceId);
    }
    if ((target_state === 'CANCELLED' || target_state === 'REOPENED') && (!reason || reason.trim().length < 3)) {
      return sendError(res, 400, 'REASON_REQUIRED', `Chuyển trạng thái sang ${target_state} bắt buộc phải ghi lý do rõ ràng.`, req.traceId);
    }
    if (target_state === 'CLOSED' && (!final_outcome || final_outcome.trim().length < 3)) {
      return sendError(res, 400, 'FINAL_OUTCOME_REQUIRED', 'Đóng vụ việc bắt buộc phải ghi kết quả xử lý cuối cùng.', req.traceId);
    }

    c.state = target_state;
    if (final_outcome) c.final_outcome = final_outcome;
    c.entries.push({
      id: crypto.randomUUID(),
      author_id: req.currentUser!.id,
      author_name: req.currentUser!.full_name,
      content: `Chuyển trạng thái vụ việc sang ${target_state}${final_outcome ? ` (${final_outcome})` : ''}${reason ? ` — Lý do: ${reason}` : ''}.`,
      created_at: formatVnIso(),
    });
    c.version += 1;
    c.updated_at = formatVnIso();
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'CASE_TRANSITION', `${c.id}:${target_state}`);
    // Đóng/hủy vụ việc: cảnh báo liên kết được đóng; clip giữ thêm theo chính sách (Đặc tả 4.3, 8.2)
    if (target_state === 'CLOSED' || target_state === 'CANCELLED') store.onCaseClosed(c);
    return sendOk(res, { item: c });
  });

  app.post('/api/v1/manual-reports', requireAuth, requirePermission('manual_report:create'), requireFeature('CASE-12'), (req: Request, res: Response) => {
    const { title, zone_id, description } = (req.body || {}) as { title?: string; zone_id?: string; description?: string };
    if (!title || !description) return sendError(res, 400, 'VALIDATION_ERROR', 'Cần nhập tiêu đề và mô tả sự việc.', req.traceId);
    const zoneIdForReport = zone_id || store.zones[0]?.id;
    if (!zoneIdForReport || !store.zones.some((z) => z.id === zoneIdForReport)) {
      return sendError(res, 400, 'ZONE_NOT_FOUND', 'Khu vực không tồn tại.', req.traceId);
    }
    const c = {
      id: `case-${crypto.randomUUID().slice(0, 6)}`,
      title,
      state: 'OPEN' as const,
      zone_id: zoneIdForReport,
      assignee_id: null,
      assignee_name: 'Chưa phân công',
      linked_alert_ids: [],
      linked_event_ids: [],
      final_outcome: null,
      is_manual_report: true,
      entries: [
        {
          id: crypto.randomUUID(),
          author_id: req.currentUser!.id,
          author_name: req.currentUser!.full_name,
          content: `[Báo thủ công] ${description}`,
          created_at: formatVnIso(),
        },
      ],
      version: 1,
      created_at: formatVnIso(),
      updated_at: formatVnIso(),
    };
    store.cases.unshift(c);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'MANUAL_REPORT_CREATED', c.id);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'CASE_CREATED', c.id);
    return sendOk(res, { item: c }, 201);
  });

  // Duty Schedule & Push (DUTY-01..06, NOT-01..08)
  app.get('/api/v1/duty-schedule', requireAuth, requireFeature('DUTY-01'), (_req, res) => {
    return sendOk(res, { items: store.dutyShifts });
  });

  app.put('/api/v1/duty-schedule', requireAuth, requirePermission('duty:write'), requireFeature('DUTY-01'), (req: Request, res: Response) => {
    const items = req.body?.items;
    if (!Array.isArray(items) || items.length > 200) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'items phải là danh sách ca trực (tối đa 200).', req.traceId);
    }
    const next: typeof store.dutyShifts = [];
    for (const raw of items as Array<Record<string, unknown>>) {
      const user = store.users.find((u) => u.id === raw?.user_id && u.active);
      const startMs = Date.parse(String(raw?.start_at));
      const endMs = Date.parse(String(raw?.end_at));
      if (!user || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
        return sendError(res, 400, 'INVALID_SHIFT', 'Mỗi ca trực cần người trực có thật và thời gian bắt đầu/kết thúc hợp lệ.', req.traceId);
      }
      const id = typeof raw.id === 'string' && raw.id ? raw.id : `shift-${crypto.randomUUID().slice(0, 8)}`;
      // Các cờ nhận ca/sẵn sàng do máy chủ ghi nhận, người lập lịch không được sửa (NOT-05)
      const prev = store.dutyShifts.find((x) => x.id === id && x.user_id === user.id);
      next.push({
        id,
        user_id: user.id,
        user_name: user.full_name,
        role: user.role,
        shift_label: String(raw.shift_label ?? 'Ca trực').slice(0, 80),
        start_at: formatVnIso(new Date(startMs)),
        end_at: formatVnIso(new Date(endMs)),
        is_backup: raw.is_backup === true,
        checked_in: prev?.checked_in ?? false,
        checked_in_at: prev?.checked_in_at ?? null,
        readiness_passed: prev?.readiness_passed ?? false,
        handover_note: prev?.handover_note ?? null,
      });
    }
    store.dutyShifts = next;
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'DUTY_SCHEDULE_UPDATED', `${next.length} ca`);
    return sendOk(res, { items: store.dutyShifts });
  });

  app.post('/api/v1/duty/check-in', requireAuth, requirePermission('duty:checkin'), requireFeature('DUTY-06'), (req: Request, res: Response) => {
    const nowMs = Date.now();
    // Chỉ nhận ca của CHÍNH MÌNH, trong khung giờ ca (cho phép đến sớm 30 phút)
    const own = store.dutyShifts.filter((s) => s.user_id === req.currentUser!.id);
    if (own.length === 0) {
      return sendError(res, 404, 'NO_SHIFT', 'Bạn không có ca trực nào trong lịch trực.', req.traceId);
    }
    const shift = own.find((s) => nowMs >= new Date(s.start_at).getTime() - 30 * 60_000 && nowMs <= new Date(s.end_at).getTime());
    if (!shift) {
      return sendError(res, 409, 'OUTSIDE_SHIFT_WINDOW', 'Hiện không nằm trong khung giờ ca trực của bạn.', req.traceId);
    }
    // Sẵn sàng = có đăng ký Web Push hợp lệ + người trực xác nhận âm báo + thiết bị báo nhận được thông báo thử (Đặc tả 6.3)
    const pushSubscribed = store.pushSubscriptions.some((sub) => sub.user_id === req.currentUser!.id);
    const audio_ok = req.body?.audio_ok === true;
    const push_ok = req.body?.push_ok === true;
    const readiness = pushSubscribed && audio_ok && push_ok;
    shift.checked_in = true;
    shift.checked_in_at = formatVnIso();
    shift.readiness_passed = readiness;
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'DUTY_CHECKIN', `${shift.id}:ready=${readiness}`);
    const readinessCheck = store.checkDutyReadiness(req.currentUser!);
    return sendOk(res, {
      checked_in: true,
      readiness_passed: readiness,
      push_subscribed: pushSubscribed,
      shift,
      readiness_alert: readinessCheck.alert || null,
    });
  });

  app.post('/api/v1/duty/readiness-check', requireAuth, requireFeature('NOT-05'), (req: Request, res: Response) => {
    if (!hasPermission(req.currentUser!.role, 'duty:checkin') && !hasPermission(req.currentUser!.role, 'duty:write')) {
      return sendError(res, 403, 'FORBIDDEN', 'Vai trò của bạn không được chạy kiểm tra sẵn sàng.', req.traceId);
    }
    const result = store.checkDutyReadiness(req.currentUser!);
    return sendOk(res, { ready: result.ready, alert: result.alert || null });
  });

  app.get('/api/v1/duty/handovers', requireAuth, requireFeature('DUTY-03'), (_req, res) => {
    return sendOk(res, { items: store.handovers });
  });

  app.post('/api/v1/duty/handover', requireAuth, requirePermission('duty:handover'), requireFeature('DUTY-03'), (req: Request, res: Response) => {
    const note = String(req.body?.note ?? 'Bàn giao ca đầy đủ').trim();
    const requested = req.body?.incoming_user_id;
    const incomingUser = requested !== undefined
      ? store.users.find((u) => u.id === String(requested) && u.active)
      : store.users.find((u) => u.role === 'R5' && u.active && u.id !== req.currentUser!.id);
    if (!incomingUser) {
      return sendError(res, 400, 'INCOMING_USER_NOT_FOUND', 'Người nhận ca phải là tài khoản có thật trong hệ thống.', req.traceId);
    }
    if (incomingUser.id === req.currentUser!.id) {
      return sendError(res, 400, 'INCOMING_USER_INVALID', 'Người nhận ca phải khác người giao ca.', req.traceId);
    }
    const handover = {
      id: `hnd-${crypto.randomUUID().slice(0, 8)}`,
      outgoing_user_id: req.currentUser!.id,
      outgoing_user_name: req.currentUser!.full_name,
      incoming_user_id: incomingUser.id,
      incoming_user_name: incomingUser.full_name,
      note,
      open_alert_ids: store.alerts.filter((a) => a.state !== 'CLOSED').map((a) => a.id),
      open_case_ids: store.cases.filter((c) => c.state !== 'CLOSED' && c.state !== 'CANCELLED').map((c) => c.id),
      open_incident_ids: store.incidents.filter((i) => i.status === 'OPEN').map((i) => i.id),
      pending_approval_ids: store.approvals.filter((ap) => ap.status === 'PENDING').map((ap) => ap.id),
      status: 'PENDING_CONFIRMATION' as const,
      created_at: formatVnIso(),
      confirmed_at: null,
    };
    store.handovers.unshift(handover);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'DUTY_HANDOVER_CREATED', handover.id);
    return sendOk(res, { item: handover, status: handover.status }, 201);
  });

  app.post('/api/v1/duty/handover/:id/confirm', requireAuth, requirePermission('duty:handover'), requireFeature('DUTY-03'), (req: Request, res: Response) => {
    const h = store.handovers.find((x) => x.id === req.params.id);
    if (!h) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy biên bản bàn giao ca.', req.traceId);
    // Ca sau xác nhận thì mới coi là bàn giao xong (Đặc tả 7.8): đúng người nhận ca được chỉ định
    if (h.incoming_user_id !== req.currentUser!.id) {
      return sendError(res, 403, 'INCOMING_USER_REQUIRED', 'Chỉ người nhận ca được chỉ định mới được xác nhận bàn giao.', req.traceId);
    }
    if (h.status === 'CONFIRMED') return sendError(res, 409, 'ALREADY_CONFIRMED', 'Biên bản bàn giao đã được xác nhận.', req.traceId);
    h.status = 'CONFIRMED';
    h.confirmed_at = formatVnIso();
    const outShift = store.dutyShifts.find((x) => x.user_id === h.outgoing_user_id);
    if (outShift) {
      outShift.checked_in = false;
      outShift.handover_note = h.note;
    }
    const inShift = store.dutyShifts.find((x) => x.user_id === req.currentUser!.id);
    if (inShift) {
      inShift.checked_in = true;
      inShift.checked_in_at = formatVnIso();
    }
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'DUTY_HANDOVER_CONFIRMED', h.id);
    return sendOk(res, { item: h });
  });

  app.get('/api/v1/escalation-policy', requireAuth, requireFeature('NOT-06'), (_req, res) => {
    return sendOk(res, { policy: store.escalationPolicy });
  });

  app.put('/api/v1/escalation-policy', requireAuth, requirePermission('escalation:write'), requireFeature('NOT-06'), (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const numericKeys = [
      'level1_ack_sla_sec', 'level1_step2_sec', 'level1_exhausted_sec',
      'level2_ack_sla_sec', 'level2_step2_sec', 'level2_exhausted_sec',
      'level3_remind_sec', 'repeat_exhausted_sec', 'unverified_reminder_sec',
    ] as const;
    const draft: Record<string, unknown> = { ...store.escalationPolicy };
    for (const k of numericKeys) {
      if (body[k] === undefined) continue;
      const v = body[k];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 86_400) {
        return sendError(res, 400, 'VALIDATION_ERROR', `${k} phải là số nguyên giây từ 1 đến 86400.`, req.traceId);
      }
      draft[k] = v;
    }
    if (body.channels !== undefined) {
      const allowed = ['WEB_PUSH', 'SECOND_CHANNEL_SMS', 'LOCAL_SIREN'];
      if (!Array.isArray(body.channels) || !body.channels.every((c) => allowed.includes(String(c)))) {
        return sendError(res, 400, 'VALIDATION_ERROR', 'channels chỉ gồm WEB_PUSH, SECOND_CHANNEL_SMS, LOCAL_SIREN.', req.traceId);
      }
      draft.channels = body.channels;
    }
    const d = draft as unknown as typeof store.escalationPolicy;
    if (!(d.level1_ack_sla_sec < d.level1_step2_sec && d.level1_step2_sec < d.level1_exhausted_sec) ||
        !(d.level2_ack_sla_sec < d.level2_step2_sec && d.level2_step2_sec < d.level2_exhausted_sec)) {
      return sendError(res, 400, 'INVALID_POLICY_ORDER', 'Các mốc leo thang phải tăng dần: bước 1 < bước 2 < hết danh sách.', req.traceId);
    }
    store.escalationPolicy = { ...d, version: store.escalationPolicy.version + 1 };
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'ESCALATION_POLICY_UPDATED', `v${store.escalationPolicy.version}`);
    return sendOk(res, { policy: store.escalationPolicy });
  });

  // Cấu hình Web Push: khóa VAPID công khai do triển khai cấp (biến môi trường). Không có thì không thể đăng ký push thật.
  app.get('/api/v1/push/config', requireAuth, (_req, res) => {
    return sendOk(res, { vapid_public_key: process.env.VAPID_PUBLIC_KEY || null });
  });

  app.post('/api/v1/push/subscriptions', requireAuth, requireFeature('NOT-01'), (req: Request, res: Response) => {
    const endpoint = String(req.body?.endpoint ?? '');
    let url: URL | null = null;
    try { url = new URL(endpoint); } catch { url = null; }
    // Giao diện hiện tại đăng ký bằng endpoint giả lập webpush://: chỉ chấp nhận ngoài PILOT và gắn nhãn mô phỏng
    const simulated = Boolean(url && url.protocol === 'webpush:' && store.featureStatus.environment !== 'PILOT');
    if (!url || (url.protocol !== 'https:' && !simulated)) {
      return sendError(res, 400, 'INVALID_PUSH_ENDPOINT', 'Đăng ký Web Push cần endpoint https hợp lệ do trình duyệt cấp.', req.traceId);
    }
    // Một thiết bị (endpoint) chỉ một đăng ký
    store.pushSubscriptions = store.pushSubscriptions.filter((x) => !(x.user_id === req.currentUser!.id && x.endpoint === endpoint));
    const sub = {
      id: crypto.randomUUID(),
      user_id: req.currentUser!.id,
      endpoint,
      keys: !simulated && req.body?.keys?.p256dh && req.body?.keys?.auth
        ? { p256dh: String(req.body.keys.p256dh), auth: String(req.body.keys.auth) } : undefined,
      kind: (simulated ? 'IN_APP_SIMULATED' : 'WEB_PUSH') as 'IN_APP_SIMULATED' | 'WEB_PUSH',
      created_at: formatVnIso(),
    };
    store.pushSubscriptions.push(sub);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'PUSH_SUBSCRIBED', sub.id);
    return sendOk(res, { subscription: sub }, 201);
  });

  app.post('/api/v1/push/test', requireAuth, requireFeature('NOT-05'), async (req: Request, res: Response) => {
    const subs = store.pushSubscriptions.filter((x) => x.user_id === req.currentUser!.id);
    if (subs.length === 0) {
      return sendError(res, 409, 'NO_PUSH_SUBSCRIPTION', 'Thiết bị chưa đăng ký Web Push hợp lệ nên không thể gửi thử.', req.traceId);
    }
    const send = vapidSender();
    if (send && subs.some((x) => x.keys)) {
      try {
        const n = await pushTo(store, send, [req.currentUser!.id], { title: 'SchoolWatch: thông báo THỬ', body: 'Nếu thấy thông báo này, thiết bị nhận được Web Push.' });
        return sendOk(res, { in_app_only: false, queued: true, simulated: false, delivered: false, delivery_confirmed: false, subscriptions: n, message: 'Dịch vụ push đã nhận. Hãy kiểm tra thông báo trên thiết bị.' });
      } catch (e) {
        return sendError(res, 502, 'PUSH_FAILED', `Gửi thử thất bại: ${(e as Error).message}`, req.traceId);
      }
    }
    // Web Push không bảo đảm chuyển phát: "đã xếp hàng" không có nghĩa "đã nhận" (Đặc tả 6.1)
    return sendOk(res, {
      in_app_only: subs.every((x) => (x as { kind?: string }).kind === 'IN_APP_SIMULATED'),
      delivered: false,
      queued: true,
      delivery_confirmed: false,
      latency_ms: null,
      simulated: true,
      message: 'Đã xếp hàng thông báo thử; hệ thống chưa nối nhà cung cấp Web Push thật nên chưa thể xác nhận đã nhận.',
      recipient: req.currentUser!.full_name,
      subscriptions: subs.length,
    });
  });

  // Labeling & AI Quality Metrics (LBL-01..09, REP-08)
  app.get('/api/v1/labeling/queue', requireAuth, requirePermission('labeling:read'), requireFeature('LBL-01'), (_req, res) => {
    return sendOk(res, { items: store.labelingQueue });
  });

  app.post('/api/v1/labeling/events/:id', requireAuth, requirePermission('labeling:write'), requireFeature('LBL-02'), (req: Request, res: Response) => {
    const item = store.labelingQueue.find((q) => q.event_id === req.params.id || q.id === req.params.id);
    if (!item) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy mục gán nhãn.', req.traceId);
    const body = (req.body || {}) as { label?: string; is_incident?: boolean; signal?: string; reason_code?: string; start_sec?: number; end_sec?: number; timestamp_sec?: number };
    // LBL-02: Đúng (chọn loại hành động) / Sai (mã lý do) / Không rõ — không điền giá trị mặc định thay người gán nhãn
    let label: 'CORRECT' | 'INCORRECT' | 'UNSURE' | null =
      body.label === 'CORRECT' || body.label === 'INCORRECT' || body.label === 'UNSURE' ? body.label : null;
    if (!label && typeof body.is_incident === 'boolean') label = body.is_incident ? 'CORRECT' : 'INCORRECT';
    if (!label) return sendError(res, 400, 'LABEL_REQUIRED', 'Cần chọn nhãn: CORRECT (Đúng), INCORRECT (Sai) hoặc UNSURE (Không rõ).', req.traceId);
    let reasonCode: string | null = null;
    const legacyPayload = body.label === undefined && typeof body.is_incident === 'boolean';
    if (label === 'INCORRECT' && legacyPayload && !body.reason_code) {
      reasonCode = null; // giao diện cũ chưa có ô chọn mã lý do: chấp nhận nhưng KHÔNG bịa mã
    } else if (label === 'INCORRECT') {
      const fp = reasonCodesFor('FALSE_POSITIVE');
      if (!body.reason_code || !fp.includes(body.reason_code)) {
        return sendError(res, 400, 'REASON_CODE_REQUIRED', 'Nhãn Sai bắt buộc có mã lý do FP-01..FP-15 (Phụ lục A).', req.traceId);
      }
      reasonCode = body.reason_code;
    }
    if (body.signal !== undefined && !ALL_SIGNAL_TYPES.includes(body.signal as SignalType)) {
      return sendError(res, 400, 'INVALID_SIGNAL_TYPE', 'Loại hành động không hợp lệ.', req.traceId);
    }
    const startSec = body.start_sec ?? body.timestamp_sec ?? null;
    const endSec = body.end_sec ?? body.timestamp_sec ?? null;
    const okNum = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
    if (!okNum(startSec) || !okNum(endSec) || (startSec !== null && endSec !== null && startSec > endSec)) {
      return sendError(res, 400, 'INVALID_TIME_RANGE', 'Thời điểm bắt đầu/kết thúc thực tế không hợp lệ (LBL-03).', req.traceId);
    }
    const payload = {
      annotator_id: req.currentUser!.id,
      label,
      signal: label === 'CORRECT' ? body.signal ?? null : null,
      reason_code: reasonCode,
      start_sec: startSec,
      end_sec: endSec,
      created_at: formatVnIso(),
    };
    // Gán nhãn kép: hai người độc lập (LBL-04); người thứ ba không ghi đè
    if (!item.label_a || item.label_a.annotator_id === req.currentUser!.id) item.label_a = payload;
    else if (!item.label_b || item.label_b.annotator_id === req.currentUser!.id) item.label_b = payload;
    else return sendError(res, 409, 'LABELS_COMPLETE', 'Mục này đã đủ hai nhãn độc lập.', req.traceId);
    const evt = store.events.find((e) => e.id === item.event_id);
    if (evt && evt.state === 'RECORDED_SHADOW') evt.state = 'LABELED';
    if (evt) {
      // Clip SHADOW đã gán nhãn dùng để đánh giá: giữ tối đa 90 ngày (Đặc tả 8.2)
      store.setEvidenceExpiry(evt.id, Date.now() + store.retentionPolicy.shadow_labeled_days * 86_400_000);
    }
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'LABEL_SAVED', `${item.id}:${label}`);
    return sendOk(res, { item });
  });

  app.post('/api/v1/labeling/missed-reports', requireAuth, requirePermission('labeling:missed_report'), requireFeature('LBL-06'), (req: Request, res: Response) => {
    const { camera_id, occurred_at, description } = (req.body || {}) as { camera_id?: string; occurred_at?: string; description?: string };
    const cam = store.cameras.find((c) => c.id === camera_id);
    if (!cam) return sendError(res, 400, 'CAMERA_REQUIRED', 'Cần chọn camera có thật cho báo cáo AI bỏ sót.', req.traceId);
    if (!occurred_at || !Number.isFinite(Date.parse(occurred_at))) {
      return sendError(res, 400, 'INVALID_TIME', 'Cần thời điểm xảy ra hợp lệ (ISO 8601).', req.traceId);
    }
    if (typeof description !== 'string' || description.trim().length < 3) {
      return sendError(res, 400, 'DESCRIPTION_REQUIRED', 'Cần mô tả ngắn sự việc bị bỏ sót.', req.traceId);
    }
    const rec = {
      id: `mis-${crypto.randomUUID().slice(0, 8)}`,
      camera_id: cam.id,
      zone_id: cam.zone_id,
      occurred_at: formatVnIso(new Date(Date.parse(occurred_at))),
      description: description.trim(),
      reporter_id: req.currentUser!.id,
      created_at: formatVnIso(),
    };
    store.missedReports.unshift(rec);
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'AI_MISSED_EVENT_REPORTED', `${rec.id}:${cam.id}`);
    return sendOk(res, { reported: true, item: rec, ...rec }, 201);
  });

  app.get('/api/v1/labeling/missed-reports', requireAuth, requireFeature('LBL-06'), (req: Request, res: Response) => {
    if (!hasPermission(req.currentUser!.role, 'labeling:read') && !hasPermission(req.currentUser!.role, 'labeling:missed_report')) {
      return sendError(res, 403, 'FORBIDDEN', 'Vai trò của bạn không được xem báo cáo AI bỏ sót.', req.traceId);
    }
    return sendOk(res, { items: store.missedReports });
  });

  app.get('/api/v1/datasets', requireAuth, requirePermission('datasets:read'), requireFeature('LBL-05'), (_req, res) => {
    const defs: Array<['DEV' | 'VAL' | 'HOLDOUT', string, boolean]> = [
      ['DEV', 'DEV (Phát triển)', true],
      ['VAL', 'VAL (Kiểm tra)', false],
      ['HOLDOUT', 'HOLDOUT (Tập giữ kín)', false],
    ];
    // Số lượng tính từ dữ liệu thật trong hàng đợi gán nhãn, không phải hằng số
    return sendOk(res, {
      splits: defs.map(([k, name, visible]) => {
        const rows = store.labelingQueue.filter((q) => q.dataset_split === k);
        return {
          name,
          count: rows.length,
          labeled_count: rows.filter((q) => q.label_a || q.label_b).length,
          visible_to_dev: visible,
          retention_days: store.retentionPolicy.shadow_labeled_days,
          license: 'Dữ liệu nội bộ trường; chờ xác nhận pháp lý (Đặc tả 8.4)',
        };
      }),
    });
  });

  app.get('/api/v1/metrics/quality', requireAuth, requirePermission('metrics:read'), requireFeature('REP-08'), (_req, res) => {
    return sendOk(res, { ...computeQualityReport(store.labelingQueue, store.missedReports.length) });
  });

  app.post('/api/v1/replay', requireAuth, requirePermission('replay:run'), requireFeature('LBL-08'), (req: Request, res: Response) => {
    const ruleId = req.body?.rule_id !== undefined ? String(req.body.rule_id) : undefined;
    if (ruleId !== undefined && !store.rules.some((r) => r.id === ruleId)) {
      return sendError(res, 404, 'RULE_NOT_FOUND', 'Không tìm thấy quy tắc.', req.traceId);
    }
    const out = store.replayEvents(ruleId);
    return sendOk(res, {
      replay_id: `rep-${crypto.randomUUID().slice(0, 6)}`,
      rule_id: ruleId ?? null,
      ...out,
      changed_count: out.changed.length,
      false_positives: null,
    });
  });

  // AI Models, Rules, Keywords (AI-01..09, RULE-01..07)
  app.get('/api/v1/ai/models', requireAuth, requirePermission('ai:read'), requireFeature('AI-01'), (_req, res) => {
    // Chưa tích hợp mô hình thật: không khẳng định giấy phép hay trạng thái chạy (Đặc tả 3.10: phải rà soát giấy phép từng mô hình)
    const planned = (id: string, name: string, version: string) => ({
      id, name, version, license: 'CHƯA RÀ SOÁT', license_reviewed: false, status: 'UNKNOWN', fps: null,
      note: 'Mô hình dự kiến; chưa tích hợp và chưa rà soát giấy phép (lưu ý copyleft như AGPL).',
    });
    return sendOk(res, {
      models: [
        planned('m-t1', 'Phát hiện người / tư thế (Tầng 1)', 'chưa chọn'),
        planned('m-t2', 'Nhận dạng hành động (Tầng 2)', 'chưa chọn'),
        planned('m-aud', 'Phân loại âm thanh sự kiện', 'chưa chọn'),
        planned('m-kw', 'Nhận biết từ khóa tiếng Việt (thử nghiệm, chỉ SHADOW)', 'chưa chọn'),
      ],
      signal_modes: store.signalModes,
    });
  });

  app.put('/api/v1/signals/:type/mode', requireAuth, requirePermission('ai:mode_propose'), requireFeature('AI-06'), (req: Request, res: Response) => {
    const sigType = req.params.type as SignalType;
    const targetMode = req.body?.mode as SignalMode;
    const chk = store.validateSignalModeChange(sigType, String(targetMode));
    if (!chk.ok) return sendError(res, chk.status, chk.code, chk.message, req.traceId);
    const approval = store.createTypeDApproval({
      operation_type: 'SIGNAL_MODE_CHANGE',
      target_id: sigType,
      summary_vi: `Đề xuất chuyển chế độ tín hiệu ${sigType} từ ${store.signalModes[sigType]} sang ${targetMode}`,
      payload: { signal_type: sigType, target_mode: targetMode },
      requester: req.currentUser!,
    });
    return sendOk(res, { requires_two_person_approval: true, approval }, 202);
  });

  app.get('/api/v1/rules', requireAuth, requirePermission('rules:read'), requireFeature('RULE-01'), (_req, res) => {
    return sendOk(res, { items: store.rules, rule_set_version: `rules-v1.4.${store.ruleSetPatch}` });
  });

  app.put('/api/v1/rules', requireAuth, requirePermission('rules:write'), requireFeature('RULE-01'), (req: Request, res: Response) => {
    const { rule_id, threshold, window_sec, cooldown_sec, enabled } = (req.body || {}) as { rule_id?: string; threshold?: number; window_sec?: number; cooldown_sec?: number; enabled?: boolean };
    const rule = store.rules.find((r) => r.id === rule_id);
    if (!rule) return sendError(res, 404, 'RULE_NOT_FOUND', 'Không tìm thấy quy tắc.', req.traceId);
    if (['R-13', 'R-14', 'R-15'].includes(rule.id)) {
      return sendError(res, 400, 'RULE_NOT_CONFIGURABLE', `${rule.id} không chỉnh được qua cấu hình (trần mức/gắn cờ/ngữ cảnh P1).`, req.traceId);
    }
    if (threshold === undefined && window_sec === undefined && cooldown_sec === undefined && enabled === undefined) {
      return sendError(res, 400, 'NO_CHANGE', 'Không có thay đổi nào được đề xuất.', req.traceId);
    }
    if (threshold !== undefined && !(typeof threshold === 'number' && threshold >= 0 && threshold <= 1)) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Ngưỡng phải là số trong [0, 1].', req.traceId);
    }
    for (const [k, v] of [['window_sec', window_sec], ['cooldown_sec', cooldown_sec]] as const) {
      if (v !== undefined && !(Number.isInteger(v) && v >= 1 && v <= 3600)) {
        return sendError(res, 400, 'VALIDATION_ERROR', `${k} phải là số nguyên giây từ 1 đến 3600.`, req.traceId);
      }
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return sendError(res, 400, 'VALIDATION_ERROR', 'enabled phải là true/false.', req.traceId);
    }
    const approval = store.createTypeDApproval({
      operation_type: 'RULE_UPDATE',
      target_id: rule.id,
      summary_vi: `Đề xuất cập nhật quy tắc ${rule.id} (ngưỡng ${threshold ?? '-'}, cửa sổ ${window_sec ?? '-'}s, cooldown ${cooldown_sec ?? '-'}s)`,
      payload: { rule_id: rule.id, threshold, window_sec, cooldown_sec, enabled },
      requester: req.currentUser!,
    });
    return sendOk(res, { requires_two_person_approval: true, approval }, 202);
  });

  app.get('/api/v1/keywords', requireAuth, requirePermission('keywords:read'), requireFeature('AI-09'), (_req, res) => {
    return sendOk(res, { items: store.keywords, transcript_storage_disabled: true });
  });

  app.put('/api/v1/keywords', requireAuth, requirePermission('keywords:write'), requireFeature('AI-09'), (req: Request, res: Response) => {
    const { keyword_id, enabled } = (req.body || {}) as { keyword_id?: string; enabled?: boolean };
    const kw = store.keywords.find((k) => k.id === keyword_id);
    if (!kw) return sendError(res, 404, 'KEYWORD_NOT_FOUND', 'Không tìm thấy mã từ khóa.', req.traceId);
    if (typeof enabled !== 'boolean') return sendError(res, 400, 'VALIDATION_ERROR', 'Cần chỉ rõ enabled true/false.', req.traceId);
    const approval = store.createTypeDApproval({
      operation_type: 'KEYWORD_LIST_UPDATE',
      target_id: kw.id,
      summary_vi: `Đề xuất ${enabled ? 'bật' : 'tắt khẩn cấp'} mã từ khóa ${kw.id}`,
      payload: { keyword_id: kw.id, enabled },
      requester: req.currentUser!,
    });
    return sendOk(res, { requires_two_person_approval: true, approval }, 202);
  });

  // Retention & Storage (STORE-01..04 — Type D two-person approval for retention policy per Spec §9.2)
  app.get('/api/v1/retention-policy', requireAuth, requirePermission('retention:read'), requireFeature('STORE-03'), (_req, res) => {
    return sendOk(res, { policy: store.retentionPolicy });
  });

  app.put('/api/v1/retention-policy', requireAuth, requirePermission('retention:write'), requireFeature('STORE-03'), (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const keys = ['clip_days', 'metadata_days', 'shadow_unlabeled_days', 'shadow_labeled_days', 'false_positive_days', 'confirmed_after_close_months', 'ai_signals_months', 'drill_days'] as const;
    const clean: Record<string, number> = {};
    for (const k of keys) {
      if (body[k] === undefined) continue;
      const v = body[k];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 3650) {
        return sendError(res, 400, 'VALIDATION_ERROR', `${k} phải là số nguyên dương (tối đa 3650).`, req.traceId);
      }
      clean[k] = v;
    }
    if (body.audit_days !== undefined || body.audit_min_months !== undefined) {
      return sendError(res, 400, 'AUDIT_RETENTION_FIXED', 'Thời hạn lưu nhật ký kiểm toán (tối thiểu 12 tháng) không thay đổi được qua API.', req.traceId);
    }
    if (Object.keys(clean).length === 0) {
      return sendError(res, 400, 'NO_CHANGE', 'Không có thay đổi hợp lệ nào về chính sách lưu.', req.traceId);
    }
    const approval = store.createTypeDApproval({
      operation_type: 'RETENTION_POLICY_UPDATE',
      target_id: 'retention-policy',
      summary_vi: `Đề xuất thay đổi chính sách lưu & xóa dữ liệu (${Object.entries(clean).map(([k, v]) => `${k}=${v}`).join(', ')})`,
      payload: clean,
      requester: req.currentUser!,
    });
    return sendOk(res, { requires_two_person_approval: true, approval }, 202);
  });

  app.post('/api/v1/storage/cleanup', requireAuth, requirePermission('retention:write'), requireFeature('STORE-04'), (req: Request, res: Response) => {
    const result = store.runStorageCleanup(req.currentUser!);
    return sendOk(res, {
      deleted_evidence_count: result.deleted_count,
      preserved_open_case_evidence_count: result.preserved_open_cases_count,
      ...result,
    });
  });

  app.get('/api/v1/storage/usage', requireAuth, requirePermission('retention:read'), requireFeature('STORE-02'), (_req, res) => {
    let realDisk = false;
    if (options.edge) {
      try {
        const st = fs.statfsSync(options.edge.evidenceDir);
        const total = (st.blocks * st.bsize) / 1073741824;
        const used = ((st.blocks - st.bavail) * st.bsize) / 1073741824;
        store.retentionPolicy.storage_total_gb = Math.round(total * 10) / 10;
        store.retentionPolicy.storage_used_gb = Math.round(used * 10) / 10;
        realDisk = true;
      } catch { /* giữ số liệu cũ */ }
    }
    const pct = Math.round((store.retentionPolicy.storage_used_gb / store.retentionPolicy.storage_total_gb) * 100);
    return sendOk(res, {
      ...store.retentionPolicy,
      used_pct: pct,
      alert_80: pct >= 80,
      alert_90: pct >= 90,
      simulated: !realDisk,
      raw_unmasked_on_disk: null,
      note: realDisk ? 'Dung lượng đo từ ổ đĩa chứa kho bằng chứng; luồng gốc chưa che không được ghi (xem kiểm thử Ingest).' : 'Dung lượng là số liệu mô phỏng (chưa bật Edge).',
    });
  });

  // Audit Log Hash Chain (SYS-05)
  app.get('/api/v1/audit-log', requireAuth, requirePermission('audit:read'), requireFeature('SYS-05'), (req: Request, res: Response) => {
    const all = [...store.auditLog].reverse();
    const page = req.query.limit !== undefined ? paginate(all, req) : { items: all.slice(0, 100) };
    return sendOk(res, { ...page, integrity: store.verifyAuditChain() });
  });

  // Drills (DRL-01..05)
  function drillTimings(d: DrillRecord) {
    const alt = d.alert_id ? store.alerts.find((a) => a.id === d.alert_id) : undefined;
    if (!alt) return { notified_ms: null, acknowledged_ms: null, verified_ms: null };
    const created = Date.parse(alt.created_at);
    const lat = store.notificationAttempts.filter((n) => n.alert_id === alt.id).map((n) => n.latency_ms);
    const firstVerify = alt.verifications?.[0];
    return {
      notified_ms: lat.length ? Math.min(...lat) : null,
      acknowledged_ms: alt.acknowledged_at ? Math.max(0, Date.parse(alt.acknowledged_at) - created) : null,
      verified_ms: firstVerify ? Math.max(0, Date.parse(firstVerify.created_at) - created) : null,
    };
  }

  app.get('/api/v1/drills', requireAuth, requirePermission('drills:read'), requireFeature('DRL-01'), (_req, res) => {
    return sendOk(res, { items: store.drills.map((d) => (d.status === 'COMPLETED' ? d : { ...d, ...drillTimings(d) })) });
  });

  app.post('/api/v1/drills', requireAuth, requirePermission('drills:write'), requireFeature('DRL-01'), (req: Request, res: Response) => {
    const { title, camera_id, target_level, trigger_real_siren } = (req.body || {}) as {
      title?: string;
      camera_id?: string;
      target_level?: AlertLevel;
      trigger_real_siren?: boolean;
    };
    const level = (target_level ?? 1) as AlertLevel;
    if (![1, 2, 3, 4].includes(level)) {
      return sendError(res, 400, 'INVALID_LEVEL', 'Mức diễn tập phải là 1, 2, 3 hoặc 4.', req.traceId);
    }
    const camId = camera_id || 'cam-01';
    const camRef = store.cameras.find((c) => c.id === camId);
    if (!camRef) return sendError(res, 404, 'CAMERA_NOT_FOUND', 'Không tìm thấy camera.', req.traceId);
    const audioOk = store.zones.find((z) => z.id === camRef.zone_id)?.audio_approved === true;
    // Tín hiệu mô phỏng chọn đúng quy tắc của Đặc tả 5.3 cho từng mức (diễn tập luôn gắn is_drill)
    const simSignals: Array<{ type: SignalType; confidence: number; duration_sec?: number }> =
      level === 1
        ? audioOk
          ? [{ type: 'VID-04', confidence: 0.91, duration_sec: 4 }, { type: 'AUD-02', confidence: 0.89 }]
          : [{ type: 'VID-04', confidence: 0.91, duration_sec: 4 }, { type: 'VID-06', confidence: 0.9 }]
        : level === 2
        ? [{ type: 'VID-04', confidence: 0.9, duration_sec: 4 }]
        : level === 3
        ? [{ type: 'VID-03', confidence: 0.85, duration_sec: 2.5 }]
        : [{ type: 'VID-02', confidence: 0.8, duration_sec: 1.5 }];
    let triggered;
    try {
      triggered = store.triggerRiskEvent({
        camera_id: camId,
        signals: simSignals,
        is_drill: true,
        trigger_real_siren: Boolean(trigger_real_siren),
        actor: req.currentUser!,
      });
    } catch (e) {
      if (e instanceof RiskInputError) return sendError(res, e.status, e.code, e.message, req.traceId);
      throw e;
    }
    if (!triggered.event || !triggered.alert) {
      return sendError(res, 409, 'DRILL_NOT_CREATED', 'Đang trong thời gian chống lặp (cooldown) của một diễn tập trước trên camera này; thử lại sau ít giây.', req.traceId);
    }
    const drill: DrillRecord = {
      id: `drl-${crypto.randomUUID().slice(0, 6)}`,
      title: title || `Diễn tập phản ứng nhanh Mức ${level} (gắn nhãn is_drill)`,
      camera_id: camId,
      zone_id: triggered.event.zone_id,
      target_level: level,
      status: 'RUNNING',
      started_at: formatVnIso(),
      completed_at: null,
      alert_id: triggered.alert.id,
      event_id: triggered.event.id,
      event_created_ms: 0,
      notified_ms: null,
      acknowledged_ms: null,
      verified_ms: null,
      is_drill: true,
    };
    Object.assign(drill, drillTimings(drill));
    store.drills.unshift(drill);
    return sendOk(res, { drill, event: triggered.event, alert: triggered.alert, trigger_real_siren: Boolean(trigger_real_siren) }, 201);
  });

  app.post('/api/v1/drills/:id/complete', requireAuth, requirePermission('drills:write'), requireFeature('DRL-03'), (req: Request, res: Response) => {
    const drill = store.drills.find((d) => d.id === req.params.id);
    if (!drill) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy phiên diễn tập.', req.traceId);
    if (drill.status === 'COMPLETED') return sendError(res, 409, 'ALREADY_COMPLETED', 'Phiên diễn tập đã kết thúc.', req.traceId);
    // Số đo lấy từ thao tác thật trên cảnh báo diễn tập; chưa tiếp nhận/xác minh thì để trống (không bịa số)
    Object.assign(drill, drillTimings(drill));
    drill.status = 'COMPLETED';
    drill.completed_at = formatVnIso();
    store.appendAudit(req.currentUser!.id, req.currentUser!.role, 'DRILL_COMPLETED', drill.id);
    return sendOk(res, { item: drill });
  });

  app.get('/api/v1/drills/:id/report', requireAuth, requirePermission('drills:read'), requireFeature('DRL-04'), (req: Request, res: Response) => {
    const drill = store.drills.find((d) => d.id === req.params.id);
    if (!drill) return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy phiên diễn tập.', req.traceId);
    return sendOk(res, { item: drill.status === 'COMPLETED' ? drill : { ...drill, ...drillTimings(drill) } });
  });

  // Reports (REP-01..11) — Always includes time_range and data_scope, NEVER ranks individuals/classes
  registerP1(app, store, { auth: requireAuth, permit: requirePermission, feature: requireFeature });

  app.get('/api/v1/reports/:name', requireAuth, requirePermission('reports:read'), requireFeature('REP-01'), (req: Request, res: Response) => {
    if (!/^[a-z0-9_-]{1,40}$/i.test(req.params.name)) {
      return sendError(res, 400, 'INVALID_REPORT_NAME', 'Tên báo cáo không hợp lệ.', req.traceId);
    }
    const fromMs = req.query.from !== undefined ? Date.parse(String(req.query.from)) : Date.now() - 7 * 86400 * 1000;
    const toMs = req.query.to !== undefined ? Date.parse(String(req.query.to)) : Date.now();
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
      return sendError(res, 400, 'INVALID_TIME_RANGE', 'Khoảng thời gian báo cáo không hợp lệ.', req.traceId);
    }
    const inRange = (iso: string) => {
      const t = Date.parse(iso);
      return t >= fromMs && t <= toMs;
    };
    // Không tính diễn tập vào thống kê thật; cảnh báo kỹ thuật tách khỏi cảnh báo an toàn (Đặc tả 7.7)
    const safetyAlerts = store.alerts.filter((a) => a.kind === 'SAFETY' && !a.is_drill && inRange(a.created_at));
    const technicalAlerts = store.alerts.filter((a) => a.kind === 'TECHNICAL' && !a.is_drill && inRange(a.created_at));
    const events = store.events.filter((e) => !e.is_drill && inRange(e.occurred_at));
    const cases = store.cases.filter((c) => inRange(c.created_at));
    const byLevel = [1, 2, 3, 4].map((lvl) => ({ level: lvl, count: safetyAlerts.filter((a) => a.level === lvl).length }));
    const byZone = store.zones.map((z) => ({
      zone_id: z.id,
      zone_name: z.name,
      alert_count: safetyAlerts.filter((a) => a.zone_id === z.id).length,
      event_count: events.filter((e) => e.zone_id === z.id).length,
    }));
    const ackTimes = safetyAlerts
      .filter((a) => a.acknowledged_at)
      .map((a) => (Date.parse(a.acknowledged_at as string) - Date.parse(a.created_at)) / 1000)
      .sort((x, y) => x - y);
    const median = ackTimes.length === 0 ? null : ackTimes.length % 2 ? ackTimes[(ackTimes.length - 1) / 2] : (ackTimes[ackTimes.length / 2 - 1] + ackTimes[ackTimes.length / 2]) / 2;
    return sendOk(res, {
      report_name: req.params.name,
      time_range: { from: formatVnIso(new Date(fromMs)), to: formatVnIso(new Date(toMs)), timezone: '+07:00' },
      data_scope: `${store.cameras.length} camera tại ${store.zones.length} khu vực công cộng (không bao gồm dữ liệu định danh cá nhân; đã loại diễn tập)`,
      summary: {
        total_events: events.length,
        total_alerts: safetyAlerts.length,
        total_technical_alerts: technicalAlerts.length,
        total_cases: cases.length,
        median_ack_sec: median,
        drills_excluded: store.alerts.filter((a) => a.is_drill && inRange(a.created_at)).length,
      },
      by_level: byLevel,
      by_zone: byZone,
      ...extendedStats(store, fromMs, toMs),
    });
  });

  // 404 dạng JSON cho API và xử lý lỗi toàn cục (Hồ sơ 00, 9.1: lỗi gồm code, message, details, trace_id)
  app.use('/api/v1', (req: Request, res: Response) => {
    return sendError(res, 404, 'NOT_FOUND', 'Không tìm thấy API được yêu cầu.', req.traceId);
  });
  app.use((err: { type?: string; status?: number } & Error, req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return sendError(res, 400, 'INVALID_JSON', 'Nội dung JSON gửi lên không hợp lệ.', req.traceId);
    }
    if (err?.type === 'entity.too.large') {
      return sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Dữ liệu gửi lên quá lớn.', req.traceId);
    }
    console.error('Unhandled API error', err);
    return sendError(res, 500, 'INTERNAL_ERROR', 'Lỗi hệ thống không mong đợi. Vui lòng báo mã truy vết cho quản trị.', req.traceId);
  });

  return app;
}
