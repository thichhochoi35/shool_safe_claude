/**
 * BỘ KIỂM THỬ ĐỘC LẬP (Đội Kiểm thử) — đối chiếu Đặc tả v3.0 và Hồ sơ giao việc 00–04.
 * Mỗi test gắn mã lỗi [D-xx] trong Sổ lỗi (docs/QA_DEFECT_REGISTER.md).
 * Nguyên tắc: không dựa vào dữ liệu mẫu của dự án; tự dựng người dùng, cấu hình, tín hiệu.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { APPENDIX_A_REASON_CODES, DEV_WORK_PACKAGES, GO_LIVE_CHECKLIST, OPS_DELIVERABLES, QA_DELIVERABLES } from '../src/shared/registry.ts';
import { evaluateRisk } from '../src/shared/riskEngine.ts';
import type { RoleCode, RuntimeEnvironment, SignalMode, SignalType } from '../src/shared/types.ts';
import { ROLE_LABELS } from '../src/shared/types.ts';
import { createApiApp } from '../src/server/app.ts';
import { AppStore, hashPassword } from '../src/server/store.ts';

const ROOT = process.cwd();
const REPO_FEATURE_FILE = path.join(ROOT, 'feature-status.json');
const PW = 'Kiem#Thu2026Ok';
const ROLES: RoleCode[] = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'];
const servers: http.Server[] = [];
afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
});

interface Ctx {
  store: AppStore;
  base: string;
  call: (role: RoleCode | null, method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; data: any; headers: Headers }>;
  login: (role: RoleCode) => Promise<string>;
  cookies: Record<string, string>;
}

async function makeCtx(opts: { env?: RuntimeEnvironment; features?: 'LIVE' | 'DEVELOPING'; users?: boolean } = {}): Promise<Ctx> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-qa-'));
  const f = path.join(tmp, 'feature-status.json');
  fs.copyFileSync(REPO_FEATURE_FILE, f);
  const store = new AppStore(f);
  for (const feat of store.featureStatus.features) feat.status = opts.features ?? 'LIVE';
  store.featureStatus.environment = opts.env ?? 'PILOT';
  if (opts.users !== false) {
    const hash = hashPassword(PW);
    store.users = ROLES.map((r) => ({
      id: `u-${r.toLowerCase()}`, email: `${r.toLowerCase()}@test.vn`, full_name: `Người dùng ${r}`, role: r,
      active: true, mfa_enabled: false, session_version: 1, created_at: new Date().toISOString(), password_hash: hash,
    }));
  }
  // Test độc lập: xoá mọi dữ liệu nghiệp vụ có sẵn, chỉ giữ cấu hình camera/khu vực
  store.alerts = []; store.events = []; store.evidence = []; store.cases = []; store.approvals = [];
  store.dutyShifts = []; store.drills = []; store.labelingQueue = []; store.incidents = []; store.handovers = [];
  store.evidenceAccessLogs = []; store.notificationAttempts = []; store.outbox = [];
  const app = createApiApp(store, { scheduler: false } as any);
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const cookies: Record<string, string> = {};
  const call: Ctx['call'] = async (role, method, url, body, headers) => {
    const h: Record<string, string> = { 'Content-Type': 'application/json', 'X-Requested-With': 'SchoolWatch-UI', ...(headers || {}) };
    if (role && cookies[role]) h.Cookie = cookies[role];
    if (method !== 'GET' && !h['Idempotency-Key']) h['Idempotency-Key'] = crypto.randomUUID();
    const res = await fetch(`${base}${url}`, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, headers: res.headers };
  };
  const login = async (role: RoleCode) => {
    const res = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'SchoolWatch-UI' },
      body: JSON.stringify({ email: `${role.toLowerCase()}@test.vn`, password: PW }),
    });
    const sc = res.headers.get('set-cookie') || '';
    cookies[role] = sc.split(';')[0];
    return cookies[role];
  };
  return { store, base, call, login, cookies };
}

async function loginAll(ctx: Ctx, roles: RoleCode[] = ROLES) {
  for (const r of roles) await ctx.login(r);
}
const live = (store: AppStore, ...types: SignalType[]) => { for (const t of types) store.signalModes[t] = 'ALERT_FULL'; };
function mk(store: AppStore, signals: Array<{ type: SignalType; confidence: number; duration_sec?: number; self_recovered?: boolean }>, o: { camera?: string; drill?: boolean } = {}) {
  live(store, ...signals.map((s) => s.type));
  return store.triggerRiskEvent({ camera_id: o.camera ?? 'cam-01', signals, is_drill: o.drill, actor: store.users[0] as any });
}
const L1 = [{ type: 'VID-04' as SignalType, confidence: 0.9, duration_sec: 4 }, { type: 'AUD-01' as SignalType, confidence: 0.9 }];
const L2 = [{ type: 'VID-04' as SignalType, confidence: 0.9, duration_sec: 4 }];

const ALL_FULL: Record<SignalType, SignalMode> = Object.fromEntries(
  ['VID-01','VID-02','VID-03','VID-04','VID-05','VID-06','VID-07','VID-08','VID-09','AUD-01','AUD-02','AUD-03','AUD-04','AUD-05','AUD-06','AUD-07'].map((t) => [t, 'ALERT_FULL'])
) as Record<SignalType, SignalMode>;
function risk(signals: Array<{ type: SignalType; confidence: number; duration_sec?: number; self_recovered?: boolean }>, modes: Partial<Record<SignalType, SignalMode>> = {}) {
  return evaluateRisk({
    camera_id: 'c', zone_id: 'z', low_image_quality: false, school_hours_active: true, now_ms: Date.now(), model_version: 'm', rule_version: 'r',
    signals: signals.map((s) => ({ ...s, timestamp: new Date().toISOString() })),
    signal_modes: { ...ALL_FULL, ...modes },
  });
}

// ───────────────────────── A. Sổ đăng ký & quản trị trạng thái chức năng ─────────────────────────
describe('A. Sổ đăng ký chức năng (Hồ sơ 00 mục 5)', () => {
  it('IND-01 [D-07] feature-status.json mặc định: mọi mục "Đang phát triển" khi chưa có nghiệm thu', () => {
    const doc = JSON.parse(fs.readFileSync(REPO_FEATURE_FILE, 'utf8'));
    const notDev = doc.features.filter((f: any) => f.status !== 'DEVELOPING');
    expect(notDev.length).toBe(0);
  });
  it('IND-02 [D-07] reset_all_status=LIVE bị từ chối (không nhảy cóc trạng thái)', async () => {
    const c = await makeCtx({ features: 'DEVELOPING' }); await loginAll(c);
    await c.call('R1', 'PUT', '/api/v1/feature-status', { reset_all_status: 'LIVE' });
    expect(c.store.featureStatus.features.filter((f) => f.status === 'LIVE').length).toBe(0);
  });
  it('IND-03 [D-07] môi trường chạy (PILOT) không đổi được bằng API', async () => {
    const c = await makeCtx(); await loginAll(c);
    await c.call('R1', 'PUT', '/api/v1/feature-status', { environment: 'TEST-2' });
    await c.call('R5', 'PUT', '/api/v1/feature-status', { environment: 'TEST-2' });
    expect(c.store.featureStatus.environment).toBe('PILOT');
  });
  it('IND-04 [D-07] vai trò của trường (R1, R5) không được ghi Sổ đăng ký (chỉ QLDA)', async () => {
    const c = await makeCtx({ features: 'DEVELOPING' }); await loginAll(c);
    const r5 = await c.call('R5', 'PUT', '/api/v1/feature-status', { updates: [{ code: 'DASH-01', status: 'READY_FOR_TEST', evidence: 'x' }] });
    expect(r5.status).toBe(403);
  });
  it('IND-05 [D-08] dữ liệu quản trị không được tự chứng nhận HOÀN THÀNH/ĐẠT khi chưa có bằng chứng', () => {
    expect(DEV_WORK_PACKAGES.every((w: any) => w.status === 'COMPLETED')).toBe(false);
    expect(QA_DELIVERABLES.every((w: any) => w.status === 'PASSED')).toBe(false);
    expect(OPS_DELIVERABLES.every((w: any) => w.status === 'COMPLETED')).toBe(false);
    expect(GO_LIVE_CHECKLIST.every((i: any) => i.verified)).toBe(false);
  });
});

// ───────────────────────── B. Bảo mật, xác thực, hợp đồng lỗi ─────────────────────────
describe('B. Bảo mật & hợp đồng API', () => {
  it('IND-10 [D-03] SSE /stream yêu cầu đăng nhập', async () => {
    const c = await makeCtx();
    const status = await new Promise<number>((resolve) => {
      const rq = http.get(`${c.base}/api/v1/stream`, (res) => { resolve(res.statusCode || 0); rq.destroy(); });
      rq.on('error', () => resolve(0));
    });
    expect(status).toBe(401);
  });
  it('IND-11 [D-02] chỉ vai trò được phép mới tiêm sự kiện mô phỏng; R6/R7 bị 403', async () => {
    const c = await makeCtx({ env: 'STAGING' }); await loginAll(c);
    expect((await c.call('R6', 'POST', '/api/v1/events/simulate', {})).status).toBe(403);
    expect((await c.call('R7', 'POST', '/api/v1/events/simulate', {})).status).toBe(403);
  });
  it('IND-12 [D-02] môi trường PILOT không cho tiêm sự kiện mô phỏng', async () => {
    const c = await makeCtx({ env: 'PILOT' }); await loginAll(c);
    const r = await c.call('R1', 'POST', '/api/v1/events/simulate', {});
    expect([401, 403, 404]).toContain(r.status);
    expect(c.store.alerts.filter((a) => !a.is_drill).length).toBe(0);
  });
  it('IND-13 [D-32] đường dẫn API không tồn tại trả JSON 404 có code', async () => {
    const c = await makeCtx();
    const r = await c.call(null, 'GET', '/api/v1/khong-ton-tai');
    expect(r.status).toBe(404);
    expect(typeof r.data.code).toBe('string');
  });
  it('IND-14 [D-32] JSON hỏng trả 400 dạng JSON {code,message,trace_id}', async () => {
    const c = await makeCtx();
    const res = await fetch(`${c.base}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email":' });
    const data = await res.json().catch(() => null);
    expect(res.status).toBe(400);
    expect(data?.code).toBeTruthy();
    expect(data?.trace_id).toBeTruthy();
  });
  it('IND-15 [D-25] khởi tạo lần đầu không được dùng chung một mật khẩu cho cả 7 vai trò', async () => {
    const c = await makeCtx({ users: false });
    c.store.users = [];
    const b = await c.call(null, 'POST', '/api/v1/auth/bootstrap', { passcode: 'Khoi#Tao2026Ok' });
    expect([200, 201]).toContain(b.status);
    const res = await fetch(`${c.base}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'dulieu@truonghoc.vn', password: 'Khoi#Tao2026Ok' }),
    });
    expect(res.status).not.toBe(200);
  });
  it('IND-16 [D-25] hết thời gian khóa thì đếm lại từ đầu (1 lần sai không khóa lại 15 phút)', async () => {
    const c = await makeCtx();
    const key = 'r4@test.vn';
    c.store.loginAttempts.set(key, { count: 5, locked_until: Date.now() - 1000 });
    const res = await fetch(`${c.base}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: key, password: 'sai-mat-khau' }),
    });
    expect(res.status).toBe(401);
  });
  it('IND-17 [D-25] chính sách mật khẩu: tối thiểu 10 ký tự, có chữ và số', async () => {
    const c = await makeCtx(); await loginAll(c, ['R4']);
    const r = await c.call('R4', 'POST', '/api/v1/auth/password', { current_password: PW, new_password: 'abcdef' });
    expect(r.status).toBe(400);
  });
  it('IND-18 [D-25] đổi mật khẩu thu hồi các phiên khác của chính người dùng', async () => {
    const c = await makeCtx();
    const a = await c.login('R4');
    const l2 = await fetch(`${c.base}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'r4@test.vn', password: PW }) });
    const other = (l2.headers.get('set-cookie') || '').split(';')[0];
    const ch = await c.call('R4', 'POST', '/api/v1/auth/password', { current_password: PW, new_password: 'Mat#Khau2026Moi' });
    expect(ch.status).toBe(200);
    const me = await fetch(`${c.base}/api/v1/me`, { headers: { Cookie: other } });
    expect(me.status).toBe(401);
    expect(a).toBeTruthy();
  });
  it('IND-19 [D-33] Idempotency-Key không dùng chéo giữa người dùng khác nhau', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert } = mk(c.store, L2);
    const key = 'khoa-dung-chung-123';
    const a = await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/ack`, {}, { 'Idempotency-Key': key });
    expect(a.status).toBe(200);
    const b = await c.call('R5', 'POST', `/api/v1/alerts/${alert!.id}/ack`, {}, { 'Idempotency-Key': key });
    expect(b.status === 200 && b.data.item?.acknowledged_by === 'u-r4').toBe(false);
  });
  it('IND-20 [D-38] phản hồi API có tiêu đề bảo mật (nosniff, no-store)', async () => {
    const c = await makeCtx();
    const r = await c.call(null, 'GET', '/api/v1/auth/status');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('cache-control') || '').toContain('no-store');
  });
  it('IND-21 [D-25] không tạo/sửa tài khoản với vai trò không hợp lệ', async () => {
    const c = await makeCtx(); await loginAll(c, ['R1']);
    const r = await c.call('R1', 'POST', '/api/v1/users', { email: 'x@test.vn', full_name: 'X', role: 'R99', password: 'Mat#Khau2026Ok' });
    expect(r.status).toBe(400);
    const p = await c.call('R1', 'PATCH', '/api/v1/users/u-r4', { role: 'SUPERADMIN' });
    expect(p.status).toBe(400);
  });
  it('IND-22 [D-21] không lưu/trả mật khẩu camera nhúng trong rtsp_ref', async () => {
    const c = await makeCtx(); await loginAll(c, ['R1']);
    const r = await c.call('R1', 'POST', '/api/v1/cameras', { name: 'Cam test', zone_id: 'zone-courtyard', rtsp_ref: 'rtsp://admin:BiMat123@10.0.0.5/s' });
    expect(JSON.stringify(r.data)).not.toContain('BiMat123');
  });
});

// ───────────────────────── C. Risk Engine (Đặc tả 5.2, 5.3) ─────────────────────────
describe('C. Risk Engine', () => {
  it('IND-30 [D-11] VID-01 (chỉ phát hiện người) không tạo sự kiện', () => {
    expect(risk([{ type: 'VID-01', confidence: 0.9 }]).should_emit).toBe(false);
  });
  it('IND-31 [D-11] VID-08 (vây quanh) đứng một mình không đạt Mức 2 (R-06 cần S2 + VID-08)', () => {
    const r = risk([{ type: 'VID-08', confidence: 0.9 }]);
    expect(r.should_emit && r.level <= 2).toBe(false);
  });
  it('IND-32 [D-11] VID-03 (xô đẩy, giằng co) là S2: đứng một mình → Mức 3 (R-07), không phải Mức 2', () => {
    const r = risk([{ type: 'VID-03', confidence: 0.9, duration_sec: 4 }]);
    expect(r.level).toBe(3);
    expect(r.escalation_stage).toBe('S2');
  });
  it('IND-33 [D-11] VID-04 (đấm, đá) là S3: đứng một mình, tin cậy cao ≥3 giây → Mức 2 (R-04)', () => {
    const r = risk([{ type: 'VID-04', confidence: 0.9, duration_sec: 4 }]);
    expect(r.level).toBe(2);
    expect(r.rule_id).toContain('R-04');
  });
  it('IND-34 [D-11] R-02 yêu cầu nằm bất động từ 20 giây: VID-07 chỉ 5 giây không lên Mức 1', () => {
    const r = risk([{ type: 'VID-04', confidence: 0.9, duration_sec: 4 }, { type: 'VID-07', confidence: 0.9, duration_sec: 5 }]);
    expect(r.level).not.toBe(1);
    const ok = risk([{ type: 'VID-04', confidence: 0.9, duration_sec: 4 }, { type: 'VID-07', confidence: 0.9, duration_sec: 25 }]);
    expect(ok.level).toBe(1);
  });
  it('IND-35 [D-12] tín hiệu SHADOW (từ khóa) không được nâng cảnh báo thật lên Mức 1 (R-01)', () => {
    const r = risk([{ type: 'VID-04', confidence: 0.9, duration_sec: 4 }, { type: 'AUD-06', confidence: 0.9 }], { 'AUD-06': 'SHADOW' });
    expect(r.level).not.toBe(1);
    expect(r.effective_mode).toBe('ALERT_FULL');
  });
  it('IND-36 [D-12] tín hiệu đang OFF không được tham gia quy tắc', () => {
    const r = risk([{ type: 'VID-04', confidence: 0.9, duration_sec: 4 }, { type: 'AUD-02', confidence: 0.9 }], { 'AUD-02': 'OFF' });
    expect(r.level).not.toBe(1);
  });
  it('IND-37 [R-08/R-13] âm thanh hoặc từ khóa đơn lẻ không vượt Mức 3', () => {
    for (const t of ['AUD-01', 'AUD-02', 'AUD-05', 'AUD-06', 'AUD-07'] as SignalType[]) {
      expect(risk([{ type: t, confidence: 0.99 }]).level).toBeGreaterThanOrEqual(3);
    }
  });
});

// ───────────────────────── D. Chế độ tín hiệu, SHADOW, quyền riêng tư ─────────────────────────
describe('D. Chế độ tín hiệu & luồng sự kiện', () => {
  it('IND-40 [D-01] mọi loại tín hiệu mặc định SHADOW (Đặc tả 1.3.8)', () => {
    const s = new AppStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-')), 'x.json'));
    const notShadow = Object.entries(s.signalModes).filter(([, m]) => m !== 'SHADOW');
    expect(notShadow).toEqual([]);
  });
  it('IND-41 [D-01/D-26] SHADOW: không tạo cảnh báo, sự kiện RECORDED_SHADOW và vào hàng đợi gán nhãn', async () => {
    const c = await makeCtx();
    for (const k of Object.keys(c.store.signalModes) as SignalType[]) c.store.signalModes[k] = 'SHADOW';
    const out = c.store.triggerRiskEvent({ camera_id: 'cam-01', signals: L1, actor: c.store.users[0] as any });
    expect(out.alert).toBeNull();
    expect(out.event.state).toBe('RECORDED_SHADOW');
    expect(c.store.labelingQueue.some((q) => q.event_id === out.event.id)).toBe(true);
  });
  it('IND-42 [D-28] Diễn tập vẫn chạy được chuỗi cảnh báo dù tín hiệu đang SHADOW', async () => {
    const c = await makeCtx();
    for (const k of Object.keys(c.store.signalModes) as SignalType[]) c.store.signalModes[k] = 'SHADOW';
    const out = c.store.triggerRiskEvent({ camera_id: 'cam-01', signals: L1, is_drill: true, actor: c.store.users[0] as any });
    expect(out.alert).not.toBeNull();
    expect(out.alert!.is_drill).toBe(true);
  });
  it('IND-43 [D-13] audio từ khu vực chưa duyệt thu âm bị loại (không vào AI, không tạo Mức 1)', async () => {
    const c = await makeCtx();
    const zone = c.store.zones.find((z) => z.id === c.store.cameras.find((x) => x.id === 'cam-02')!.zone_id)!;
    expect(zone.audio_approved).toBe(false);
    const out = mk(c.store, L1, { camera: 'cam-02' });
    expect(out.event.signal_types).not.toContain('AUD-01');
    expect(out.event.level).not.toBe(1);
  });
  it('IND-44 [D-07/D-21] camera không tồn tại → 404 (không âm thầm dùng camera đầu tiên)', async () => {
    const c = await makeCtx({ env: 'STAGING' }); await loginAll(c);
    const r = await c.call('R1', 'POST', '/api/v1/events/simulate', { camera_id: 'cam-khong-co', signals: L2 });
    expect(r.status).toBe(404);
  });
  it('IND-45 [D-14] kiểm tra đầu vào tín hiệu: loại không hợp lệ hoặc độ tin cậy ngoài [0,1] → 400', async () => {
    const c = await makeCtx({ env: 'STAGING' }); await loginAll(c);
    const r = await c.call('R1', 'POST', '/api/v1/events/simulate', { camera_id: 'cam-01', signals: [{ type: 'FOO', confidence: 2 }] });
    expect(r.status).toBe(400);
  });
  it('IND-46 [D-17] không chuyển thẳng SHADOW → ALERT_FULL; loại tín hiệu lạ bị từ chối', async () => {
    const c = await makeCtx(); await loginAll(c);
    const a = await c.call('R2', 'PUT', '/api/v1/signals/VID-04/mode', { mode: 'ALERT_FULL' });
    expect([400, 409]).toContain(a.status);
    const b = await c.call('R2', 'PUT', '/api/v1/signals/FOO/mode', { mode: 'SHADOW' });
    expect([400, 404]).toContain(b.status);
  });
  it('IND-47 [D-17] PILOT: SHADOW → ALERT_LOW chỉ sau tối thiểu 4 tuần SHADOW (Đặc tả 5.5)', async () => {
    const c = await makeCtx({ env: 'PILOT' }); await loginAll(c);
    const a = await c.call('R2', 'PUT', '/api/v1/signals/VID-04/mode', { mode: 'ALERT_LOW' });
    expect(a.status).toBe(409);
  });
  it('IND-48 [D-17] từ khóa AUD-06/07 chỉ được SHADOW hoặc OFF', async () => {
    const c = await makeCtx(); await loginAll(c);
    const r = await c.call('R2', 'PUT', '/api/v1/signals/AUD-06/mode', { mode: 'ALERT_LOW' });
    expect(r.status).toBe(400);
  });
});

// ───────────────────────── E. Máy trạng thái cảnh báo, xác minh, vụ việc ─────────────────────────
describe('E. Cảnh báo, xác minh, vụ việc', () => {
  it('IND-50 [D-10] hạn tiếp nhận theo Đặc tả 6.4: Mức 1 = 60 giây, Mức 2 = 120 giây', async () => {
    const c = await makeCtx();
    const a1 = mk(c.store, L1).alert!;
    const a2 = mk(c.store, L2, { camera: 'cam-03' }).alert!;
    const d1 = (new Date(a1.ack_deadline_at!).getTime() - new Date(a1.created_at).getTime()) / 1000;
    const d2 = (new Date(a2.ack_deadline_at!).getTime() - new Date(a2.created_at).getTime()) / 1000;
    expect(Math.round(d1)).toBe(60);
    expect(Math.round(d2)).toBe(120);
  });
  it('IND-51 [D-10] Mức 3 không đặt hạn tiếp nhận 120 giây (nhắc sau 15 phút); Mức 4 chỉ ghi nhận', () => {
    const s = new AppStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-')), 'x.json'));
    expect(s.escalationPolicy.level1_ack_sla_sec).toBe(60);
    expect((s.escalationPolicy as any).level3_remind_sec).toBe(900);
  });
  it('IND-52 [D-18] không tiếp nhận lại cảnh báo đã tiếp nhận (không ghi đè người tiếp nhận đầu tiên)', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert } = mk(c.store, L2);
    expect((await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/ack`, {})).status).toBe(200);
    const again = await c.call('R5', 'POST', `/api/v1/alerts/${alert!.id}/ack`, {});
    expect(again.status).toBe(409);
    expect(c.store.alerts[0].acknowledged_by).toBe('u-r4');
  });
  it('IND-53 [D-18] không tạm hoãn cảnh báo đã đóng; không hoãn nếu không ở trạng thái NOTIFIED', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert } = mk(c.store, L2);
    alert!.state = 'CLOSED';
    const r = await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/snooze`, { reason: 'thử nghiệm', minutes: 5 });
    expect(r.status).toBe(409);
    expect(alert!.state).toBe('CLOSED');
  });
  it('IND-54 [D-32] tạm hoãn với số phút không hợp lệ trả 400 (không sập 500)', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert } = mk(c.store, L2);
    const r = await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/snooze`, { reason: 'thử nghiệm', minutes: 'abc' });
    expect(r.status).toBe(400);
  });
  it('IND-55 [D-18] kết quả xác minh và mã lý do phải thuộc danh mục', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert, event } = mk(c.store, L2);
    await c.call('R4', 'GET', `/api/v1/evidence/${event.evidence_id}/stream`);
    expect((await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/verify`, { verify_result: 'HACKED' })).status).toBe(400);
    expect((await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/verify`, { verify_result: 'FALSE_POSITIVE', reason_code: 'ZZ-99' })).status).toBe(400);
  });
  it('IND-56 [D-19] điều kiện "đã mở bằng chứng" tính theo từng người xác minh', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert, event } = mk(c.store, L2);
    await c.call('R5', 'GET', `/api/v1/evidence/${event.evidence_id}/stream`); // người khác mở
    const r = await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/verify`, { verify_result: 'CONFIRMED' });
    expect(r.status).toBe(400);
  });
  it('IND-57 [D-18] không xác minh lại cảnh báo đã đóng (không mở lại ngầm)', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert, event } = mk(c.store, L2);
    await c.call('R4', 'GET', `/api/v1/evidence/${event.evidence_id}/stream`);
    const fp = await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/verify`, { verify_result: 'FALSE_POSITIVE', reason_code: 'FP-01' });
    expect(fp.status).toBe(200);
    expect(c.store.alerts[0].state).toBe('CLOSED');
    const again = await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/verify`, { verify_result: 'CONFIRMED' });
    expect(again.status).toBe(409);
    expect(c.store.alerts[0].state).toBe('CLOSED');
  });
  it('IND-58 [D-18] tạo vụ việc không được đưa cảnh báo chưa xác minh sang CASE_LINKED', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert } = mk(c.store, L1);
    await c.call('R4', 'POST', '/api/v1/cases', { title: 'Thử', alert_id: alert!.id });
    expect(c.store.alerts[0].state).not.toBe('CASE_LINKED');
  });
  it('IND-59 [D-20] CONFIRMED tự tạo/liên kết vụ việc; đóng vụ việc thì cảnh báo liên kết được đóng', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert, event } = mk(c.store, L1);
    await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/ack`, {});
    await c.call('R4', 'GET', `/api/v1/evidence/${event.evidence_id}/stream`);
    const v = await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/verify`, { verify_result: 'CONFIRMED', reason_code: 'CF-01' });
    expect(v.status).toBe(200);
    const a = c.store.alerts[0];
    expect(a.case_id).toBeTruthy();
    expect(a.state).toBe('CASE_LINKED');
    const caseId = a.case_id!;
    expect((await c.call('R5', 'POST', `/api/v1/cases/${caseId}/transition`, { target_state: 'IN_PROGRESS' })).status).toBe(200);
    expect((await c.call('R5', 'POST', `/api/v1/cases/${caseId}/transition`, { target_state: 'CLOSED', final_outcome: 'Đã xử lý xong' })).status).toBe(200);
    expect(c.store.alerts[0].state).toBe('CLOSED');
  });
  it('IND-60 [D-20] INCONCLUSIVE + CREATE_CASE tạo vụ việc OPEN; NEED_ONSITE_CHECK tạo nhiệm vụ kiểm tra hiện trường', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert } = mk(c.store, L2);
    const v = await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/verify`, { verify_result: 'NEED_ONSITE_CHECK', reason_code: 'IN-04' });
    expect(v.status).toBe(200);
    expect(c.store.alerts[0].actions.some((x) => x.action === 'ONSITE_CHECK_REQUESTED')).toBe(true);
    const b = mk(c.store, L2, { camera: 'cam-03' }).alert!;
    await c.call('R4', 'POST', `/api/v1/alerts/${b.id}/verify`, { verify_result: 'INCONCLUSIVE', reason_code: 'IN-01', follow_up_action: 'CREATE_CASE' });
    expect(c.store.cases.some((k) => k.state === 'OPEN' && k.linked_alert_ids.includes(b.id))).toBe(true);
  });
  it('IND-61 [D-30] danh sách cảnh báo ưu tiên theo mức (Mức 1 cũ vẫn đứng trước Mức 4 mới)', async () => {
    const c = await makeCtx(); await loginAll(c);
    const a1 = mk(c.store, L1).alert!;
    a1.created_at = new Date(Date.now() - 600000).toISOString();
    live(c.store, 'AUD-03');
    c.store.triggerRiskEvent({ camera_id: 'cam-03', signals: [{ type: 'AUD-03', confidence: 0.9 }], actor: c.store.users[0] as any });
    const list = (await c.call('R4', 'GET', '/api/v1/alerts')).data.items;
    expect(list[0].level).toBe(1);
  });
  it('IND-62 [D-18] ghi hành động chỉ cho phép người nhận việc là tài khoản có thật', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert } = mk(c.store, L2);
    const r = await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/actions`, { action: 'CONTACT', assigned_to: 'Người không tồn tại' });
    expect(r.status).toBe(400);
  });
});

// ───────────────────────── F. Bộ định thời (leo thang, tạm hoãn, bảo trì, nhắc) ─────────────────────────
describe('F. Bộ định thời phía máy chủ (tick)', () => {
  it('IND-70 [D-05] Mức 1 không ai tiếp nhận: leo thang đúng mốc 60/120/180 giây rồi ESCALATION_EXHAUSTED', async () => {
    const c = await makeCtx();
    const { alert } = mk(c.store, L1);
    const t0 = new Date(alert!.created_at).getTime();
    expect(typeof (c.store as any).tick).toBe('function');
    (c.store as any).tick(t0 + 30_000);
    expect(alert!.state).toBe('NOTIFIED');
    (c.store as any).tick(t0 + 61_000);
    expect(alert!.state).toBe('ESCALATED');
    (c.store as any).tick(t0 + 121_000);
    expect(alert!.escalation_step_index).toBeGreaterThanOrEqual(3);
    (c.store as any).tick(t0 + 181_000);
    expect(alert!.state).toBe('ESCALATION_EXHAUSTED');
    (c.store as any).tick(t0 + 400_000);
    expect(alert!.state).toBe('ESCALATION_EXHAUSTED'); // không tự đóng
  });
  it('IND-71 [D-05] đã tiếp nhận thì dừng leo thang', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert } = mk(c.store, L1);
    const t0 = new Date(alert!.created_at).getTime();
    await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/ack`, {});
    (c.store as any).tick(t0 + 200_000);
    expect(alert!.state).toBe('ACKNOWLEDGED');
  });
  it('IND-72 [D-05] Mức 1 đã tiếp nhận nhưng chưa xác minh sau 120 giây → nhắc và báo người dự phòng', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert } = mk(c.store, L1);
    await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/ack`, {});
    const ackMs = new Date(alert!.acknowledged_at!).getTime();
    (c.store as any).tick(ackMs + 121_000);
    expect(alert!.unverified_reminded).toBe(true);
  });
  it('IND-73 [D-05] tạm hoãn tự hết hạn và quay về NOTIFIED', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert } = mk(c.store, L2);
    const r = await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/snooze`, { reason: 'đang kiểm tra', minutes: 5 });
    expect(r.status).toBe(200);
    (c.store as any).tick(Date.now() + 6 * 60_000);
    expect(alert!.state).toBe('NOTIFIED');
  });
  it('IND-74 [D-05/D-21] bảo trì camera có thời hạn tự hết hạn', async () => {
    const c = await makeCtx(); await loginAll(c);
    const r = await c.call('R1', 'POST', '/api/v1/cameras/cam-01/maintenance', { duration_minutes: 1 });
    expect(r.status).toBe(200);
    (c.store as any).tick(Date.now() + 120_000);
    expect(c.store.cameras.find((x) => x.id === 'cam-01')!.state).not.toBe('MAINTENANCE');
  });
  it('IND-75 [D-21] bảo trì với thời lượng không hợp lệ → 400 (không 500)', async () => {
    const c = await makeCtx(); await loginAll(c);
    expect((await c.call('R1', 'POST', '/api/v1/cameras/cam-01/maintenance', { duration_minutes: 'abc' })).status).toBe(400);
  });
});

// ───────────────────────── G. Bằng chứng, lưu trữ, duyệt hai người ─────────────────────────
describe('G. Bằng chứng, lưu giữ, duyệt hai người', () => {
  it('IND-80 [D-15] thời hạn lưu theo loại: diễn tập 30 ngày, SHADOW chưa gán nhãn 7 ngày', async () => {
    const c = await makeCtx();
    const d = mk(c.store, L1, { drill: true });
    const days = (e: string) => (new Date(e).getTime() - Date.now()) / 86400000;
    const evd = c.store.evidence.find((x) => x.id === d.event.evidence_id)!;
    expect(Math.round(days(evd.expires_at))).toBe(30);
    for (const k of Object.keys(c.store.signalModes) as SignalType[]) c.store.signalModes[k] = 'SHADOW';
    const s = c.store.triggerRiskEvent({ camera_id: 'cam-01', signals: L1, actor: c.store.users[0] as any });
    expect(Math.round(days(c.store.evidence.find((x) => x.id === s.event.evidence_id)!.expires_at))).toBe(7);
  });
  it('IND-81 [D-15] clip của vụ việc đã đóng được giữ thêm 12 tháng (không xóa sau 7 ngày)', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { alert, event } = mk(c.store, L1);
    await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/ack`, {});
    await c.call('R4', 'GET', `/api/v1/evidence/${event.evidence_id}/stream`);
    await c.call('R4', 'POST', `/api/v1/alerts/${alert!.id}/verify`, { verify_result: 'CONFIRMED', reason_code: 'CF-01' });
    const caseId = c.store.alerts[0].case_id!;
    await c.call('R5', 'POST', `/api/v1/cases/${caseId}/transition`, { target_state: 'IN_PROGRESS' });
    await c.call('R5', 'POST', `/api/v1/cases/${caseId}/transition`, { target_state: 'CLOSED', final_outcome: 'Đã xử lý xong' });
    const r = (c.store as any).runStorageCleanup(c.store.users[4], Date.now() + 8 * 86400000);
    expect(r.deleted_count).toBe(0);
    expect(c.store.evidence.some((e) => e.id === event.evidence_id)).toBe(true);
  });
  it('IND-82 [D-19] bằng chứng quá hạn lưu không còn xem được', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { event } = mk(c.store, L2);
    const evd = c.store.evidence.find((e) => e.id === event.evidence_id)!;
    evd.expires_at = new Date(Date.now() - 1000).toISOString();
    const r = await c.call('R4', 'GET', `/api/v1/evidence/${evd.id}/stream`);
    expect([404, 410]).toContain(r.status);
  });
  it('IND-83 [D-16] yêu cầu tải clip bắt buộc có lý do', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { event } = mk(c.store, L2);
    const r = await c.call('R4', 'POST', `/api/v1/evidence/${event.evidence_id}/download-requests`, {});
    expect(r.status).toBe(400);
  });
  it('IND-84 [D-16] người duyệt phải thuộc vai trò được phép theo ma trận 9.2 (R1 không duyệt tải clip; R5 không duyệt vùng che)', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { event } = mk(c.store, L2);
    const dl = await c.call('R4', 'POST', `/api/v1/evidence/${event.evidence_id}/download-requests`, { reason: 'Phục vụ xác minh' });
    expect(dl.status).toBe(202);
    expect((await c.call('R1', 'POST', `/api/v1/approvals/${dl.data.approval.id}/decision`, { approved: true })).status).toBe(403);
    const pm = await c.call('R1', 'PUT', '/api/v1/cameras/cam-01/privacy-masks', { privacy_masks: [{ id: 'pm-x', label: 'Cửa sổ', x: 1, y: 1, w: 5, h: 5 }] });
    expect(pm.status).toBe(202);
    expect((await c.call('R5', 'POST', `/api/v1/approvals/${pm.data.approval.id}/decision`, { approved: true })).status).toBe(403);
  });
  it('IND-85 [D-16] người yêu cầu (R4) xem được trạng thái yêu cầu của mình', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { event } = mk(c.store, L2);
    await c.call('R4', 'POST', `/api/v1/evidence/${event.evidence_id}/download-requests`, { reason: 'Phục vụ xác minh' });
    const r = await c.call('R4', 'GET', '/api/v1/approvals');
    expect(r.status).toBe(200);
    expect(r.data.items.length).toBe(1);
  });
  it('IND-86 [D-16] duyệt tải xong phát liên kết có chữ ký, hết hạn ngắn, dùng một lần, chỉ người yêu cầu dùng được', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { event } = mk(c.store, L2);
    const dl = await c.call('R4', 'POST', `/api/v1/evidence/${event.evidence_id}/download-requests`, { reason: 'Phục vụ xác minh' });
    const dec = await c.call('R2', 'POST', `/api/v1/approvals/${dl.data.approval.id}/decision`, { approved: true });
    expect(dec.status).toBe(200);
    const token = dec.data.item.payload?.download_token;
    expect(typeof token).toBe('string');
    expect((await c.call('R5', 'GET', `/api/v1/evidence/${event.evidence_id}/download?token=${token}`)).status).toBe(403);
    const ok = await c.call('R4', 'GET', `/api/v1/evidence/${event.evidence_id}/download?token=${token}`);
    expect(ok.status).toBe(200);
    expect(ok.data.watermark_text).toContain('Người dùng R4');
    expect(c.store.evidenceAccessLogs.some((l) => l.action === 'DOWNLOAD_SIGNED')).toBe(true);
    expect((await c.call('R4', 'GET', `/api/v1/evidence/${event.evidence_id}/download?token=${token}`)).status).toBe(410);
  });
  it('IND-87 [D-35] chính sách lưu: giá trị không hợp lệ (âm, 0, không phải số) bị từ chối', async () => {
    const c = await makeCtx(); await loginAll(c);
    expect((await c.call('R2', 'PUT', '/api/v1/retention-policy', { clip_days: -1 })).status).toBe(400);
    expect((await c.call('R2', 'PUT', '/api/v1/retention-policy', { drill_days: 'vô hạn' })).status).toBe(400);
  });
  it('IND-88 [D-34] chính sách leo thang: kiểm tra giá trị, bỏ khóa lạ, có phiên bản và nhật ký', async () => {
    const c = await makeCtx(); await loginAll(c);
    expect((await c.call('R5', 'PUT', '/api/v1/escalation-policy', { level1_ack_sla_sec: -5 })).status).toBe(400);
    const ok = await c.call('R5', 'PUT', '/api/v1/escalation-policy', { level1_ack_sla_sec: 60, hack: 'x' });
    expect(ok.status).toBe(200);
    expect(ok.data.policy.hack).toBeUndefined();
    expect(ok.data.policy.version).toBeGreaterThan(1);
    expect(c.store.auditLog.some((a) => a.action === 'ESCALATION_POLICY_UPDATED')).toBe(true);
  });
});

// ───────────────────────── H. Camera, khu vực, xem trực tiếp ─────────────────────────
describe('H. Camera & khu vực', () => {
  it('IND-90 [D-21] không sửa tay trạng thái camera (không giả mạo ONLINE) và có nhật ký thay đổi', async () => {
    const c = await makeCtx(); await loginAll(c);
    const cam = c.store.cameras.find((x) => x.id === 'cam-01')!;
    cam.state = 'OFFLINE';
    await c.call('R1', 'PATCH', '/api/v1/cameras/cam-01', { state: 'ONLINE', name: 'CAM-01 đổi tên' });
    expect(cam.state).toBe('OFFLINE');
    expect(c.store.auditLog.some((a) => a.action === 'CAMERA_UPDATED')).toBe(true);
  });
  it('IND-91 [D-21] camera mới thêm chưa có kết nối thì trạng thái UNKNOWN (không ONLINE)', async () => {
    const c = await makeCtx(); await loginAll(c);
    const r = await c.call('R1', 'POST', '/api/v1/cameras', { name: 'Cam mới', zone_id: 'zone-courtyard', rtsp_ref: 'rtsp://vlan10-cam.local/stream/new' });
    expect(r.status).toBe(201);
    expect(r.data.item.state).toBe('UNKNOWN');
  });
  it('IND-92 [D-21] camera mới phải thuộc khu vực có thật', async () => {
    const c = await makeCtx(); await loginAll(c);
    const r = await c.call('R1', 'POST', '/api/v1/cameras', { name: 'Cam', zone_id: 'zone-ma', rtsp_ref: 'rtsp://vlan10-cam.local/stream/x' });
    expect(r.status).toBe(400);
  });
  it('IND-93 [D-21] xem trực tiếp camera đang OFFLINE bị từ chối (không phát ảnh tĩnh như trực tiếp)', async () => {
    const c = await makeCtx(); await loginAll(c);
    c.store.cameras.find((x) => x.id === 'cam-01')!.state = 'OFFLINE';
    const r = await c.call('R4', 'GET', '/api/v1/cameras/cam-01/live-session');
    expect(r.status).toBe(409);
  });
  it('IND-94 [D-21] mọi lượt xem trực tiếp đều ghi nhật ký (không chỉ R1)', async () => {
    const c = await makeCtx(); await loginAll(c);
    c.store.cameras.find((x) => x.id === 'cam-01')!.state = 'ONLINE';
    const r = await c.call('R4', 'GET', '/api/v1/cameras/cam-01/live-session');
    expect(r.status).toBe(200);
    expect(c.store.auditLog.some((a) => a.action === 'LIVE_VIEWED' && a.actor_id === 'u-r4')).toBe(true);
  });
  it('IND-95 [D-21] giới hạn kết nối camera được thực thi (CAM-08)', async () => {
    const c = await makeCtx(); await loginAll(c);
    const cam = c.store.cameras.find((x) => x.id === 'cam-01')!;
    cam.state = 'ONLINE'; cam.max_connections = 1; cam.active_connections = 0;
    const a = await c.call('R4', 'GET', '/api/v1/cameras/cam-01/live-session');
    expect(a.status).toBe(200);
    const b = await c.call('R5', 'GET', '/api/v1/cameras/cam-01/live-session');
    expect(b.status).toBe(429);
  });
  it('IND-96 [D-36] đổi quyền thu âm của khu vực phải có nhật ký; gán camera đồng bộ hai chiều', async () => {
    const c = await makeCtx(); await loginAll(c);
    // Quyền thu âm là quyết định chính sách của nhà trường (R2/R5), không phải của quản trị kỹ thuật (R1)
    expect((await c.call('R1', 'PATCH', '/api/v1/zones/zone-gate', { audio_approved: true })).status).toBe(403);
    const r = await c.call('R2', 'PATCH', '/api/v1/zones/zone-gate', { audio_approved: true });
    expect(r.status).toBe(200);
    expect(c.store.auditLog.some((a) => a.action === 'ZONE_UPDATED')).toBe(true);
    await c.call('R1', 'PATCH', '/api/v1/zones/zone-courtyard', { camera_ids: ['cam-01', 'cam-03'] });
    expect(c.store.cameras.find((x) => x.id === 'cam-03')!.zone_id).toBe('zone-courtyard');
  });
});

// ───────────────────────── I. Trực ca & thông báo ─────────────────────────
const shift = (user: string, role: RoleCode, backup = false) => ({
  id: `s-${user}`, user_id: user, user_name: `Người dùng ${role}`, role, shift_label: 'Ca', start_at: new Date(Date.now() - 3600e3).toISOString(),
  end_at: new Date(Date.now() + 3600e3).toISOString(), is_backup: backup, checked_in: false, checked_in_at: null, readiness_passed: false, handover_note: null,
});
describe('I. Trực ca, sẵn sàng, bàn giao', () => {
  it('IND-100 [D-24] nhận ca khi không có ca của mình → từ chối, không chiếm ca của người khác', async () => {
    const c = await makeCtx(); await loginAll(c);
    c.store.dutyShifts = [shift('u-r5', 'R5', true)] as any;
    const r = await c.call('R4', 'POST', '/api/v1/duty/check-in', {});
    expect([404, 409]).toContain(r.status);
    expect(c.store.dutyShifts[0].checked_in).toBe(false);
  });
  it('IND-101 [D-24] sẵn sàng phải có đăng ký Web Push hợp lệ (không chỉ tin cờ do máy khách gửi)', async () => {
    const c = await makeCtx(); await loginAll(c);
    c.store.dutyShifts = [shift('u-r4', 'R4')] as any;
    const r = await c.call('R4', 'POST', '/api/v1/duty/check-in', {});
    expect(r.data.readiness_passed).toBe(false);
    await c.call('R4', 'POST', '/api/v1/push/subscriptions', { endpoint: 'https://push.example.org/sub/abc' });
    const r2 = await c.call('R4', 'POST', '/api/v1/duty/check-in', { audio_ok: true, push_ok: true });
    expect(r2.data.readiness_passed).toBe(true);
  });
  it('IND-102 [D-24] đăng ký push: endpoint phải là URL https hợp lệ (không điền giá trị demo)', async () => {
    const c = await makeCtx(); await loginAll(c);
    expect((await c.call('R4', 'POST', '/api/v1/push/subscriptions', {})).status).toBe(400);
    expect((await c.call('R4', 'POST', '/api/v1/push/subscriptions', { endpoint: 'khong-phai-url' })).status).toBe(400);
  });
  it('IND-103 [D-24] gửi thử Web Push không báo "delivered: true" khi chưa có đăng ký nào', async () => {
    const c = await makeCtx(); await loginAll(c);
    const r = await c.call('R4', 'POST', '/api/v1/push/test', {});
    expect(r.data.delivered).not.toBe(true);
  });
  it('IND-104 [D-24] cập nhật lịch trực không thể giả mạo cờ đã nhận ca / sẵn sàng', async () => {
    const c = await makeCtx(); await loginAll(c);
    const forged = { ...shift('u-r4', 'R4'), checked_in: true, readiness_passed: true, checked_in_at: new Date().toISOString() };
    await c.call('R5', 'PUT', '/api/v1/duty-schedule', { items: [forged] });
    expect(c.store.dutyShifts.length).toBe(1);
    expect(c.store.dutyShifts[0].checked_in).toBe(false);
    expect(c.store.dutyShifts[0].readiness_passed).toBe(false);
  });
  it('IND-105 [D-24] chỉ đúng người nhận ca được xác nhận bàn giao', async () => {
    const c = await makeCtx(); await loginAll(c);
    const h = await c.call('R4', 'POST', '/api/v1/duty/handover', { note: 'Bàn giao', incoming_user_id: 'u-r5' });
    expect(h.status).toBe(201);
    expect((await c.call('R1', 'POST', `/api/v1/duty/handover/${h.data.item.id}/confirm`, {})).status).toBe(403);
    expect((await c.call('R5', 'POST', `/api/v1/duty/handover/${h.data.item.id}/confirm`, {})).status).toBe(200);
  });
  it('IND-106 [D-24] bàn giao: người nhận phải là tài khoản có thật và khác người giao', async () => {
    const c = await makeCtx(); await loginAll(c);
    expect((await c.call('R4', 'POST', '/api/v1/duty/handover', { incoming_user_id: 'u-khong-co' })).status).toBe(400);
    expect((await c.call('R4', 'POST', '/api/v1/duty/handover', { incoming_user_id: 'u-r4' })).status).toBe(400);
  });
  it('IND-107 [D-24] "Không có người trực sẵn sàng" không sinh cảnh báo kỹ thuật trùng lặp', async () => {
    const c = await makeCtx(); await loginAll(c);
    await c.call('R4', 'POST', '/api/v1/duty/readiness-check', {});
    await c.call('R4', 'POST', '/api/v1/duty/readiness-check', {});
    expect(c.store.alerts.filter((a) => a.rule_id === 'NOT-05' && a.state !== 'CLOSED').length).toBe(1);
  });
});

// ───────────────────────── J. Fail-visible: Dashboard & sự cố hệ thống ─────────────────────────
describe('J. Hiển thị suy giảm (fail-visible)', () => {
  it('IND-110 [D-22] không có camera nào → không hiển thị MONITORED', async () => {
    const c = await makeCtx(); await loginAll(c);
    c.store.cameras = [];
    const r = await c.call('R4', 'GET', '/api/v1/dashboard/summary');
    expect(r.data.monitoring_status).not.toBe('MONITORED');
  });
  it('IND-111 [D-22] mọi camera mất kết nối → NOT_MONITORED (Mất khả năng giám sát)', async () => {
    const c = await makeCtx(); await loginAll(c);
    for (const cam of c.store.cameras) cam.state = 'OFFLINE';
    const r = await c.call('R4', 'GET', '/api/v1/dashboard/summary');
    expect(r.data.monitoring_status).toBe('NOT_MONITORED');
  });
  it('IND-112 [D-22] AI Worker suy giảm thì không hiển thị FPS/tải cố định như đang chạy', async () => {
    const c = await makeCtx(); await loginAll(c);
    c.store.components.find((x) => x.id === 'c06')!.status = 'DEGRADED';
    const r = await c.call('R4', 'GET', '/api/v1/dashboard/summary');
    expect(r.data.ai_status.status).toBe('DEGRADED');
    expect(r.data.ai_status.tier1_fps).toBe(0);
  });
  it('IND-113 [D-23] mất camera / dừng AI sinh cảnh báo kỹ thuật (không chỉ sự cố)', async () => {
    const c = await makeCtx({ env: 'STAGING' }); await loginAll(c);
    await c.call('R1', 'POST', '/api/v1/system/simulate-fault', { fault_type: 'CAMERA_OFFLINE', target_id: 'cam-01' });
    expect(c.store.alerts.some((a) => a.kind === 'TECHNICAL' && a.camera_id === 'cam-01')).toBe(true);
    await c.call('R1', 'POST', '/api/v1/system/simulate-fault', { fault_type: 'AI_WORKER_STOP' });
    expect(c.store.alerts.some((a) => a.kind === 'TECHNICAL' && /AI/.test(a.explanation_vi))).toBe(true);
  });
  it('IND-114 [D-23] tiêm lỗi giả lập bị chặn ở PILOT', async () => {
    const c = await makeCtx({ env: 'PILOT' }); await loginAll(c);
    const r = await c.call('R1', 'POST', '/api/v1/system/simulate-fault', { fault_type: 'CAMERA_OFFLINE', target_id: 'cam-01' });
    expect([403, 404]).toContain(r.status);
    expect(c.store.cameras.find((x) => x.id === 'cam-01')!.state).not.toBe('OFFLINE');
  });
});

// ───────────────────────── K. Gán nhãn, chỉ số chất lượng, Replay, Diễn tập, Báo cáo ─────────────────────────
describe('K. Gán nhãn & đánh giá chất lượng AI', () => {
  it('IND-120 [D-04] chỉ số chất lượng không được bịa: chưa có nhãn → "chưa đủ dữ liệu", không "GO"', async () => {
    const c = await makeCtx(); await loginAll(c);
    const r = await c.call('R3', 'GET', '/api/v1/metrics/quality');
    expect(r.status).toBe(200);
    expect(r.data.sample_size).toBe(0);
    expect(r.data.cohen_kappa).toBeNull();
    expect((r.data.gonogo_13_indicators || []).some((i: any) => i.passed === true)).toBe(false);
    expect(r.data.g0_decision).not.toBe('GO');
  });
  it('IND-121 [D-26] Replay chạy lại Risk Engine trên sự kiện đã lưu (không trả số cố định 120)', async () => {
    const c = await makeCtx(); await loginAll(c);
    for (let i = 0; i < 3; i++) mk(c.store, L2, { camera: i % 2 ? 'cam-01' : 'cam-03' });
    const r = await c.call('R3', 'POST', '/api/v1/replay', { rule_id: 'R-04' });
    expect(r.status).toBe(200);
    expect(r.data.events_tested).toBe(3);
    expect(r.data.deterministic).toBe(true);
  });
  it('IND-122 [D-26] bộ dữ liệu: số lượng lấy từ dữ liệu thật, không phải hằng số', async () => {
    const c = await makeCtx(); await loginAll(c);
    const r = await c.call('R3', 'GET', '/api/v1/datasets');
    const total = (r.data.splits || []).reduce((a: number, s: any) => a + s.count, 0);
    expect(total).toBe(c.store.labelingQueue.length);
  });
  it('IND-123 [D-26] gán nhãn không điền giá trị mặc định bịa; có nhãn "Không rõ" và mã lý do khi chọn "Sai"', async () => {
    const c = await makeCtx(); await loginAll(c);
    c.store.labelingQueue = [{ id: 'lbl-1', event_id: 'evt-1', camera_id: 'cam-01', zone_id: 'zone-courtyard', dataset_split: 'DEV', predicted_signals: ['VID-04'], predicted_level: 2, label_a: null, label_b: null, created_at: new Date().toISOString() }] as any;
    expect((await c.call('R3', 'POST', '/api/v1/labeling/events/lbl-1', {})).status).toBe(400);
    expect((await c.call('R3', 'POST', '/api/v1/labeling/events/lbl-1', { label: 'INCORRECT' })).status).toBe(400); // thiếu mã lý do
    const ok = await c.call('R3', 'POST', '/api/v1/labeling/events/lbl-1', { label: 'UNSURE', start_sec: 3, end_sec: 9 });
    expect(ok.status).toBe(200);
  });
  it('IND-124 [D-26] sự kiện SHADOW được chuyển LABELED sau khi gán nhãn', async () => {
    const c = await makeCtx(); await loginAll(c);
    for (const k of Object.keys(c.store.signalModes) as SignalType[]) c.store.signalModes[k] = 'SHADOW';
    const out = c.store.triggerRiskEvent({ camera_id: 'cam-01', signals: L2, actor: c.store.users[0] as any });
    const q = c.store.labelingQueue.find((x) => x.event_id === out.event.id)!;
    const r = await c.call('R3', 'POST', `/api/v1/labeling/events/${q.id}`, { label: 'CORRECT', signal: 'VID-04', start_sec: 2, end_sec: 8 });
    expect(r.status).toBe(200);
    expect(c.store.events.find((e) => e.id === out.event.id)!.state).toBe('LABELED');
  });
  it('IND-125 [D-26] báo AI bỏ sót được lưu lại và truy xuất được; thiếu camera → 400', async () => {
    const c = await makeCtx(); await loginAll(c);
    expect((await c.call('R3', 'POST', '/api/v1/labeling/missed-reports', { description: 'x' })).status).toBe(400);
    const p = await c.call('R3', 'POST', '/api/v1/labeling/missed-reports', { camera_id: 'cam-01', occurred_at: new Date().toISOString(), description: 'Có xô đẩy không báo' });
    expect(p.status).toBe(201);
    const g = await c.call('R3', 'GET', '/api/v1/labeling/missed-reports');
    expect(g.data.items?.length).toBe(1);
  });
  it('IND-126 [D-27] mã lý do Phụ lục A khớp Đặc tả', () => {
    const fp = Object.fromEntries(APPENDIX_A_REASON_CODES.FALSE_POSITIVE.map((x) => [x.code, x.label]));
    expect(fp['FP-03']).toMatch(/Múa/);
    expect(fp['FP-04']).toMatch(/Ôm/);
    expect(fp['FP-06']).toMatch(/Vấp/);
    expect(fp['FP-09']).toMatch(/Chuông/);
    expect(fp['FP-12']).toMatch(/Hình ảnh kém/);
    expect(fp['FP-14']).toMatch(/Lỗi hệ thống/);
    const inc = Object.fromEntries(APPENDIX_A_REASON_CODES.INCONCLUSIVE.map((x) => [x.code, x.label]));
    expect(inc['IN-04']).toMatch(/hiện trường/);
  });
});

describe('L. Diễn tập & báo cáo', () => {
  it('IND-130 [D-28] số đo diễn tập lấy từ thao tác thật; chưa tiếp nhận thì không bịa 11200/28500 ms', async () => {
    const c = await makeCtx(); await loginAll(c);
    const d = await c.call('R4', 'POST', '/api/v1/drills', { title: 'Thử', camera_id: 'cam-01', target_level: 1 });
    expect(d.status).toBe(201);
    const done = await c.call('R4', 'POST', `/api/v1/drills/${d.data.drill.id}/complete`, {});
    expect(done.data.item.acknowledged_ms).toBeNull();
    expect(done.data.item.verified_ms).toBeNull();
  });
  it('IND-131 [D-28] diễn tập Mức 3 tạo đúng cảnh báo Mức 3 (hoặc bị từ chối), không âm thầm thành Mức 1', async () => {
    const c = await makeCtx(); await loginAll(c);
    const d = await c.call('R4', 'POST', '/api/v1/drills', { title: 'Thử mức 3', camera_id: 'cam-01', target_level: 3 });
    if (d.status === 201) expect(d.data.alert.level).toBe(3); else expect(d.status).toBe(400);
  });
  it('IND-132 [D-29] báo cáo không đếm diễn tập, tôn trọng khoảng thời gian, không có số trung vị bịa', async () => {
    const c = await makeCtx(); await loginAll(c);
    mk(c.store, L1);
    mk(c.store, L1, { drill: true, camera: 'cam-03' });
    const all = await c.call('R5', 'GET', '/api/v1/reports/alerts');
    expect(all.data.by_level.reduce((a: number, b: any) => a + b.count, 0)).toBe(1);
    expect(all.data.summary.median_ack_sec).not.toBe(14.2);
    const past = await c.call('R5', 'GET', '/api/v1/reports/alerts?from=2000-01-01T00:00:00%2B07:00&to=2000-01-02T00:00:00%2B07:00');
    expect(past.data.by_level.reduce((a: number, b: any) => a + b.count, 0)).toBe(0);
  });
});

// ───────────────────────── M. Phân quyền theo ma trận 9.2 & hợp đồng ─────────────────────────
describe('M. Ma trận quyền & hợp đồng', () => {
  it('IND-140 [D-31] R4 (người trực) xem được chi tiết sự kiện (VER-01)', async () => {
    const c = await makeCtx(); await loginAll(c);
    const { event } = mk(c.store, L2);
    expect((await c.call('R4', 'GET', `/api/v1/events/${event.id}`)).status).toBe(200);
  });
  it('IND-141 [D-31] R3 xem được clip SHADOW để gán nhãn nhưng không xem clip của cảnh báo thật', async () => {
    const c = await makeCtx(); await loginAll(c);
    for (const k of Object.keys(c.store.signalModes) as SignalType[]) c.store.signalModes[k] = 'SHADOW';
    const sh = c.store.triggerRiskEvent({ camera_id: 'cam-01', signals: L2, actor: c.store.users[0] as any });
    expect((await c.call('R3', 'GET', `/api/v1/evidence/${sh.event.evidence_id}/stream`)).status).toBe(200);
    const real = mk(c.store, L1, { camera: 'cam-03' });
    expect((await c.call('R3', 'GET', `/api/v1/evidence/${real.event.evidence_id}/stream`)).status).toBe(403);
  });
  it('IND-142 [D-31] R2 và R5 được quản lý khu vực trong phạm vi (ma trận 9.2: G)', async () => {
    const c = await makeCtx(); await loginAll(c);
    expect((await c.call('R2', 'PATCH', '/api/v1/zones/zone-gate', { name: 'Cổng chính (R2)' })).status).toBe(200);
    expect((await c.call('R5', 'PATCH', '/api/v1/zones/zone-gate', { name: 'Cổng chính (R5)' })).status).toBe(200);
  });
  it('IND-143 [D-31] tên vai trò R6 là "Người giám sát" theo Đặc tả 9.1', () => {
    expect(ROLE_LABELS.R6).toMatch(/giám sát/i);
  });
  it('IND-144 [D-41] danh sách hỗ trợ phân trang limit/cursor (Hồ sơ 00, 9.1)', async () => {
    const c = await makeCtx(); await loginAll(c);
    for (let i = 0; i < 3; i++) mk(c.store, L2, { camera: i % 2 ? 'cam-01' : 'cam-03' });
    const r = await c.call('R5', 'GET', '/api/v1/events?limit=2');
    expect(r.data.items.length).toBe(2);
    expect(r.data.next_cursor).toBeTruthy();
    const r2 = await c.call('R5', 'GET', `/api/v1/events?limit=2&cursor=${encodeURIComponent(r.data.next_cursor)}`);
    expect(r2.data.items.length).toBe(1);
  });
  it('IND-145 [D-37] giao việc vụ việc cho tài khoản không tồn tại bị từ chối; báo thủ công được ghi nhật ký', async () => {
    const c = await makeCtx(); await loginAll(c);
    const m = await c.call('R4', 'POST', '/api/v1/manual-reports', { title: 'Sự việc ngoài camera', description: 'Mô tả', zone_id: 'zone-courtyard' });
    expect(m.status).toBe(201);
    expect(c.store.auditLog.some((a) => a.action === 'MANUAL_REPORT_CREATED')).toBe(true);
    expect((await c.call('R5', 'PATCH', `/api/v1/cases/${m.data.item.id}`, { assignee_id: 'u-ma' })).status).toBe(404);
    expect((await c.call('R4', 'POST', '/api/v1/manual-reports', { title: 'x', description: 'y', zone_id: 'zone-ma' })).status).toBe(400);
  });
  it('IND-146 [D-40] danh mục mô hình không khẳng định giấy phép/trạng thái chưa được rà soát', async () => {
    const c = await makeCtx(); await loginAll(c);
    const r = await c.call('R1', 'GET', '/api/v1/ai/models');
    for (const m of r.data.models) {
      expect(m.license_reviewed).toBe(false);
      expect(m.status).not.toBe('MONITORED');
    }
  });
});

// ───────────────────────── N. Giao diện, cấu hình dự án ─────────────────────────
describe('N. Giao diện & cấu hình dự án', () => {
  it('IND-150 [D-06] giao diện đọc đúng dữ liệu SSE alert.created ({alert:{id,level}})', async () => {
    const mod: any = await import('../src/client/utils.ts');
    expect(typeof mod.parseAlertSsePayload).toBe('function');
    expect(mod.parseAlertSsePayload({ alert: { id: 'alt-1', level: 1 } })).toEqual({ id: 'alt-1', level: 1 });
    expect(mod.parseAlertSsePayload({})).toBeNull();
  });
  // Theo yêu cầu: giao diện chưa kiểm chứng được trên trình duyệt thì GIỮ NGUYÊN hiện trạng.
  // Hai lỗi giao diện sau đã ghi nhận nhưng CHƯA sửa (xem docs/BAO_CAO_KIEM_THU.md, mục "còn mở"):
  it.skip('IND-151 [D-39] SCR-35 truy cập được từ điều hướng (giữ nguyên giao diện, chưa sửa)', () => undefined);
  it.skip('IND-152 [D-38] không tải Google Fonts (giữ nguyên giao diện, chưa sửa)', () => undefined);
  it('IND-155 [D-06] SSE alert.created gửi {alert:{id,level}} và giao diện đọc đúng (đầu–cuối)', async () => {
    const c = await makeCtx(); await loginAll(c, ['R4']);
    const { parseAlertSsePayload } = (await import('../src/client/utils.ts')) as { parseAlertSsePayload: (p: unknown) => { id: string; level: number } | null };
    const got = await new Promise<{ id: string; level: number } | null>((resolve, reject) => {
      const rq = http.get(`${c.base}/api/v1/stream`, { headers: { Cookie: c.cookies.R4 } }, (res) => {
        let buf = '';
        res.on('data', (d: Buffer) => {
          buf += d.toString();
          const m = /event: alert\.created\ndata: (.*)\n/.exec(buf);
          if (m) { resolve(parseAlertSsePayload(JSON.parse(m[1]))); rq.destroy(); }
        });
      });
      rq.on('error', () => undefined);
      setTimeout(() => { mk(c.store, L1); }, 300);
      setTimeout(() => reject(new Error('không nhận được SSE alert.created')), 8000);
    });
    expect(got?.level).toBe(1);
    expect(got?.id).toMatch(/^alt-/);
  });
  it('IND-153 [D-38] cài đặt phụ thuộc không xung đột (esbuild) và không kéo dịch vụ đám mây AI không dùng tới', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const es = pkg.devDependencies?.esbuild;
    expect(es === undefined || /0\.(27|28)/.test(es)).toBe(true);
    expect(pkg.dependencies?.['@google/genai']).toBeUndefined();
  });
  it('IND-154 [D-38] tệp sinh ra (dev-dist) không nằm trong git; .gitignore có dev-dist', () => {
    expect(fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8')).toMatch(/dev-dist/);
  });
});
