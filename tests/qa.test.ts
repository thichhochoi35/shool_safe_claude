import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALL_FEATURES_CATALOG, APPENDIX_A_REASON_CODES, SCREENS } from '../src/shared/registry.ts';
import { evaluateRisk } from '../src/shared/riskEngine.ts';
import type { FeatureStatusDocument, SignalMode, SignalType } from '../src/shared/types.ts';
import { createApiApp } from '../src/server/app.ts';
import { AppStore } from '../src/server/store.ts';

const ALL_MODES_FULL: Record<SignalType, SignalMode> = {
  'VID-01': 'SHADOW',
  'VID-02': 'ALERT_FULL',
  'VID-03': 'ALERT_FULL',
  'VID-04': 'ALERT_FULL',
  'VID-05': 'ALERT_FULL',
  'VID-06': 'ALERT_FULL',
  'VID-07': 'ALERT_FULL',
  'VID-08': 'ALERT_FULL',
  'VID-09': 'ALERT_FULL',
  'AUD-01': 'ALERT_FULL',
  'AUD-02': 'ALERT_FULL',
  'AUD-03': 'ALERT_FULL',
  'AUD-04': 'ALERT_FULL',
  'AUD-05': 'ALERT_FULL',
  'AUD-06': 'SHADOW',
  'AUD-07': 'SHADOW',
};

describe('1. Kiểm tra Sổ đăng ký 182 mã chức năng & 37 màn hình (TC-REG)', () => {
  it('có đúng 182 mã chức năng duy nhất và khớp phân bổ 3 giai đoạn / 3 cột mốc', () => {
    expect(ALL_FEATURES_CATALOG).toHaveLength(182);
    const uniqueCodes = new Set(ALL_FEATURES_CATALOG.map((f) => f.code));
    expect(uniqueCodes.size).toBe(182);

    const phases: Record<string, number> = { GĐ0: 0, MVP: 0, P1: 0 };
    const milestones: Record<string, number> = { M1: 0, M2: 0, M4: 0 };
    for (const f of ALL_FEATURES_CATALOG) {
      phases[f.phase] += 1;
      const mKey = f.milestone.split(' ')[0];
      milestones[mKey] = (milestones[mKey] || 0) + 1;
    }
    expect(phases).toEqual({ GĐ0: 95, MVP: 60, P1: 27 });
    expect(milestones).toEqual({ M1: 97, M2: 58, M4: 27 });
  });

  it('có đúng 37 màn hình (SCR-01..SCR-37) và mọi mã chức năng đều được ánh xạ tới màn hình', () => {
    expect(SCREENS).toHaveLength(37);
    const mappedCodes = new Set<string>();
    for (const s of SCREENS) {
      for (const c of s.featureCodes) {
        if (c !== 'feature-status') mappedCodes.add(c);
      }
    }
    for (const f of ALL_FEATURES_CATALOG) {
      expect(mappedCodes.has(f.code)).toBe(true);
    }
  });

  it('feature-status.json và openapi-v1.json hợp lệ với 182 mã và các endpoint v3.0', () => {
    const fsDoc = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'feature-status.json'), 'utf8')
    ) as FeatureStatusDocument;
    expect(fsDoc.features).toHaveLength(182);

    const openapi = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'openapi/openapi-v1.json'), 'utf8')
    ) as { openapi: string; paths: Record<string, unknown> };
    expect(openapi.openapi.startsWith('3.')).toBe(true);
    expect(Object.keys(openapi.paths)).toContain('/alerts/{id}/verify');
    expect(Object.keys(openapi.paths)).toContain('/r1-live-grants');
    expect(Object.keys(openapi.paths)).toContain('/duty/handovers');
    expect(Object.keys(openapi.paths)).toContain('/storage/cleanup');
    expect(Object.keys(openapi.paths)).toContain('/stream');
  });

  it('không chứa nhãn trạng thái chung chung "An toàn" hay "Bình thường" trong UI screens/utils/fixtures/Phụ lục A', () => {
    const uiFiles = [
      'src/client/utils.ts',
      'src/client/fixtures.ts',
      'src/client/components/ScreenShell.tsx',
      'src/client/screens/OperationsScreens.tsx',
      'src/client/screens/SurveillanceScreens.tsx',
      'src/client/screens/AuthAndDutyScreens.tsx',
      'src/client/screens/AiAndAdminScreens.tsx',
    ];
    for (const rel of uiFiles) {
      const text = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      const lines = text.split('\n').filter((line) => !line.trim().startsWith('//'));
      const clean = lines.join('\n');
      expect(clean).not.toMatch(/bình thường/i);
      expect(clean).not.toMatch(/>[\s]*an toàn[\s]*</i);
      expect(clean).not.toMatch(/['"`]an toàn['"`]/i);
    }
    // Mã FP-01 của Phụ lục A có nguyên văn "đùa giỡn bình thường" (nhãn lý do báo nhầm, không phải nhãn trạng thái hệ thống)
    const appendixText = JSON.stringify(APPENDIX_A_REASON_CODES).replace('đùa giỡn bình thường', '');
    expect(appendixText).not.toMatch(/bình thường/i);
  });
});

describe('2. Risk Engine R-01..R-15 (TST-05)', () => {
  const baseInput = {
    camera_id: 'cam-01',
    zone_id: 'zone-courtyard',
    low_image_quality: false,
    school_hours_active: true,
    signal_modes: ALL_MODES_FULL,
    now_ms: 1_700_000_000_000,
    model_version: 'v1.0.0',
    rule_version: 'rule-v1.0',
  };

  const ts = '2026-12-07T10:00:00+07:00';

  it('R-01: S3 + AUD-01 / AUD-03 / AUD-06 -> Mức 1', () => {
    // AUD-06 (từ khóa) đang SHADOW nên không được làm căn cứ cho cảnh báo thật (Đặc tả 1.3.8, 5.5)
    for (const audSig of ['AUD-01', 'AUD-03'] as SignalType[]) {
      const res = evaluateRisk({
        ...baseInput,
        signals: [
          { type: 'VID-04', confidence: 0.9, timestamp: ts },
          { type: audSig, confidence: 0.85, timestamp: ts },
        ],
      });
      expect(res.level).toBe(1);
      expect(res.rule_id).toBe('R-01');
      expect(res.escalation_stage).toBe('S3');
    }
  });

  it('R-01 (từ khóa): AUD-06 chỉ là căn cứ khi đã được bật; đang SHADOW thì bị loại, cảnh báo không lên Mức 1', () => {
    const sigs = [
      { type: 'VID-04' as SignalType, confidence: 0.9, duration_sec: 4, timestamp: ts },
      { type: 'AUD-06' as SignalType, confidence: 0.85, timestamp: ts },
    ];
    const shadowKw = evaluateRisk({ ...baseInput, signals: sigs });
    expect(shadowKw.level).toBe(2);
    expect(shadowKw.excluded_signals).toContain('AUD-06');
    const liveKw = evaluateRisk({ ...baseInput, signal_modes: { ...ALL_MODES_FULL, 'AUD-06': 'ALERT_FULL' }, signals: sigs });
    expect(liveKw.level).toBe(1);
    expect(liveKw.rule_id).toBe('R-01');
  });

  it('R-02 & R-03: S3+S4 -> Mức 1; Ngã + AUD-02/AUD-06 -> Mức 1', () => {
    const r2 = evaluateRisk({
      ...baseInput,
      signals: [
        { type: 'VID-04', confidence: 0.9, timestamp: ts },
        { type: 'VID-06', confidence: 0.92, timestamp: ts },
      ],
    });
    expect(r2.level).toBe(1);
    expect(r2.rule_id).toBe('R-02');

    const r3 = evaluateRisk({
      ...baseInput,
      signals: [
        { type: 'VID-06', confidence: 0.9, timestamp: ts },
        { type: 'AUD-02', confidence: 0.88, timestamp: ts },
      ],
    });
    expect(r3.level).toBe(1);
    expect(r3.rule_id).toBe('R-03');
  });

  it('R-04 vs R-07: S3 kéo dài >=3s & conf >=0.75 -> Mức 2; S3 ngắn/yếu -> Mức 3', () => {
    const r4 = evaluateRisk({
      ...baseInput,
      signals: [{ type: 'VID-04', confidence: 0.82, duration_sec: 4, timestamp: ts }],
    });
    expect(r4.level).toBe(2);
    expect(r4.rule_id).toBe('R-04');

    const r7 = evaluateRisk({
      ...baseInput,
      signals: [{ type: 'VID-04', confidence: 0.72, duration_sec: 1, timestamp: ts }],
    });
    expect(r7.level).toBe(3);
    expect(r7.rule_id).toBe('R-07');
  });

  it('R-05 & R-06 & R-10: nằm bất động >=20s -> Mức 2; S2+vây quanh -> Mức 2; ngã ngắn tự đứng dậy -> Mức 4', () => {
    const r5 = evaluateRisk({
      ...baseInput,
      signals: [{ type: 'VID-07', confidence: 0.91, duration_sec: 22, timestamp: ts }],
    });
    expect(r5.level).toBe(2);
    expect(r5.rule_id).toBe('R-05');

    const r6 = evaluateRisk({
      ...baseInput,
      signals: [
        { type: 'VID-03', confidence: 0.88, duration_sec: 2.5, timestamp: ts },
        { type: 'VID-08', confidence: 0.86, timestamp: ts },
      ],
    });
    expect(r6.level).toBe(2);
    expect(r6.rule_id).toBe('R-06');

    const r10 = evaluateRisk({
      ...baseInput,
      signals: [{ type: 'VID-05', confidence: 0.85, duration_sec: 3, self_recovered: true, timestamp: ts }],
    });
    expect(r10.level).toBe(4);
    expect(r10.rule_id).toBe('R-10');
  });

  it('R-08, R-09 & R-13: Audio đơn tối đa Mức 3; va đập/AUD-03/04 đơn -> Mức 4; VID-02 đơn trần Mức 4 kể cả khi zone override', () => {
    const r8 = evaluateRisk({
      ...baseInput,
      signals: [{ type: 'AUD-01', confidence: 0.99, timestamp: ts }],
    });
    expect(r8.level).toBe(3);
    expect(r8.rule_id).toBe('R-08');

    const r13AudCeiling = evaluateRisk({
      ...baseInput,
      zone_threshold_override: 1,
      signals: [{ type: 'AUD-01', confidence: 0.99, timestamp: ts }],
    });
    expect(r13AudCeiling.level).toBe(3);
    expect(r13AudCeiling.rule_id).toBe('R-13');

    const r9Aud = evaluateRisk({
      ...baseInput,
      signals: [{ type: 'AUD-03', confidence: 0.9, timestamp: ts }],
    });
    expect(r9Aud.level).toBe(4);
    expect(r9Aud.rule_id).toBe('R-09');

    const r9Vid = evaluateRisk({
      ...baseInput,
      zone_threshold_override: 1,
      signals: [{ type: 'VID-02', confidence: 0.99, timestamp: ts }],
    });
    expect(r9Vid.level).toBe(4);
    expect(r9Vid.rule_id).toBe('R-13');
  });

  it('R-14 & R-15: Chất lượng hình thấp không hạ Mức 1; ngoài giờ học giảm mức không khẩn cấp 1 bậc', () => {
    const r14 = evaluateRisk({
      ...baseInput,
      low_image_quality: true,
      signals: [
        { type: 'VID-04', confidence: 0.9, timestamp: ts },
        { type: 'AUD-01', confidence: 0.9, timestamp: ts },
      ],
    });
    expect(r14.level).toBe(1);
    expect(r14.low_quality_flagged).toBe(true);

    const r15AfterHoursL2 = evaluateRisk({
      ...baseInput,
      school_hours_active: false,
      signals: [{ type: 'VID-04', confidence: 0.88, duration_sec: 5, timestamp: ts }],
    });
    expect(r15AfterHoursL2.level).toBe(3);

    const r15AfterHoursL1 = evaluateRisk({
      ...baseInput,
      school_hours_active: false,
      signals: [
        { type: 'VID-04', confidence: 0.9, timestamp: ts },
        { type: 'AUD-01', confidence: 0.9, timestamp: ts },
      ],
    });
    expect(r15AfterHoursL1.level).toBe(1);
  });

  it('R-11 & R-12: Cửa sổ gộp 60s chỉ nâng mức và chống lặp cooldown 30s', () => {
    const upgraded = evaluateRisk({
      ...baseInput,
      merge_window_sec: 60,
      signals: [
        { type: 'VID-04', confidence: 0.9, timestamp: ts },
        { type: 'AUD-01', confidence: 0.9, timestamp: ts },
      ],
      existing_recent_alert: {
        id: 'alt-prev',
        level: 3,
        last_updated_ms: baseInput.now_ms - 45_000,
        cooldown_sec: 30,
      },
    });
    expect(upgraded.deduplicated_action).toBe('UPGRADE');
    expect(upgraded.level).toBe(1);

    const outsideMerge = evaluateRisk({
      ...baseInput,
      merge_window_sec: 60,
      signals: [{ type: 'VID-04', confidence: 0.9, duration_sec: 4, timestamp: ts }],
      existing_recent_alert: {
        id: 'alt-prev',
        level: 3,
        last_updated_ms: baseInput.now_ms - 65_000,
        cooldown_sec: 30,
      },
    });
    expect(outsideMerge.deduplicated_action).toBe('CREATE');
    expect(outsideMerge.level).toBe(2);

    const skipped = evaluateRisk({
      ...baseInput,
      merge_window_sec: 60,
      signals: [{ type: 'VID-04', confidence: 0.9, duration_sec: 4, timestamp: ts }],
      existing_recent_alert: {
        id: 'alt-prev',
        level: 2,
        last_updated_ms: baseInput.now_ms - 10_000,
        cooldown_sec: 30,
      },
    });
    expect(skipped.deduplicated_action).toBe('COOLDOWN_SKIP');
    expect(skipped.should_emit).toBe(false);
    expect(skipped.level).toBe(2);
  });
});

describe('3. Hợp đồng API, RBAC, R1 Live Window, Bảo mật, Vụ việc 6 trạng thái & Nghiệp vụ v3.0', () => {
  let server: http.Server;
  let baseUrl = '';
  let store: AppStore;
  const cookies: Record<string, string> = {};

  async function req(
    method: string,
    pathname: string,
    opts?: { roleCookie?: string; body?: unknown; headers?: Record<string, string> }
  ) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'SchoolWatch-UI',
      ...(opts?.headers || {}),
    };
    if (opts?.roleCookie && cookies[opts.roleCookie]) {
      headers.Cookie = cookies[opts.roleCookie];
    }
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, setCookie };
  }

  async function loginAs(roleKey: string, email: string, password: string) {
    const r = await req('POST', '/api/v1/auth/login', { body: { email, password } });
    expect(r.status).toBe(200);
    expect(r.setCookie).toContain('HttpOnly');
    expect(r.setCookie).toContain('Partitioned');
    cookies[roleKey] = r.setCookie!.split(';')[0];
  }

  const QLDA_TOKEN = 'qlda-test-token-0123456789abcdef';
  const qlda = (body: unknown) => req('PUT', '/api/v1/feature-status', { body, headers: { 'X-QLDA-Token': QLDA_TOKEN } });

  beforeAll(async () => {
    process.env.QLDA_API_TOKEN = QLDA_TOKEN;
    // Bản sao tạm của Sổ đăng ký: test không được ghi đè tệp thật của dự án
    const tmpFeature = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-legacy-')), 'feature-status.json');
    fs.copyFileSync(path.resolve(process.cwd(), 'feature-status.json'), tmpFeature);
    // Dữ liệu demo bật tường minh cho các test tích hợp cũ; môi trường STAGING (PILOT cấm tiêm mô phỏng)
    store = new AppStore(tmpFeature, { demoData: true });
    for (const f of store.featureStatus.features) f.status = 'LIVE';
    store.featureStatus.environment = 'STAGING';
    store.users = [];
    store.sessions.clear();
    const app = createApiApp(store, { scheduler: false });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    delete process.env.QLDA_API_TOKEN;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('healthz, readyz, bootstrap 7 vai trò, khóa 423 sau 5 lần sai và hết hạn không hoạt động 30 phút', async () => {
    const h = await req('GET', '/healthz');
    expect(h.status).toBe(200);
    const rd = await req('GET', '/readyz');
    expect(rd.status).toBe(200);

    const st0 = await req('GET', '/api/v1/auth/status');
    expect(st0.data.initialized).toBe(false);

    const boot = await req('POST', '/api/v1/auth/bootstrap', { body: { passcode: 'TestPass#2026' } });
    expect(boot.status).toBe(201);
    expect(boot.data.users_count).toBe(1); // chỉ R1; không dùng chung mật khẩu cho 7 vai trò (Đặc tả 9.3)

    const boot2 = await req('POST', '/api/v1/auth/bootstrap', { body: { passcode: 'Another#2026' } });
    expect(boot2.status).toBe(409);

    // R1 tạo từng tài khoản (mỗi người một tài khoản)
    await loginAs('R1', 'kythuat@truonghoc.vn', 'TestPass#2026');
    for (const [email, name, role] of [
      ['dulieu@truonghoc.vn', 'Quản trị dữ liệu', 'R2'],
      ['danhgia@truonghoc.vn', 'Người đánh giá', 'R3'],
      ['baove@truonghoc.vn', 'Người trực', 'R4'],
      ['quanly@truonghoc.vn', 'Người quản lý', 'R5'],
    ]) {
      const created = await req('POST', '/api/v1/users', { roleCookie: 'R1', body: { email, full_name: name, role, password: 'TestPass#2026' } });
      expect(created.status).toBe(201);
    }

    // 5 failed attempts on R3 -> 423 lockout
    for (let i = 0; i < 4; i++) {
      const fail = await req('POST', '/api/v1/auth/login', {
        body: { email: 'danhgia@truonghoc.vn', password: 'wrong' },
      });
      expect(fail.status).toBe(401);
    }
    const fifth = await req('POST', '/api/v1/auth/login', {
      body: { email: 'danhgia@truonghoc.vn', password: 'wrong' },
    });
    expect(fifth.status).toBe(423);
    expect(fifth.data.code).toBe('ACCOUNT_LOCKED');

    // Clear lockout for clean login later & login main test roles
    store.loginAttempts.clear();
    await loginAs('R1', 'kythuat@truonghoc.vn', 'TestPass#2026');
    await loginAs('R2', 'dulieu@truonghoc.vn', 'TestPass#2026');
    await loginAs('R4', 'baove@truonghoc.vn', 'TestPass#2026');
    await loginAs('R5', 'quanly@truonghoc.vn', 'TestPass#2026');

    // Idle timeout > 30m expires session
    await loginAs('R3', 'danhgia@truonghoc.vn', 'TestPass#2026');
    const r3Token = cookies.R3.split('=')[1];
    const sess = store.sessions.get(r3Token)!;
    sess.last_activity_at = Date.now() - 31 * 60 * 1000;
    const expiredMe = await req('GET', '/api/v1/me', { roleCookie: 'R3' });
    expect(expiredMe.status).toBe(401);
  });

  it('4 lớp sức khỏe camera, không lộ mật khẩu, RBAC 403 và cửa sổ xem trực tiếp tạm thời R1 bởi R2', async () => {
    const cams = await req('GET', '/api/v1/cameras', { roleCookie: 'R1' });
    expect(cams.status).toBe(200);
    expect(cams.data.items[0].health_layers).toEqual({
      reachable: true,
      has_frame: true,
      observable_quality: true,
      ai_analyzable: true,
    });
    const jsonStr = JSON.stringify(cams.data);
    expect(jsonStr).not.toContain('rtsp://admin:');
    expect(jsonStr).not.toContain('password');

    // R1 cannot live-view camera without R2 temporary grant (Spec 9.3)
    const r1Blocked = await req('GET', '/api/v1/cameras/cam-01/live-session', { roleCookie: 'R1' });
    expect(r1Blocked.status).toBe(403);
    expect(r1Blocked.data.code).toBe('R1_LIVE_WINDOW_REQUIRED');

    // R4 cannot grant R1 window -> 403
    const r4Grant = await req('POST', '/api/v1/r1-live-grants', {
      roleCookie: 'R4',
      body: { camera_id: 'cam-01', duration_minutes: 15, reason: 'Thử sai quyền' },
    });
    expect(r4Grant.status).toBe(403);

    // R2 grants 15m window -> R1 live-session succeeds + audit logged
    const grantOk = await req('POST', '/api/v1/r1-live-grants', {
      roleCookie: 'R2',
      body: { camera_id: 'cam-01', duration_minutes: 15, reason: 'Kiểm tra góc nhìn vùng che' },
    });
    expect(grantOk.status).toBe(201);

    const r1LiveOk = await req('GET', '/api/v1/cameras/cam-01/live-session', { roleCookie: 'R1' });
    expect(r1LiveOk.status).toBe(200);
    expect(store.auditLog.some((a) => a.action === 'R1_LIVE_ACCESSED')).toBe(true);

    // R4 RBAC 403 checks
    const r4PutFs = await req('PUT', '/api/v1/feature-status', {
      roleCookie: 'R4',
      body: { environment: 'STAGING' },
    });
    expect(r4PutFs.status).toBe(403);
  });

  it('gating 404 FEATURE_NOT_AVAILABLE & chỉ QLDA ghi Sổ đăng ký, bằng chứng bắt buộc, không nhảy cóc 409', async () => {
    // Vai trò của trường (R1, R5) không được ghi Sổ đăng ký (Hồ sơ 00, 5.3.1)
    const r1Put = await req('PUT', '/api/v1/feature-status', { roleCookie: 'R1', body: { updates: [{ code: 'ALT-04', status: 'LOCKED', note: 'x' }] } });
    expect(r1Put.status).toBe(403);

    const lockRes = await qlda({ updates: [{ code: 'ALT-04', status: 'LOCKED', note: 'Kiểm thử khóa' }] });
    expect(lockRes.status).toBe(200);

    const targetAlertId = store.alerts[0].id;
    const gatedAck = await req('POST', `/api/v1/alerts/${targetAlertId}/ack`, {
      roleCookie: 'R4',
      headers: { 'Idempotency-Key': 'idem-gated-1' },
    });
    expect(gatedAck.status).toBe(404);
    expect(gatedAck.data.code).toBe('FEATURE_NOT_AVAILABLE');

    await qlda({ updates: [{ code: 'ALT-04', status: 'DEVELOPING' }] });
    const skipRes = await qlda({ updates: [{ code: 'ALT-04', status: 'LIVE', evidence: 'x', g2_approval: 'x' }] });
    expect(skipRes.status).toBe(409);
    expect(skipRes.data.code).toBe('INVALID_STATUS_TRANSITION');

    const noEvidence = await qlda({ updates: [{ code: 'ALT-04', status: 'READY_FOR_TEST' }] });
    expect(noEvidence.status).toBe(400);
    expect(noEvidence.data.code).toBe('EVIDENCE_REQUIRED');

    expect((await qlda({ updates: [{ code: 'ALT-04', status: 'READY_FOR_TEST', evidence: 'reports/ALT-04-smoke.md' }] })).status).toBe(200);
    expect((await qlda({ updates: [{ code: 'ALT-04', status: 'ACCEPTED', evidence: 'reports/ALT-04-accept.md' }] })).status).toBe(200);
    const noG2 = await qlda({ updates: [{ code: 'ALT-04', status: 'LIVE', evidence: 'reports/ALT-04-golive.md' }] });
    expect(noG2.status).toBe(400);
    expect(noG2.data.code).toBe('G2_APPROVAL_REQUIRED');
    const liveRes = await qlda({ updates: [{ code: 'ALT-04', status: 'LIVE', evidence: 'reports/ALT-04-golive.md', g2_approval: 'G2/2026-12/ALT.pdf' }] });
    expect(liveRes.status).toBe(200);
  });

  it('ALERT_LOW vs ALERT_FULL outbox, R-14 cảnh báo kỹ thuật, tạm hoãn có lý do, leo thang tới ESCALATION_EXHAUSTED, verifications chỉ thêm', async () => {
    // 1. Simulate ALERT_LOW signal -> Dashboard only, no WebPush/Siren
    store.signalModes['VID-04'] = 'ALERT_LOW';
    const simLow = await req('POST', '/api/v1/events/simulate', {
      roleCookie: 'R1',
      body: { camera_id: 'cam-01', signals: [{ type: 'VID-04', confidence: 0.9, duration_sec: 4 }] },
    });
    expect(simLow.status).toBe(201);
    const lowAlertId = simLow.data.alert.id as string;
    const lowNotifs = await req('GET', `/api/v1/alerts/${lowAlertId}/notifications`, { roleCookie: 'R4' });
    expect(lowNotifs.status).toBe(200);
    expect(lowNotifs.data.outbox.some((o: { channel: string }) => o.channel === 'DASHBOARD_ONLY')).toBe(true);
    expect(lowNotifs.data.outbox.some((o: { channel: string }) => o.channel === 'LOCAL_SIREN')).toBe(false);

    // Snooze validation: missing reason -> 400, valid reason -> 200 (capped 60m)
    const snoozeNoReason = await req('POST', `/api/v1/alerts/${lowAlertId}/snooze`, {
      roleCookie: 'R4',
      headers: { 'Idempotency-Key': 'idem-snooze-noreason' },
      body: { minutes: 10, reason: '' },
    });
    expect(snoozeNoReason.status).toBe(400);
    expect(snoozeNoReason.data.code).toBe('SNOOZE_REASON_REQUIRED');

    const snoozeOk = await req('POST', `/api/v1/alerts/${lowAlertId}/snooze`, {
      roleCookie: 'R4',
      headers: { 'Idempotency-Key': 'idem-snooze-ok' },
      body: { minutes: 90, reason: 'Nhóm học sinh đang tập văn nghệ sân trường' },
    });
    expect(snoozeOk.status).toBe(200);
    expect(snoozeOk.data.item.state).toBe('SNOOZED');

    // Upgrade snoozed alert to Level 1 via ALERT_FULL + R-14 low_image_quality -> cancels SNOOZED & creates TECHNICAL alert
    store.signalModes['VID-04'] = 'ALERT_FULL';
    const upgradeSim = await req('POST', '/api/v1/events/simulate', {
      roleCookie: 'R1',
      body: {
        camera_id: 'cam-01',
        low_image_quality: true,
        trigger_real_siren: true,
        signals: [
          { type: 'VID-04', confidence: 0.95, duration_sec: 4 },
          { type: 'AUD-01', confidence: 0.92 },
        ],
      },
    });
    expect(upgradeSim.status).toBe(201);
    expect(upgradeSim.data.alert.id).toBe(lowAlertId);
    expect(upgradeSim.data.alert.level).toBe(1);
    expect(upgradeSim.data.alert.state).toBe('NOTIFIED');
    expect(store.alerts.some((a) => a.kind === 'TECHNICAL' && a.rule_id.startsWith('R-14'))).toBe(true);

    // Full outbox channels for ALERT_FULL Level 1
    const fullNotifs = await req('GET', `/api/v1/alerts/${lowAlertId}/notifications`, { roleCookie: 'R4' });
    expect(fullNotifs.data.outbox.some((o: { channel: string }) => o.channel === 'WEB_PUSH')).toBe(true);
    expect(fullNotifs.data.outbox.some((o: { channel: string }) => o.channel === 'LOCAL_SIREN')).toBe(true);

    // Escalation steps to ESCALATION_EXHAUSTED
    await req('POST', `/api/v1/alerts/${lowAlertId}/escalate`, { roleCookie: 'R4' });
    await req('POST', `/api/v1/alerts/${lowAlertId}/escalate`, { roleCookie: 'R4' });
    const esc3 = await req('POST', `/api/v1/alerts/${lowAlertId}/escalate`, { roleCookie: 'R4' });
    expect(esc3.status).toBe(200);
    expect(esc3.data.item.state).toBe('ESCALATION_EXHAUSTED');

    // Verify evidence_unavailable bypass & FP-15 note rule & append-only verifications[]
    const fp15Fail = await req('POST', `/api/v1/alerts/${lowAlertId}/verify`, {
      roleCookie: 'R4',
      headers: { 'Idempotency-Key': 'idem-fp15-fail' },
      body: {
        verify_result: 'FALSE_POSITIVE',
        reason_code: 'FP-15',
        evidence_unavailable: true,
        evidence_unavailable_reason: 'Camera bị che sương mù lúc phát sinh',
        note: '',
      },
    });
    expect(fp15Fail.status).toBe(400);
    expect(fp15Fail.data.code).toBe('NOTE_REQUIRED');

    const fp15Ok = await req('POST', `/api/v1/alerts/${lowAlertId}/verify`, {
      roleCookie: 'R4',
      headers: { 'Idempotency-Key': 'idem-fp15-ok' },
      body: {
        verify_result: 'FALSE_POSITIVE',
        reason_code: 'FP-15',
        evidence_unavailable: true,
        evidence_unavailable_reason: 'Camera bị che sương mù lúc phát sinh',
        note: 'Bác bảo vệ kiểm tra trực tiếp thấy gió thổi bạt che',
      },
    });
    expect(fp15Ok.status).toBe(200);
    expect(fp15Ok.data.item.verifications).toHaveLength(1);
  });

  it('Idempotency-Key, xem bằng chứng bắt buộc, quy trình 6 trạng thái Vụ việc & liên kết sự kiện CASE-04', async () => {
    const level1Alert = store.alerts.find((a) => a.id === 'alt-0001')!; // cảnh báo Mức 1 của dữ liệu demo
    level1Alert.evidence_viewed = false;
    level1Alert.state = 'NOTIFIED';

    const noIdem = await req('POST', `/api/v1/alerts/${level1Alert.id}/ack`, { roleCookie: 'R4' });
    expect(noIdem.status).toBe(400);
    expect(noIdem.data.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const ack1 = await req('POST', `/api/v1/alerts/${level1Alert.id}/ack`, {
      roleCookie: 'R4',
      headers: { 'Idempotency-Key': 'idem-ack-1' },
    });
    expect(ack1.status).toBe(200);

    const snoozeL1 = await req('POST', `/api/v1/alerts/${level1Alert.id}/snooze`, {
      roleCookie: 'R4',
      headers: { 'Idempotency-Key': 'idem-snooze-1' },
      body: { minutes: 5, reason: 'Thử hoãn mức 1' },
    });
    expect(snoozeL1.status).toBe(400);
    expect(snoozeL1.data.code).toBe('LEVEL_1_CANNOT_SNOOZE');

    const verifyBeforeView = await req('POST', `/api/v1/alerts/${level1Alert.id}/verify`, {
      roleCookie: 'R4',
      headers: { 'Idempotency-Key': 'idem-ver-before' },
      body: { verify_result: 'CONFIRMED', reason_code: 'CF-01' },
    });
    expect(verifyBeforeView.status).toBe(400);
    expect(verifyBeforeView.data.code).toBe('EVIDENCE_NOT_VIEWED');

    const evd = store.evidence.find((e) => e.event_id === level1Alert.event_id)!;
    const viewEvd = await req('GET', `/api/v1/evidence/${evd.id}/stream`, { roleCookie: 'R4' });
    expect(viewEvd.status).toBe(200);
    expect(viewEvd.data.watermark_text).toContain('+07:00');

    const verifyAfterView = await req('POST', `/api/v1/alerts/${level1Alert.id}/verify`, {
      roleCookie: 'R4',
      headers: { 'Idempotency-Key': 'idem-ver-after' },
      body: { verify_result: 'CONFIRMED', reason_code: 'CF-01' },
    });
    expect(verifyAfterView.status).toBe(200);
    // Đặc tả 4.3: CONFIRMED tự tạo vụ việc và cảnh báo chuyển CASE_LINKED
    expect(verifyAfterView.data.item.state).toBe('CASE_LINKED');
    expect(verifyAfterView.data.case_id).toBeTruthy();

    // Tạo vụ việc lần nữa từ cùng cảnh báo là idempotent: trả vụ việc đã có (không nhân đôi)
    const caseRes = await req('POST', '/api/v1/cases', {
      roleCookie: 'R5',
      body: { title: 'Vụ việc kiểm thử F1', alert_id: level1Alert.id },
    });
    expect(caseRes.status).toBe(200);
    expect(caseRes.data.existing).toBe(true);
    const caseId = caseRes.data.item.id;
    expect(caseId).toBe(verifyAfterView.data.case_id);

    // CASE-04 manual link event
    const linkEv = await req('POST', `/api/v1/cases/${caseId}/events`, {
      roleCookie: 'R5',
      body: { event_id: store.events[0].id },
    });
    expect(linkEv.status).toBe(200);
    expect(linkEv.data.item.linked_event_ids).toContain(store.events[0].id);

    // Strict 6-state transitions: OPEN -> CLOSED rejected 409
    const openToClose = await req('POST', `/api/v1/cases/${caseId}/transition`, {
      roleCookie: 'R5',
      headers: { 'Idempotency-Key': 'idem-case-skip' },
      body: { target_state: 'CLOSED', final_outcome: 'Thử đóng nhảy cóc' },
    });
    expect(openToClose.status).toBe(409);
    expect(openToClose.data.code).toBe('INVALID_CASE_TRANSITION');

    // OPEN -> IN_PROGRESS
    const toProg = await req('POST', `/api/v1/cases/${caseId}/transition`, {
      roleCookie: 'R5',
      headers: { 'Idempotency-Key': 'idem-case-prog' },
      body: { target_state: 'IN_PROGRESS' },
    });
    expect(toProg.status).toBe(200);

    // IN_PROGRESS -> CLOSED without final_outcome -> 400
    const closeFail = await req('POST', `/api/v1/cases/${caseId}/transition`, {
      roleCookie: 'R5',
      headers: { 'Idempotency-Key': 'idem-case-close-fail' },
      body: { target_state: 'CLOSED', final_outcome: '' },
    });
    expect(closeFail.status).toBe(400);
    expect(closeFail.data.code).toBe('FINAL_OUTCOME_REQUIRED');

    // IN_PROGRESS -> CLOSED ok
    const closeOk = await req('POST', `/api/v1/cases/${caseId}/transition`, {
      roleCookie: 'R5',
      headers: { 'Idempotency-Key': 'idem-case-close-ok' },
      body: { target_state: 'CLOSED', final_outcome: 'Đã hòa giải và lập biên bản phối hợp phụ huynh' },
    });
    expect(closeOk.status).toBe(200);
    expect(closeOk.data.item.state).toBe('CLOSED');

    // R4 cannot REOPEN closed case -> 403
    const r4Reopen = await req('POST', `/api/v1/cases/${caseId}/transition`, {
      roleCookie: 'R4',
      headers: { 'Idempotency-Key': 'idem-case-reopen-r4' },
      body: { target_state: 'REOPENED', reason: 'Thử mở lại' },
    });
    expect(r4Reopen.status).toBe(403);

    // R5 can REOPEN closed case -> 200
    const r5Reopen = await req('POST', `/api/v1/cases/${caseId}/transition`, {
      roleCookie: 'R5',
      headers: { 'Idempotency-Key': 'idem-case-reopen-r5' },
      body: { target_state: 'REOPENED', reason: 'Phát hiện thêm tình tiết mới từ phụ huynh' },
    });
    expect(r5Reopen.status).toBe(200);
    expect(r5Reopen.data.item.state).toBe('REOPENED');
  });

  it('Bàn giao ca có cấu trúc, NOT-05 Không có người trực sẵn sàng, Diễn tập is_drill=true & Dọn dẹp lưu trữ STORE-04', async () => {
    // NOT-05 readiness warning when all checked_in = false
    for (const s of store.dutyShifts) s.checked_in = false;
    const unread = await req('POST', '/api/v1/duty/readiness-check', { roleCookie: 'R4' });
    expect(unread.status).toBe(200);
    expect(unread.data.ready).toBe(false);
    expect(unread.data.alert.explanation_vi).toContain('Không có người trực sẵn sàng');

    // Duty handover created by R4, self-confirm blocked (403), R5 confirm allowed (200)
    const hCreate = await req('POST', '/api/v1/duty/handover', {
      roleCookie: 'R4',
      body: { incoming_user_id: store.users.find((u) => u.role === 'R5')!.id, note: 'Bàn giao ca chiều đầy đủ hồ sơ' },
    });
    expect(hCreate.status).toBe(201);
    const hId = hCreate.data.item.id as string;
    expect(hCreate.data.item.status).toBe('PENDING_CONFIRMATION');

    const hSelf = await req('POST', `/api/v1/duty/handover/${hId}/confirm`, { roleCookie: 'R4' });
    expect(hSelf.status).toBe(403);

    const hIn = await req('POST', `/api/v1/duty/handover/${hId}/confirm`, { roleCookie: 'R5' });
    expect(hIn.status).toBe(200);
    expect(hIn.data.item.status).toBe('CONFIRMED');

    // Drills: is_drill=true sorted below real alerts, complete records SLA
    const drl = await req('POST', '/api/v1/drills', {
      roleCookie: 'R5',
      body: { title: 'Diễn tập kiểm tra SLA', camera_id: 'cam-01', target_level: 1, trigger_real_siren: false },
    });
    expect(drl.status).toBe(201);
    expect(drl.data.drill.is_drill).toBe(true);

    const alertsList = await req('GET', '/api/v1/alerts', { roleCookie: 'R4' });
    const firstNonDrillIdx = alertsList.data.items.findIndex((a: { is_drill: boolean }) => !a.is_drill);
    const firstDrillIdx = alertsList.data.items.findIndex((a: { is_drill: boolean }) => a.is_drill);
    expect(firstNonDrillIdx).toBeGreaterThanOrEqual(0);
    expect(firstDrillIdx).toBeGreaterThan(firstNonDrillIdx);

    const drlDone = await req('POST', `/api/v1/drills/${drl.data.drill.id}/complete`, {
      roleCookie: 'R5',
      body: { acknowledged_ms: 9500, verified_ms: 21000 },
    });
    expect(drlDone.status).toBe(200);
    expect(drlDone.data.item.status).toBe('COMPLETED');

    // STORE-04 cleanup: expired non-open-case evidence deleted; open-case evidence preserved
    const openCaseEvtId = store.cases.find((c) => c.state !== 'CLOSED' && c.state !== 'CANCELLED')?.linked_event_ids[0];
    if (openCaseEvtId) {
      const protectedEvd = store.evidence.find((e) => e.event_id === openCaseEvtId);
      if (protectedEvd) protectedEvd.expires_at = '2020-01-01T00:00:00+07:00';
    }
    store.evidence.push({
      id: 'evd-expired-deletable',
      event_id: 'evt-unlinked-old',
      camera_id: 'cam-01',
      zone_id: 'zone-courtyard',
      clip_duration_sec: 30,
      pre_sec: 10,
      post_sec: 20,
      sha256_hash: 'deadbeef',
      masked_verified: true,
      audio_stripped: true,
      preview_image: '/x.jpg',
      created_at: '2020-01-01T00:00:00+07:00',
      expires_at: '2020-01-08T00:00:00+07:00',
    });
    const cleanRes = await req('POST', '/api/v1/storage/cleanup', { roleCookie: 'R2' });
    expect(cleanRes.status).toBe(200);
    expect(cleanRes.data.deleted_evidence_count).toBeGreaterThanOrEqual(1);
    expect(store.evidence.some((e) => e.id === 'evd-expired-deletable')).toBe(false);
    if (openCaseEvtId) {
      expect(store.evidence.some((e) => e.event_id === openCaseEvtId)).toBe(true);
    }
  });

  it('Thao tác loại D bắt buộc 2 người độc lập (EVD-05 & STORE-03) và chuỗi băm phát hiện sửa đổi 100%', async () => {
    // Retention policy update is Type D -> 202 pending
    const retReq = await req('PUT', '/api/v1/retention-policy', {
      roleCookie: 'R5',
      body: { clip_days: 14 },
    });
    expect(retReq.status).toBe(202);
    expect(retReq.data.requires_two_person_approval).toBe(true);

    const retApprove = await req('POST', `/api/v1/approvals/${retReq.data.approval.id}/decision`, {
      roleCookie: 'R2',
      headers: { 'Idempotency-Key': 'idem-ret-approve' },
      body: { approved: true, note: 'Đồng ý gia hạn 14 ngày' },
    });
    expect(retApprove.status).toBe(200);
    expect(store.retentionPolicy.clip_days).toBe(14);

    // Download evidence approval
    const evdId = store.evidence[0].id;
    const dlReq = await req('POST', `/api/v1/evidence/${evdId}/download-requests`, {
      roleCookie: 'R5',
      body: { reason: 'Phục vụ họp xử lý kỷ luật' },
    });
    expect(dlReq.status).toBe(202);
    const approvalId = dlReq.data.approval.id;

    const selfApprove = await req('POST', `/api/v1/approvals/${approvalId}/decision`, {
      roleCookie: 'R5',
      headers: { 'Idempotency-Key': 'idem-self-approve' },
      body: { approved: true },
    });
    expect(selfApprove.status).toBe(403);
    expect(selfApprove.data.code).toBe('TWO_PERSON_VIOLATION');

    const secondApprove = await req('POST', `/api/v1/approvals/${approvalId}/decision`, {
      roleCookie: 'R2',
      headers: { 'Idempotency-Key': 'idem-second-approve' },
      body: { approved: true, note: 'Đã kiểm tra lý do hợp lệ' },
    });
    expect(secondApprove.status).toBe(200);
    expect(secondApprove.data.item.status).toBe('APPROVED');

    const auditBefore = await req('GET', '/api/v1/audit-log', { roleCookie: 'R2' });
    expect(auditBefore.status).toBe(200);
    expect(auditBefore.data.integrity.valid).toBe(true);

    store.auditLog[1].action = 'TAMPERED_ACTION';
    const checkAfter = store.verifyAuditChain();
    expect(checkAfter.valid).toBe(false);
    expect(checkAfter.broken_at_seq).toBe(store.auditLog[1].seq);
  });
});
