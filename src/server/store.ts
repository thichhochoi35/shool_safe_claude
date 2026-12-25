import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AlertLevel,
  AlertRecord,
  ApprovalRequest,
  AuditHashEntry,
  CameraHealthLayers,
  CameraRecord,
  CaseRecord,
  DrillRecord,
  DutyHandoverRecord,
  DutyShift,
  EventRecord,
  EvidenceAccessLog,
  EvidenceRecord,
  FeatureStatus,
  FeatureStatusDocument,
  LabelingItem,
  MissedReport,
  NotificationAttempt,
  OutboxItem,
  R1LiveGrant,
  RetentionPolicy,
  RoleCode,
  RuleConfig,
  RuntimeEnvironment,
  SignalMode,
  SignalType,
  SystemComponentStatus,
  TechnicalIncident,
  TypeDOperation,
  UserAccount,
  ZoneRecord,
} from '../shared/types.ts';
import { ALL_FEATURES_CATALOG } from '../shared/registry.ts';
import { evaluateRisk, DEFAULT_RISK_PARAMS, type RiskParams } from '../shared/riskEngine.ts';
import { ALL_SIGNAL_TYPES, KEYWORD_SIGNAL_TYPES, ALL_SIGNAL_MODES } from '../shared/types.ts';

/** Lỗi đầu vào của Risk Engine (camera không có, tín hiệu sai...) */
export class RiskInputError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

/** Chính sách mật khẩu (Đặc tả 3.9 "mật khẩu mạnh"): tối thiểu 10 ký tự, có chữ và số */
export function validatePasswordStrength(pw: unknown): string | null {
  if (typeof pw !== 'string' || pw.length < 10) return 'Mật khẩu phải có tối thiểu 10 ký tự.';
  if (!/[A-Za-zÀ-ỹ]/.test(pw) || !/[0-9]/.test(pw)) return 'Mật khẩu phải gồm cả chữ và số.';
  return null;
}

/** Vai trò được phép DUYỆT từng thao tác loại D theo ma trận quyền Đặc tả 9.2 */
export const APPROVER_ROLES: Record<TypeDOperation, RoleCode[]> = {
  PRIVACY_MASK_UPDATE: ['R1', 'R2'],
  EVIDENCE_DOWNLOAD: ['R2', 'R5'], // R1 không mặc nhiên được xem/tải hình (Đặc tả 9.3)
  SIGNAL_MODE_CHANGE: ['R1', 'R2', 'R5'],
  RULE_UPDATE: ['R1', 'R5'],
  KEYWORD_LIST_UPDATE: ['R2', 'R5'],
  RETENTION_POLICY_UPDATE: ['R2', 'R5'],
};

export const DOWNLOAD_LINK_TTL_MS = 15 * 60 * 1000;
const DAY_MS = 86_400_000;
export const SHADOW_MIN_DWELL_DAYS = 28; // Đặc tả 5.5: SHADOW tối thiểu 4 tuần trước ALERT_LOW
export const ALERT_LOW_MIN_DWELL_DAYS = 14; // Đặc tả 5.5: ALERT_LOW tối thiểu 2 tuần trước ALERT_FULL

export function formatVnIso(date = new Date()): string {
  const tzOffsetMs = 7 * 60 * 60 * 1000;
  const local = new Date(date.getTime() + tzOffsetMs);
  return local.toISOString().replace('Z', '+07:00');
}

export function hashPassword(password: string, existingSalt?: string): string {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

interface StoredUser extends UserAccount {
  password_hash: string;
}

export interface SessionRecord {
  token: string;
  user_id: string;
  session_version: number;
  created_at: number;
  last_activity_at: number;
  expires_at: number;
}

export interface SseBufferedEvent {
  id: string;
  event: string;
  data: Record<string, unknown>;
  timestamp_ms: number;
}

export const IDLE_SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes per Spec 3.9 KĐ
export const MAX_LOGIN_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

export class AppStore {
  public featureStatus: FeatureStatusDocument;
  public users: StoredUser[] = [];
  public sessions = new Map<string, SessionRecord>();
  public loginAttempts = new Map<string, { count: number; locked_until: number }>();
  public idempotencyCache = new Map<string, { status: number; body: unknown }>();
  public cameras: CameraRecord[] = [];
  public zones: ZoneRecord[] = [];
  public events: EventRecord[] = [];
  public alerts: AlertRecord[] = [];
  public outbox: OutboxItem[] = [];
  public notificationAttempts: NotificationAttempt[] = [];
  public evidence: EvidenceRecord[] = [];
  public evidenceAccessLogs: EvidenceAccessLog[] = [];
  public cases: CaseRecord[] = [];
  public approvals: ApprovalRequest[] = [];
  public dutyShifts: DutyShift[] = [];
  public handovers: DutyHandoverRecord[] = [];
  public r1LiveGrants: R1LiveGrant[] = [];
  public auditLog: AuditHashEntry[] = [];
  public components: SystemComponentStatus[] = [];
  public incidents: TechnicalIncident[] = [];
  public rules: RuleConfig[] = [];
  public keywords: Array<{ id: string; code: string; group: 'A' | 'B'; label: string; enabled: boolean }> = [];
  public signalModes: Record<SignalType, SignalMode>;
  public drills: DrillRecord[] = [];
  public labelingQueue: LabelingItem[] = [];
  public retentionPolicy: RetentionPolicy = {
    clip_days: 7,
    metadata_days: 30,
    audit_days: 365,
    shadow_unlabeled_days: 7,
    shadow_labeled_days: 90,
    false_positive_days: 14,
    confirmed_after_close_months: 12,
    ai_signals_months: 6,
    drill_days: 30,
    audit_min_months: 12,
    storage_used_gb: 118,
    storage_total_gb: 500,
    evidence_dir: '/var/lib/schoolwatch/evidence-encrypted',
    disk_encryption: 'LUKS2 AES-256-XTS',
  };
  /** Đặc tả 6.4 (giá trị KĐ): Mức 1: 60/120/180 s; Mức 2: 120/300/420 s; Mức 3 nhắc sau 15 phút; Mức 4 chỉ ghi nhận */
  public escalationPolicy = {
    version: 1,
    level1_ack_sla_sec: 60,
    level1_step2_sec: 120,
    level1_exhausted_sec: 180,
    level2_ack_sla_sec: 120,
    level2_step2_sec: 300,
    level2_exhausted_sec: 420,
    level3_remind_sec: 900,
    repeat_exhausted_sec: 60,
    unverified_reminder_sec: 120,
    channels: ['WEB_PUSH', 'SECOND_CHANNEL_SMS', 'LOCAL_SIREN'],
  };
  public riskParams: RiskParams = { ...DEFAULT_RISK_PARAMS };
  public ruleSetPatch = 0;
  public signalModeSince: Record<string, string> = {};
  public missedReports: MissedReport[] = [];
  public demoData = false;
  public downloadSecret = crypto.randomBytes(32).toString('hex');
  private lastCleanupMs = 0;
  private diskSnapshot!: FeatureStatusDocument;
  public demoFeatureOverride = false;
  /** Móc nối cho tầng Edge (Ingest thật): bằng chứng mới, xóa bằng chứng, đổi cấu hình camera */
  public hooks: {
    onEvidenceCreated?: (evd: EvidenceRecord, evt: EventRecord) => void;
    onEvidenceDeleted?: (evd: EvidenceRecord) => void;
    onCameraConfigChanged?: (cameraId: string) => void;
  } = {};
  public heartbeatTracked = new Set<string>();
  public inProcessHeartbeats = false;
  public zoneAudioMissing = new Set<string>();
  public cameraHistory: Record<string, Array<{ timestamp: string; state: string; note: string }>> = {};
  private liveLeases = new Map<string, number>();
  private lastExhaustedRepeatMs = new Map<string, number>();
  public externalHeartbeat = {
    status: 'MONITORED' as 'MONITORED' | 'DEGRADED' | 'NOT_MONITORED',
    interval_sec: 60,
    missed_threshold_sec: 180,
    last_ping_at: formatVnIso(),
    endpoint: 'heartbeat-outside.schoolwatch.vn',
  };
  public pushSubscriptions: Array<{ keys?: { p256dh: string; auth: string }; id: string; user_id: string; endpoint: string; kind?: 'WEB_PUSH' | 'IN_APP_SIMULATED'; created_at: string }> = [];
  public sseBuffer: SseBufferedEvent[] = [];
  public sseListeners = new Set<(evt: SseBufferedEvent) => void>();
  private featureFilePath: string;
  private sseSeq = 1;

  constructor(
    featureFilePath = path.resolve(process.cwd(), 'feature-status.json'),
    options: { demoData?: boolean } = {}
  ) {
    this.featureFilePath = featureFilePath;
    // Đặc tả 1.3.8 + Hồ sơ 02 mục 4.6: MỌI loại tín hiệu mặc định SHADOW; không có đường mã nào tự bật ALERT
    this.signalModes = Object.fromEntries(ALL_SIGNAL_TYPES.map((t) => [t, 'SHADOW'])) as Record<SignalType, SignalMode>;
    const bootIso = formatVnIso();
    for (const t of ALL_SIGNAL_TYPES) this.signalModeSince[t] = bootIso;
    this.featureStatus = this.loadFeatureStatusFromDisk();
    this.diskSnapshot = JSON.parse(JSON.stringify(this.featureStatus)) as FeatureStatusDocument;
    // Môi trường chạy là cấu hình TRIỂN KHAI (biến môi trường), không đổi được qua API (Hồ sơ 00, mục 5.3)
    const envOverride = process.env.SCHOOLWATCH_ENV as RuntimeEnvironment | undefined;
    if (envOverride && ['TEST-1', 'TEST-2', 'STAGING', 'PILOT'].includes(envOverride)) this.featureStatus.environment = envOverride;
    this.applyDemoFeatureOverride();
    this.demoData =
      options.demoData ?? (process.env.SCHOOLWATCH_DEMO_DATA === 'true' && this.featureStatus.environment !== 'PILOT');
    this.seedInitialData();
    if (!this.demoData) this.stripToConfigurationOnly();
    const envBootPass = process.env.ADMIN_BOOT_PASSWORD;
    if (envBootPass && envBootPass.trim().length > 0 && !validatePasswordStrength(envBootPass.trim())) {
      this.bootstrapWorkspaceUsers(envBootPass.trim());
    }
  }

  /**
   * Dịch vụ không bao giờ trả dữ liệu mô phỏng (Hồ sơ 00, mục 9.1). Khi không bật chế độ demo,
   * chỉ giữ cấu hình (khu vực, camera chưa kết nối, quy tắc); mọi dữ liệu nghiệp vụ mẫu bị loại.
   */
  private stripToConfigurationOnly(): void {
    this.evidence = []; this.events = []; this.alerts = []; this.cases = []; this.approvals = [];
    this.dutyShifts = []; this.incidents = []; this.labelingQueue = []; this.drills = [];
    this.outbox = []; this.notificationAttempts = []; this.evidenceAccessLogs = []; this.handovers = [];
    this.auditLog = [];
    for (const cam of this.cameras) {
      cam.state = 'UNKNOWN'; cam.fps = 0; cam.brightness = 0; cam.sharpness = 0; cam.ntp_offset_ms = 0;
      cam.frozen = false; cam.occluded = false; cam.qualification_passed = false;
      cam.qualification_notes = 'Chưa kiểm định (Đặc tả 2.4); chưa kết nối luồng RTSP thật.';
    }
    for (const c of this.components) { c.status = 'UNKNOWN'; c.cpu_pct = 0; c.memory_mb = 0; }
    for (const k of this.keywords) k.enabled = false; // danh mục chờ nhà trường duyệt (Đặc tả 14, câu 14)
    this.appendAudit('system', 'R1', 'SYSTEM_INITIALIZED', 'configuration-only', null);
  }

  public loadFeatureStatusFromDisk(): FeatureStatusDocument {
    try {
      if (fs.existsSync(this.featureFilePath)) {
        const raw = JSON.parse(fs.readFileSync(this.featureFilePath, 'utf-8')) as FeatureStatusDocument;
        if (raw && Array.isArray(raw.features)) {
          return raw;
        }
      }
    } catch {
      // Fallback to default DEVELOPING per Rule 5.3.6 when unreadable
    }
    return {
      version: '1.0.0',
      generated_at: formatVnIso(),
      build: 'rel-20261207-1',
      environment: 'PILOT',
      features: ALL_FEATURES_CATALOG.map((f) => ({ ...f, status: 'DEVELOPING' })),
    };
  }

  public saveFeatureStatusToDisk(): void {
    this.featureStatus.generated_at = formatVnIso();
    // Ghi đúng tài liệu của Sổ đăng ký: không ghi đè môi trường/trạng thái tạm của chế độ demo vào tệp
    const doc = this.demoFeatureOverride || this.featureStatus.environment !== this.diskSnapshot.environment
      ? { ...this.featureStatus, environment: this.diskSnapshot.environment, features: this.demoFeatureOverride ? this.diskSnapshot.features : this.featureStatus.features }
      : this.featureStatus;
    fs.writeFileSync(this.featureFilePath, JSON.stringify(doc, null, 2));
    this.diskSnapshot = JSON.parse(JSON.stringify(doc)) as FeatureStatusDocument;
  }

  /**
   * CHẾ ĐỘ DEMO (DEMO_ENABLE_ALL_FEATURES=true, chỉ ngoài PILOT): bật tạm mọi chức năng TRONG BỘ NHỚ để trình diễn.
   * Sổ đăng ký trên đĩa KHÔNG bị sửa; đây không phải nghiệm thu (Hồ sơ 00, mục 5.2).
   */
  private applyDemoFeatureOverride(): void {
    if (process.env.DEMO_ENABLE_ALL_FEATURES !== 'true') return;
    if (this.featureStatus.environment === 'PILOT') {
      console.error('[demo] Từ chối bật tạm chức năng ở môi trường PILOT. Đặt SCHOOLWATCH_ENV=STAGING để demo.');
      return;
    }
    const now = formatVnIso();
    for (const f of this.featureStatus.features) {
      if (f.status === 'DEVELOPING' || f.status === 'READY_FOR_TEST' || f.status === 'ACCEPTED') {
        f.status = 'LIVE'; f.since = now; f.note = 'DEMO tạm thời trong bộ nhớ — chưa nghiệm thu';
      }
    }
    this.demoFeatureOverride = true;
    console.warn('[demo] CHẾ ĐỘ DEMO: mọi chức năng được bật tạm trong bộ nhớ; Sổ đăng ký trên đĩa không bị sửa.');
  }

  public isFeatureEnabled(code: string): { enabled: boolean; status: FeatureStatus } {
    const feat = this.featureStatus.features.find((f) => f.code === code);
    if (!feat) return { enabled: false, status: 'DEVELOPING' };
    const env = this.featureStatus.environment;
    if (feat.status === 'DEVELOPING' || feat.status === 'LOCKED') {
      return { enabled: false, status: feat.status };
    }
    if (env === 'PILOT') {
      return { enabled: feat.status === 'LIVE', status: feat.status };
    }
    if (env === 'STAGING') {
      return { enabled: feat.status === 'READY_FOR_TEST' || feat.status === 'ACCEPTED' || feat.status === 'LIVE', status: feat.status };
    }
    if (env === 'TEST-2') {
      return { enabled: feat.status === 'READY_FOR_TEST' || feat.status === 'ACCEPTED' || feat.status === 'LIVE', status: feat.status };
    }
    return { enabled: false, status: feat.status };
  }

  public broadcastSse(event: string, data: Record<string, unknown>): SseBufferedEvent {
    const nowMs = Date.now();
    const evt: SseBufferedEvent = {
      id: String(this.sseSeq++),
      event,
      data: { ...data, server_time: formatVnIso() },
      timestamp_ms: nowMs,
    };
    this.sseBuffer.push(evt);
    // Keep last 5 minutes of SSE replay buffer per Master Plan 9.4
    const cutoff = nowMs - 5 * 60 * 1000;
    this.sseBuffer = this.sseBuffer.filter((item) => item.timestamp_ms >= cutoff);
    for (const listener of this.sseListeners) {
      listener(evt);
    }
    return evt;
  }

  public appendAudit(
    actor_id: string,
    actor_role: string,
    action: string,
    target: string,
    evidence_hash: string | null = null
  ): AuditHashEntry {
    const prev_hash = this.auditLog.length > 0 ? this.auditLog[this.auditLog.length - 1].entry_hash : '0'.repeat(64);
    const seq = this.auditLog.length + 1;
    const id = crypto.randomUUID();
    const timestamp = formatVnIso();
    const payload = `${seq}|${id}|${timestamp}|${actor_id}|${actor_role}|${action}|${target}|${evidence_hash ?? ''}|${prev_hash}`;
    const entry_hash = crypto.createHash('sha256').update(payload).digest('hex');
    const entry: AuditHashEntry = {
      seq,
      id,
      timestamp,
      actor_id,
      actor_role,
      action,
      target,
      evidence_hash,
      prev_hash,
      entry_hash,
    };
    this.auditLog.push(entry);
    return entry;
  }

  public verifyAuditChain(): { valid: boolean; total: number; broken_at_seq: number | null } {
    let expectedPrev = '0'.repeat(64);
    for (const entry of this.auditLog) {
      if (entry.prev_hash !== expectedPrev) {
        return { valid: false, total: this.auditLog.length, broken_at_seq: entry.seq };
      }
      const payload = `${entry.seq}|${entry.id}|${entry.timestamp}|${entry.actor_id}|${entry.actor_role}|${entry.action}|${entry.target}|${entry.evidence_hash ?? ''}|${entry.prev_hash}`;
      const computed = crypto.createHash('sha256').update(payload).digest('hex');
      if (computed !== entry.entry_hash) {
        return { valid: false, total: this.auditLog.length, broken_at_seq: entry.seq };
      }
      expectedPrev = entry.entry_hash;
    }
    return { valid: true, total: this.auditLog.length, broken_at_seq: null };
  }

  /** Khởi tạo lần đầu: CHỈ tạo tài khoản quản trị kỹ thuật R1. Các vai trò khác do R1 tạo riêng từng tài khoản
   *  (Đặc tả 9.3: mỗi người một tài khoản, không dùng chung mật khẩu). */
  public bootstrapWorkspaceUsers(passcode: string): UserAccount[] {
    const now = formatVnIso();
    this.users = [
      {
        id: 'u-r1', email: 'kythuat@truonghoc.vn', full_name: 'Quản trị kỹ thuật (R1)', role: 'R1' as RoleCode,
        mfa_enabled: false, active: true, session_version: 1, created_at: now, password_hash: hashPassword(passcode),
      },
    ];
    this.appendAudit('system', 'R1', 'WORKSPACE_BOOTSTRAP', 'users:R1', null);
    return this.users.map(({ password_hash: _ph, ...safe }) => safe);
  }

  public createSession(user: StoredUser): string {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    this.sessions.set(token, {
      token,
      user_id: user.id,
      session_version: user.session_version,
      created_at: now,
      last_activity_at: now,
      expires_at: now + 12 * 60 * 60 * 1000,
    });
    return token;
  }

  public getSessionUser(token: string | undefined): UserAccount | null {
    if (!token) return null;
    const sess = this.sessions.get(token);
    const now = Date.now();
    if (!sess || sess.expires_at < now || now - sess.last_activity_at > IDLE_SESSION_TIMEOUT_MS) {
      this.sessions.delete(token);
      return null;
    }
    const user = this.users.find((u) => u.id === sess.user_id && u.active);
    if (!user || user.session_version !== sess.session_version) {
      this.sessions.delete(token);
      return null;
    }
    sess.last_activity_at = now;
    const { password_hash: _ph, ...safe } = user;
    return safe;
  }

  public isLoginLocked(email: string): { locked: boolean; retryAfterSec: number } {
    const key = email.toLowerCase();
    const rec = this.loginAttempts.get(key);
    if (!rec) return { locked: false, retryAfterSec: 0 };
    const now = Date.now();
    if (rec.locked_until > now) {
      return { locked: true, retryAfterSec: Math.ceil((rec.locked_until - now) / 1000) };
    }
    if (rec.locked_until > 0) this.loginAttempts.delete(key); // hết hạn khóa: đếm lại từ đầu
    return { locked: false, retryAfterSec: 0 };
  }

  public recordFailedLogin(email: string): { lockedNow: boolean; attempts: number } {
    const key = email.toLowerCase();
    let cur = this.loginAttempts.get(key) || { count: 0, locked_until: 0 };
    if (cur.locked_until > 0 && cur.locked_until <= Date.now()) cur = { count: 0, locked_until: 0 };
    const count = cur.count + 1;
    let locked_until = cur.locked_until;
    let lockedNow = false;
    if (count >= MAX_LOGIN_ATTEMPTS) {
      locked_until = Date.now() + LOCKOUT_DURATION_MS;
      lockedNow = true;
    }
    this.loginAttempts.set(key, { count, locked_until });
    return { lockedNow, attempts: count };
  }

  public clearLoginAttempts(email: string): void {
    this.loginAttempts.delete(email.toLowerCase());
  }

  public computeCameraHealthLayers(cam: CameraRecord): CameraHealthLayers {
    const reachable = cam.state !== 'OFFLINE' && cam.state !== 'UNKNOWN';
    const has_frame = reachable && !cam.frozen && cam.fps > 0;
    const observable_quality = has_frame && !cam.occluded && cam.brightness >= 30 && cam.sharpness >= 35;
    const ai_analyzable = observable_quality && cam.state === 'ONLINE';
    return { reachable, has_frame, observable_quality, ai_analyzable };
  }

  public getCamerasEnriched(): CameraRecord[] {
    return this.cameras.map((cam) => {
      const zone = this.zones.find((z) => z.id === cam.zone_id);
      return {
        ...cam,
        health_layers: this.computeCameraHealthLayers(cam),
        audio_stripped: zone ? !zone.audio_approved : true,
      };
    });
  }

  public getActiveR1Grant(cameraId: string): R1LiveGrant | null {
    const now = Date.now();
    return (
      this.r1LiveGrants.find(
        (g) => g.camera_id === cameraId && !g.revoked && new Date(g.expires_at).getTime() > now
      ) || null
    );
  }

  public createTechnicalAlert(params: {
    camera_id: string;
    zone_id: string;
    rule_id: string;
    explanation_vi: string;
    actor_id?: string;
    actor_name?: string;
  }): AlertRecord {
    // Chống trùng: mỗi (loại, camera) chỉ có một cảnh báo kỹ thuật đang mở
    const dup = this.alerts.find(
      (a) => a.kind === 'TECHNICAL' && a.rule_id === params.rule_id && a.camera_id === params.camera_id && a.state !== 'CLOSED' && !a.is_drill
    );
    if (dup) return dup;
    const now = formatVnIso();
    const alt: AlertRecord = {
      id: `alt-${crypto.randomUUID().slice(0, 8)}`,
      event_id: `tech-${crypto.randomUUID().slice(0, 6)}`,
      camera_id: params.camera_id,
      zone_id: params.zone_id,
      kind: 'TECHNICAL',
      level: 3,
      state: 'NOTIFIED',
      escalation_state: 'S1',
      escalation_step_index: 1,
      signal_mode: 'ALERT_LOW',
      rule_id: params.rule_id,
      explanation_vi: params.explanation_vi,
      ack_deadline_at: formatVnIso(new Date(Date.now() + 300 * 1000)),
      escalation_started_at: now,
      acknowledged_by: null,
      acknowledged_at: null,
      snoozed_until: null,
      snooze_reason: null,
      evidence_viewed: true,
      verify_result: null,
      reason_code: null,
      assigned_to: params.actor_name || 'Nguyễn Minh Kỹ (R1)',
      case_id: null,
      is_drill: false,
      level_history: [{ level: 3, rule_id: params.rule_id, changed_at: now }],
      verifications: [],
      actions: [
        {
          id: crypto.randomUUID(),
          action: 'TECHNICAL_ALERT_CREATED',
          actor_id: params.actor_id || 'watchdog-c19',
          actor_name: params.actor_name || 'Watchdog (C19)',
          note: params.explanation_vi,
          created_at: now,
        },
      ],
      version: 1,
      created_at: now,
      updated_at: now,
    };
    this.alerts.unshift(alt);
    this.broadcastSse('alert.created', { alert: alt });
    return alt;
  }

  private seedInitialData(): void {
    const now = formatVnIso();
    this.zones = [
      {
        id: 'zone-courtyard',
        name: 'Sân trường trung tâm',
        location_type: 'Sân công cộng ngoài trời',
        state: 'MONITORED',
        audio_approved: true,
        roi_polygons: [{ id: 'roi-1', label: 'Khu ghế đá & lối đi chính', points: [[12, 18], [88, 18], [92, 85], [8, 85]] }],
        camera_ids: ['cam-01'],
        level_threshold_override: null,
        version: 1,
      },
      {
        id: 'zone-corridor-a',
        name: 'Hành lang khu A - Tầng 2',
        location_type: 'Hành lang chung',
        state: 'MONITORED',
        audio_approved: false, // Unapproved audio -> audio stripped at Ingest
        roi_polygons: [{ id: 'roi-2', label: 'Hành lang tủ đồ', points: [[10, 22], [90, 22], [90, 88], [10, 88]] }],
        camera_ids: ['cam-02'],
        level_threshold_override: null,
        version: 1,
      },
      {
        id: 'zone-gate',
        name: 'Cổng chính & Nhà xe',
        location_type: 'Khu vực cổng trường',
        state: 'PARTIAL',
        audio_approved: false,
        roi_polygons: [{ id: 'roi-3', label: 'Lối vào cổng bảo vệ', points: [[15, 25], [85, 25], [85, 90], [15, 90]] }],
        camera_ids: ['cam-03'],
        level_threshold_override: null,
        version: 1,
      },
    ];

    this.cameras = [
      {
        id: 'cam-01',
        name: 'CAM-01 · Sân trường trung tâm',
        zone_id: 'zone-courtyard',
        rtsp_ref: 'rtsp://vlan10-cam.local/stream/cam-01',
        secret_ref: 'vault://cameras/cam-01-cred',
        state: 'ONLINE',
        fps: 15,
        brightness: 82,
        sharpness: 91,
        frozen: false,
        occluded: false,
        ntp_offset_ms: 18,
        max_connections: 4,
        active_connections: 1,
        maintenance_until: null,
        qualification_passed: true,
        qualification_notes: 'Đạt bảng kiểm 2.4: độ cao 2.8m, PoE VLAN cách ly, không ra Internet',
        privacy_masks: [{ id: 'pm-1', label: 'Cửa sổ phòng giáo viên', x: 6, y: 8, w: 20, h: 16 }],
        preview_image: '/src/assets/images/cam_courtyard_synthetic_1796699204715.jpg',
        version: 1,
        updated_at: now,
      },
      {
        id: 'cam-02',
        name: 'CAM-02 · Hành lang khu A',
        zone_id: 'zone-corridor-a',
        rtsp_ref: 'rtsp://vlan10-cam.local/stream/cam-02',
        secret_ref: 'vault://cameras/cam-02-cred',
        state: 'ONLINE',
        fps: 15,
        brightness: 78,
        sharpness: 88,
        frozen: false,
        occluded: false,
        ntp_offset_ms: 24,
        max_connections: 4,
        active_connections: 0,
        maintenance_until: null,
        qualification_passed: true,
        qualification_notes: 'Đạt bảng kiểm 2.4: góc nhìn hành lang 2.8m, đã cắt audio tại Ingest',
        privacy_masks: [{ id: 'pm-2', label: 'Cửa kính lớp 10A2', x: 74, y: 20, w: 22, h: 42 }],
        preview_image: '/src/assets/images/cam_corridor_synthetic_1796699203196.jpg',
        version: 1,
        updated_at: now,
      },
      {
        id: 'cam-03',
        name: 'CAM-03 · Cổng chính & Nhà xe',
        zone_id: 'zone-gate',
        rtsp_ref: 'rtsp://vlan10-cam.local/stream/cam-03',
        secret_ref: 'vault://cameras/cam-03-cred',
        state: 'DEGRADED',
        fps: 5,
        brightness: 54,
        sharpness: 61,
        frozen: false,
        occluded: false,
        ntp_offset_ms: 235, // >200ms triggers QLT-07 alert
        max_connections: 4,
        active_connections: 0,
        maintenance_until: null,
        qualification_passed: true,
        qualification_notes: 'Cảnh báo kỹ thuật: lệch giờ NTP 235 ms (>200 ms)',
        privacy_masks: [{ id: 'pm-3', label: 'Biển số xe khu gửi xe', x: 10, y: 34, w: 26, h: 24 }],
        preview_image: '/src/assets/images/cam_gate_synthetic_1796699204626.jpg',
        version: 1,
        updated_at: now,
      },
    ];

    const evd1Id = 'evd-0001';
    const evd2Id = 'evd-0002';
    const hash1 = crypto.createHash('sha256').update('clip-evd-0001-masked').digest('hex');
    const hash2 = crypto.createHash('sha256').update('clip-evd-0002-masked').digest('hex');

    this.evidence = [
      {
        id: evd1Id,
        event_id: 'evt-0001',
        camera_id: 'cam-01',
        zone_id: 'zone-courtyard',
        clip_duration_sec: 30,
        pre_sec: 10,
        post_sec: 20,
        sha256_hash: hash1,
        masked_verified: true,
        audio_stripped: false,
        preview_image: '/src/assets/images/cam_courtyard_synthetic_1796699204715.jpg',
        created_at: now,
        expires_at: formatVnIso(new Date(Date.now() + 7 * 86400 * 1000)),
      },
      {
        id: evd2Id,
        event_id: 'evt-0002',
        camera_id: 'cam-02',
        zone_id: 'zone-corridor-a',
        clip_duration_sec: 30,
        pre_sec: 10,
        post_sec: 20,
        sha256_hash: hash2,
        masked_verified: true,
        audio_stripped: true,
        preview_image: '/src/assets/images/cam_corridor_synthetic_1796699203196.jpg',
        created_at: now,
        expires_at: formatVnIso(new Date(Date.now() + 7 * 86400 * 1000)),
      },
    ];

    this.events = [
      {
        id: 'evt-0001',
        camera_id: 'cam-01',
        zone_id: 'zone-courtyard',
        state: 'ALERTED',
        signal_types: ['VID-03', 'AUD-02'],
        signal_mode: 'ALERT_FULL',
        level: 1,
        escalation_stage: 'S3',
        rule_id: 'R-01',
        rule_version: 'rules-v1.4.0',
        model_version: 'pose-t2-v1.2.0 + audio-ram-v1.1.0',
        explanation_vi: 'Tín hiệu cho thấy giằng co mạnh (S3) kèm âm thanh nghi ngờ kêu cứu tại Sân trường trung tâm.',
        low_quality_flagged: false,
        is_drill: false,
        evidence_id: evd1Id,
        occurred_at: formatVnIso(new Date(Date.now() - 120 * 1000)),
      },
      {
        id: 'evt-0002',
        camera_id: 'cam-02',
        zone_id: 'zone-corridor-a',
        state: 'RECORDED_SHADOW',
        signal_types: ['VID-08', 'VID-02'],
        signal_mode: 'SHADOW',
        level: 2,
        escalation_stage: 'S2',
        rule_id: 'R-06',
        rule_version: 'rules-v1.4.0',
        model_version: 'pose-t2-v1.2.0',
        explanation_vi: 'Tín hiệu cho thấy tiếp xúc va chạm (S2) kèm tụ tập vây quanh tại Hành lang khu A (chế độ SHADOW).',
        low_quality_flagged: false,
        is_drill: false,
        evidence_id: evd2Id,
        occurred_at: formatVnIso(new Date(Date.now() - 480 * 1000)),
      },
    ];

    this.alerts = [
      {
        id: 'alt-0001',
        event_id: 'evt-0001',
        camera_id: 'cam-01',
        zone_id: 'zone-courtyard',
        kind: 'SAFETY',
        level: 1,
        state: 'NOTIFIED',
        escalation_state: 'S3',
        escalation_step_index: 1,
        signal_mode: 'ALERT_FULL',
        rule_id: 'R-01',
        explanation_vi: 'Tín hiệu cho thấy giằng co mạnh (S3) kèm âm thanh nghi ngờ kêu cứu tại Sân trường trung tâm.',
        ack_deadline_at: formatVnIso(new Date(Date.now() + 45 * 1000)),
        acknowledged_by: null,
        acknowledged_at: null,
        snoozed_until: null,
        evidence_viewed: false,
        verify_result: null,
        reason_code: null,
        assigned_to: 'Phạm Văn Trực (R4)',
        case_id: null,
        is_drill: false,
        actions: [
          {
            id: 'act-1',
            action: 'NOTIFIED_PUSH_SIREN',
            actor_id: 'system-c12',
            actor_name: 'Notification Service (C12)',
            note: 'Đã gửi Web Push và kích hoạt còi phòng trực (độ trễ 1.8 giây)',
            created_at: formatVnIso(new Date(Date.now() - 118 * 1000)),
          },
        ],
        version: 1,
        created_at: formatVnIso(new Date(Date.now() - 120 * 1000)),
        updated_at: formatVnIso(new Date(Date.now() - 118 * 1000)),
      },
      {
        id: 'alt-0002',
        event_id: 'evt-0002',
        camera_id: 'cam-03',
        zone_id: 'zone-gate',
        kind: 'TECHNICAL',
        level: 3,
        state: 'ACKNOWLEDGED',
        escalation_state: 'S1',
        escalation_step_index: 1,
        signal_mode: 'ALERT_LOW',
        rule_id: 'QLT-07',
        explanation_vi: 'Lệch giờ đồng bộ NTP trên CAM-03 đạt 235 ms (vượt ngưỡng 200 ms) và độ rõ giảm.',
        ack_deadline_at: formatVnIso(new Date(Date.now() + 300 * 1000)),
        acknowledged_by: 'u-r1',
        acknowledged_at: formatVnIso(new Date(Date.now() - 300 * 1000)),
        snoozed_until: null,
        evidence_viewed: true,
        verify_result: 'NEED_ONSITE_CHECK',
        reason_code: 'TECH_NTP_DRIFT',
        assigned_to: 'Nguyễn Minh Kỹ (R1)',
        case_id: null,
        is_drill: false,
        actions: [
          {
            id: 'act-2',
            action: 'ACKNOWLEDGED',
            actor_id: 'u-r1',
            actor_name: 'Nguyễn Minh Kỹ (R1)',
            note: 'Đã tiếp nhận kiểm tra đồng bộ NTP cổng chính',
            created_at: formatVnIso(new Date(Date.now() - 300 * 1000)),
          },
        ],
        version: 1,
        created_at: formatVnIso(new Date(Date.now() - 360 * 1000)),
        updated_at: formatVnIso(new Date(Date.now() - 300 * 1000)),
      },
    ];

    this.cases = [
      {
        id: 'case-0001',
        title: 'Theo dõi tập trung đông bất thường tại khu vực Sân trường',
        state: 'IN_PROGRESS',
        zone_id: 'zone-courtyard',
        assignee_id: 'u-r4',
        assignee_name: 'Phạm Văn Trực (R4)',
        linked_alert_ids: [],
        linked_event_ids: ['evt-0002'],
        final_outcome: null,
        is_manual_report: false,
        entries: [
          {
            id: 'ce-1',
            author_id: 'u-r5',
            author_name: 'Vũ Thị Quản Lý (R5)',
            content: 'Đã phân công bảo vệ kiểm tra hiện trường và nhắc nhở học sinh giải tán giờ ra chơi.',
            created_at: formatVnIso(new Date(Date.now() - 1800 * 1000)),
          },
        ],
        version: 1,
        created_at: formatVnIso(new Date(Date.now() - 2400 * 1000)),
        updated_at: formatVnIso(new Date(Date.now() - 1800 * 1000)),
      },
    ];

    this.approvals = [
      {
        id: 'apr-0001',
        operation_type: 'SIGNAL_MODE_CHANGE',
        target_id: 'VID-08',
        summary_vi: 'Đề xuất chuyển tín hiệu VID-08 (Vây quanh) từ SHADOW sang ALERT_LOW sau khi đạt KPI GĐ0',
        payload: { signal_type: 'VID-08', target_mode: 'ALERT_LOW' },
        requester_id: 'u-r2',
        requester_name: 'Trần Thị Riêng Tư (R2)',
        requester_role: 'R2',
        status: 'PENDING',
        approver_id: null,
        approver_name: null,
        decision_note: null,
        created_at: formatVnIso(new Date(Date.now() - 3600 * 1000)),
        decided_at: null,
      },
    ];

    this.dutyShifts = [
      {
        id: 'shift-morning',
        user_id: 'u-r4',
        user_name: 'Phạm Văn Trực (R4)',
        role: 'R4',
        shift_label: 'Ca Sáng (06:30 – 12:00)',
        start_at: formatVnIso(new Date(Date.now() - 2 * 3600 * 1000)),
        end_at: formatVnIso(new Date(Date.now() + 4 * 3600 * 1000)),
        is_backup: false,
        checked_in: true,
        checked_in_at: formatVnIso(new Date(Date.now() - 2 * 3600 * 1000)),
        readiness_passed: true,
        handover_note: null,
      },
      {
        id: 'shift-backup',
        user_id: 'u-r5',
        user_name: 'Vũ Thị Quản Lý (R5)',
        role: 'R5',
        shift_label: 'Trực dự phòng & Leo thang cấp 2',
        start_at: formatVnIso(new Date(Date.now() - 2 * 3600 * 1000)),
        end_at: formatVnIso(new Date(Date.now() + 8 * 3600 * 1000)),
        is_backup: true,
        checked_in: true,
        checked_in_at: formatVnIso(new Date(Date.now() - 2 * 3600 * 1000)),
        readiness_passed: true,
        handover_note: null,
      },
    ];

    this.components = [
      { id: 'c01', code: 'C01-C02', name: 'Ingest & Privacy Masking', status: 'MONITORED', cpu_pct: 28, memory_mb: 640, last_heartbeat: now, restart_count: 0 },
      { id: 'c03', code: 'C03-C04', name: 'Stream Relay & Ring Buffer', status: 'MONITORED', cpu_pct: 19, memory_mb: 512, last_heartbeat: now, restart_count: 0 },
      { id: 'c06', code: 'C06-C07', name: 'AI Video Tier 1 & Tier 2', status: 'MONITORED', cpu_pct: 52, memory_mb: 2048, last_heartbeat: now, restart_count: 0 },
      { id: 'c08', code: 'C08', name: 'Audio RAM & Keyword Worker', status: 'MONITORED', cpu_pct: 16, memory_mb: 380, last_heartbeat: now, restart_count: 0 },
      { id: 'c09', code: 'C09-C10', name: 'Risk Engine & Escalation Tracker', status: 'MONITORED', cpu_pct: 8, memory_mb: 190, last_heartbeat: now, restart_count: 0 },
      { id: 'c12', code: 'C12', name: 'Notification Service (Độc lập)', status: 'MONITORED', cpu_pct: 6, memory_mb: 128, last_heartbeat: now, restart_count: 0 },
      { id: 'c19', code: 'C19', name: 'Watchdog & External Heartbeat', status: 'MONITORED', cpu_pct: 4, memory_mb: 96, last_heartbeat: now, restart_count: 0 },
    ];

    this.incidents = [
      {
        id: 'inc-0001',
        component_id: 'cam-03',
        title: 'CAM-03 Cổng chính lệch giờ NTP 235 ms (vượt ngưỡng 200 ms)',
        severity: 'MEDIUM',
        status: 'OPEN',
        detected_at: formatVnIso(new Date(Date.now() - 360 * 1000)),
        resolved_at: null,
      },
    ];

    const rv = 'v1.4.0';
    const mkRule = (id: string, name: string, description: string, threshold: number, window_sec: number, cooldown_sec: number, max_level: AlertLevel, school_hours_only = false): RuleConfig =>
      ({ id, name, description, threshold, window_sec, cooldown_sec, max_level, school_hours_only, version: rv, enabled: true });
    this.rules = [
      mkRule('R-01', 'S3 và (AUD-01, AUD-02, AUD-03 hoặc AUD-06) → Mức 1', 'Xô sát leo thang kèm âm thanh hoặc từ khóa: hai loại bằng chứng độc lập', 0, 10, 30, 1),
      mkRule('R-02', 'S3 rồi S4 (ngã quỵ hoặc nằm bất động từ 20 giây) → Mức 1', 'Hậu quả sau đánh nhau', 0, 30, 30, 1),
      mkRule('R-03', 'Ngã (VID-05/06) kèm AUD-02 hoặc AUD-06 → Mức 1', 'Ngã kèm tiếng kêu cứu', 0, 10, 30, 1),
      mkRule('R-04', 'S3 một mình, tin cậy cao, kéo dài từ 3 giây → Mức 2', 'threshold = độ tin cậy tối thiểu; window_sec = thời lượng tối thiểu', DEFAULT_RISK_PARAMS.s3_min_confidence, DEFAULT_RISK_PARAMS.s3_min_duration_sec, 30, 2),
      mkRule('R-05', 'VID-07 từ 20 giây sau ngã → Mức 2', 'window_sec = thời lượng bất động tối thiểu', 0, DEFAULT_RISK_PARAMS.motionless_min_sec, 30, 2),
      mkRule('R-06', 'S2 và VID-08 → Mức 2', 'Xô sát có người vây quanh', 0, 10, 30, 2),
      mkRule('R-07', 'S2 một mình → Mức 3', 'Xô sát mức trung bình', 0, 10, 30, 3),
      mkRule('R-08', 'AUD-01/02/05/06/07 một mình → tối đa Mức 3', 'Trần của âm thanh và từ khóa', 0, 10, 30, 3),
      mkRule('R-09', 'S1 một mình, AUD-03/04 một mình → Mức 4', 'Chỉ thông tin', 0, 10, 30, 4),
      mkRule('R-10', 'VID-05 ngắn, tự đứng dậy trong 5 giây → Mức 4', 'window_sec = thời gian tự đứng dậy', 0, DEFAULT_RISK_PARAMS.brief_fall_recover_sec, 30, 4),
      mkRule('R-11', 'Tín hiệu mới trong cửa sổ gộp làm tăng mức → Nâng', 'window_sec = cửa sổ gộp', 0, DEFAULT_RISK_PARAMS.merge_window_sec, 30, 1),
      mkRule('R-12', 'Cùng loại/camera/khu vực trong cooldown → Gộp', 'cooldown_sec = thời gian chống lặp', 0, 60, DEFAULT_RISK_PARAMS.cooldown_sec, 1),
      mkRule('R-13', 'Trần mức: âm thanh/từ khóa ≤ Mức 3; VID-02 ≤ Mức 4', 'Không thay đổi được qua cấu hình', 0, 0, 0, 3),
      mkRule('R-14', 'Chất lượng hình thấp: gắn cờ, không hạ Mức 1', 'Sinh thêm cảnh báo kỹ thuật', 0, 0, 0, 1),
      mkRule('R-15', 'Ngữ cảnh giờ học, khu vực (P1)', 'Chưa vận hành (P1)', 0, 0, 0, 1, true),
    ];

    this.keywords = [
      { id: 'kw-1', code: 'KW-A01', group: 'A', label: 'Nhóm A · Tín hiệu kêu cứu khẩn (mã hóa cục bộ)', enabled: true },
      { id: 'kw-2', code: 'KW-A02', group: 'A', label: 'Nhóm A · Tín hiệu gọi hỗ trợ (mã hóa cục bộ)', enabled: true },
      { id: 'kw-3', code: 'KW-B01', group: 'B', label: 'Nhóm B · Tín hiệu đe dọa nghiêm trọng (mã hóa cục bộ)', enabled: true },
    ];

    this.labelingQueue = [
      {
        id: 'lbl-1',
        event_id: 'evt-0002',
        camera_id: 'cam-02',
        zone_id: 'zone-corridor-a',
        dataset_split: 'VAL',
        predicted_signals: ['VID-08', 'VID-02'],
        predicted_level: 2,
        label_a: { annotator_id: 'u-r3', label: 'CORRECT', signal: 'VID-08', reason_code: null, start_sec: 8, end_sec: 14, created_at: now },
        label_b: null,
        created_at: now,
      },
    ];

    this.drills = [
      {
        id: 'drl-0001',
        title: 'Diễn tập định kỳ phản ứng nhanh Mức 1 — Sân trường',
        camera_id: 'cam-01',
        zone_id: 'zone-courtyard',
        target_level: 1,
        status: 'COMPLETED',
        started_at: formatVnIso(new Date(Date.now() - 86400 * 1000)),
        completed_at: formatVnIso(new Date(Date.now() - 86400 * 1000 + 38000)),
        event_created_ms: 0,
        notified_ms: 1650,
        acknowledged_ms: 14200,
        verified_ms: 38000,
        is_drill: true,
      },
    ];

    this.appendAudit('system', 'R1', 'EVIDENCE_CREATED', evd1Id, hash1);
    this.appendAudit('system', 'R1', 'EVIDENCE_CREATED', evd2Id, hash2);
  }

  private dispatchAlertOutbox(alert: AlertRecord, triggerRealSiren: boolean): void {
    const now = formatVnIso();
    if (alert.signal_mode === 'ALERT_LOW') {
      const outItem: OutboxItem = {
        id: `obx-${crypto.randomUUID().slice(0, 8)}`,
        alert_id: alert.id,
        channel: 'DASHBOARD_ONLY',
        payload: { level: alert.level, is_drill: alert.is_drill },
        status: 'SENT',
        attempts: 1,
        created_at: now,
      };
      this.outbox.unshift(outItem);
      this.notificationAttempts.unshift({
        id: `nat-${crypto.randomUUID().slice(0, 8)}`,
        alert_id: alert.id,
        channel: 'DASHBOARD_ONLY',
        recipient: alert.assigned_to || 'Dashboard Phòng trực',
        status: 'DASHBOARD_ONLY',
        latency_ms: 0,
        step_index: alert.escalation_step_index,
        note: 'Chế độ ALERT_LOW: hiển thị Dashboard, không đẩy thông báo/còi (Đặc tả 4.2)',
        created_at: now,
      });
      return;
    }

    const channels: NotificationAttempt['channel'][] =
      alert.level === 1
        ? triggerRealSiren
          ? ['IN_APP', 'WEB_PUSH', 'LOCAL_SIREN', 'SECOND_CHANNEL']
          : ['IN_APP', 'WEB_PUSH', 'SECOND_CHANNEL']
        : alert.level === 2
        ? ['IN_APP', 'WEB_PUSH']
        : alert.level === 3
        ? ['WEB_PUSH']
        : ['DASHBOARD_ONLY'];

    for (const ch of channels) {
      this.outbox.unshift({
        id: `obx-${crypto.randomUUID().slice(0, 8)}`,
        alert_id: alert.id,
        channel: ch,
        payload: { level: alert.level, is_drill: alert.is_drill },
        status: 'SENT',
        attempts: 1,
        created_at: now,
      });
      this.notificationAttempts.unshift({
        id: `nat-${crypto.randomUUID().slice(0, 8)}`,
        alert_id: alert.id,
        channel: ch,
        recipient: alert.assigned_to || 'Người trực ca hiện tại',
        status: ch === 'DASHBOARD_ONLY' ? 'DASHBOARD_ONLY' : 'SENT',
        latency_ms: Math.max(0, Date.now() - new Date(alert.created_at).getTime()),
        step_index: alert.escalation_step_index,
        note: `${ch} cho Mức ${alert.level}${alert.is_drill ? ' [DIỄN TẬP]' : ''}`,
        created_at: now,
      });
    }
  }

  /** Phân chia tập dữ liệu ổn định theo mã sự kiện (HS03 mục 6: phát triển / kiểm tra / giữ kín) */
  private datasetSplitFor(eventId: string): 'DEV' | 'VAL' | 'HOLDOUT' {
    const h = crypto.createHash('sha256').update(eventId).digest()[0] % 10;
    return h < 6 ? 'DEV' : h < 8 ? 'VAL' : 'HOLDOUT';
  }

  public setEvidenceExpiry(eventId: string, expiresMs: number): void {
    for (const e of this.evidence) {
      if (e.event_id === eventId) e.expires_at = formatVnIso(new Date(expiresMs));
    }
  }

  public triggerRiskEvent(params: {
    camera_id: string;
    signals: Array<{ type: SignalType; confidence: number; duration_sec?: number; self_recovered?: boolean; repeat_count?: number; high_speed?: boolean }>;
    low_image_quality?: boolean;
    school_hours_active?: boolean;
    is_drill?: boolean;
    trigger_real_siren?: boolean;
    actor: UserAccount;
  }): {
    event: EventRecord;
    alert: AlertRecord | null;
    evaluation: ReturnType<typeof evaluateRisk>;
    dropped_signals: SignalType[];
  } {
    const cam = this.cameras.find((c) => c.id === params.camera_id);
    if (!cam) throw new RiskInputError('CAMERA_NOT_FOUND', 'Không tìm thấy camera.', 404);
    const zone = this.zones.find((z) => z.id === cam.zone_id);
    if (!zone) throw new RiskInputError('ZONE_NOT_FOUND', 'Camera chưa được gán khu vực hợp lệ.', 409);
    if (!Array.isArray(params.signals) || params.signals.length === 0) {
      throw new RiskInputError('SIGNALS_REQUIRED', 'Cần ít nhất một tín hiệu.', 400);
    }
    for (const sg of params.signals) {
      if (!ALL_SIGNAL_TYPES.includes(sg.type)) {
        throw new RiskInputError('INVALID_SIGNAL_TYPE', `Loại tín hiệu không hợp lệ: ${String(sg.type)}.`, 400);
      }
      if (typeof sg.confidence !== 'number' || !Number.isFinite(sg.confidence) || sg.confidence < 0 || sg.confidence > 1) {
        throw new RiskInputError('INVALID_CONFIDENCE', 'Độ tin cậy phải nằm trong khoảng [0, 1].', 400);
      }
      if (sg.duration_sec !== undefined && (!Number.isFinite(sg.duration_sec) || sg.duration_sec < 0)) {
        throw new RiskInputError('INVALID_DURATION', 'Thời lượng tín hiệu không hợp lệ.', 400);
      }
    }
    const nowMs = Date.now();

    // Đặc tả 8.1: khu vực chưa duyệt thu âm → track audio bị cắt tại Ingest, không vào AI;
    // từ khóa chỉ hợp lệ khi nhóm từ khóa tương ứng đã được duyệt và đang bật (AI-09).
    const dropped_signals: SignalType[] = [];
    const usable = params.signals.filter((sg) => {
      if (sg.type.startsWith('AUD-')) {
        if (!zone.audio_approved) { dropped_signals.push(sg.type); return false; }
        if (KEYWORD_SIGNAL_TYPES.includes(sg.type)) {
          const grp = sg.type === 'AUD-06' ? 'A' : 'B';
          if (!this.keywords.some((k) => k.enabled && k.group === grp)) { dropped_signals.push(sg.type); return false; }
        }
      }
      return true;
    });

    // Diễn tập chạy trọn chuỗi cảnh báo độc lập với chế độ tín hiệu (Đặc tả 7.10); dữ liệu diễn tập gắn is_drill
    // (diễn tập bỏ qua SHADOW/OFF nhưng vẫn tôn trọng ALERT_LOW: chỉ hiển thị Dashboard, không đẩy)
    const modes: Record<SignalType, SignalMode> = params.is_drill
      ? (Object.fromEntries(
          ALL_SIGNAL_TYPES.map((t) => [t, this.signalModes[t] === 'ALERT_LOW' ? 'ALERT_LOW' : 'ALERT_FULL'])
        ) as Record<SignalType, SignalMode>)
      : this.signalModes;
    const recorded = usable.filter((sg) => (modes[sg.type] ?? 'SHADOW') !== 'OFF');
    const nullResult = (evaluation: ReturnType<typeof evaluateRisk> | null) =>
      ({ event: null as unknown as EventRecord, alert: null, evaluation: evaluation as ReturnType<typeof evaluateRisk>, dropped_signals });
    if (recorded.length === 0) return nullResult(null);

    const recentAlert = this.alerts.find(
      (a) => a.camera_id === cam.id && a.state !== 'CLOSED' && a.kind === 'SAFETY' && Boolean(a.is_drill) === Boolean(params.is_drill)
    );

    const evalOut = evaluateRisk({
      camera_id: cam.id,
      zone_id: zone.id,
      signals: recorded.map((sg) => ({ ...sg, timestamp: formatVnIso() })),
      low_image_quality: Boolean(params.low_image_quality),
      school_hours_active: params.school_hours_active ?? true,
      zone_threshold_override: zone.level_threshold_override,
      signal_modes: modes,
      existing_recent_alert: recentAlert
        ? {
            id: recentAlert.id,
            level: recentAlert.level,
            last_updated_ms: new Date(recentAlert.updated_at).getTime(),
            cooldown_sec: this.riskParams.cooldown_sec,
          }
        : null,
      params: this.riskParams,
      now_ms: nowMs,
      model_version: 'pose-t2-v1.2.0 + audio-ram-v1.1.0',
      rule_version: `rules-v1.4.${this.ruleSetPatch}`,
    });
    // Không quy tắc nào khớp (VID-01, VID-08... chỉ là ngữ cảnh): không tạo Event
    if (evalOut.no_rule_matched) return nullResult(evalOut);

    const eventId = `evt-${crypto.randomUUID().slice(0, 8)}`;
    const evdId = `evd-${crypto.randomUUID().slice(0, 8)}`;
    const sha = crypto.createHash('sha256').update(`${eventId}:${cam.id}:${nowMs}`).digest('hex');

    // Thời hạn lưu theo loại dữ liệu (Đặc tả 8.2): diễn tập 30 ngày; SHADOW chưa gán nhãn 7 ngày;
    // clip của cảnh báo chờ xác minh giữ tối thiểu bằng thời hạn clip bị xác nhận là nhầm (14 ngày).
    const retentionDays = params.is_drill
      ? this.retentionPolicy.drill_days
      : evalOut.effective_mode === 'SHADOW'
      ? this.retentionPolicy.shadow_unlabeled_days
      : this.retentionPolicy.false_positive_days;
    const evd: EvidenceRecord = {
      id: evdId,
      event_id: eventId,
      camera_id: cam.id,
      zone_id: zone.id,
      clip_duration_sec: 30,
      pre_sec: 10,
      post_sec: 20,
      sha256_hash: sha,
      masked_verified: true,
      audio_stripped: !zone.audio_approved,
      preview_image: cam.preview_image,
      created_at: formatVnIso(),
      expires_at: formatVnIso(new Date(nowMs + retentionDays * DAY_MS)),
    };
    evd.clip_status = 'NONE';
    this.evidence.unshift(evd);

    const nowIso = formatVnIso();
    const isShadowEvent = evalOut.effective_mode === 'SHADOW';
    const evt: EventRecord = {
      id: eventId,
      camera_id: cam.id,
      zone_id: zone.id,
      state: isShadowEvent ? 'RECORDED_SHADOW' : evalOut.deduplicated_action === 'COOLDOWN_SKIP' ? 'MERGED' : 'ALERTED',
      signal_types: recorded.map((sg) => sg.type),
      signals_detail: recorded.map((sg) => ({
        type: sg.type,
        confidence: sg.confidence,
        duration_sec: sg.duration_sec,
        self_recovered: sg.self_recovered,
        repeat_count: sg.repeat_count,
        high_speed: sg.high_speed,
        mode: modes[sg.type] ?? 'SHADOW',
        model_version: evalOut.model_version,
        rule_version: evalOut.rule_version,
        timestamp: nowIso,
      })),
      signal_mode: evalOut.effective_mode,
      level: evalOut.level,
      escalation_stage: evalOut.escalation_stage,
      rule_id: evalOut.rule_id,
      rule_version: evalOut.rule_version,
      model_version: evalOut.model_version,
      explanation_vi: evalOut.explanation_vi,
      low_quality_flagged: evalOut.low_quality_flagged,
      is_drill: Boolean(params.is_drill),
      evidence_id: evdId,
      start_at: formatVnIso(new Date(nowMs - 10 * 1000)),
      end_at: formatVnIso(new Date(nowMs + 20 * 1000)),
      occurred_at: nowIso,
      version: 1,
    };
    this.events.unshift(evt);
    this.appendAudit(params.actor.id, params.actor.role, 'EVENT_CREATED', eventId, sha);
    try { this.hooks.onEvidenceCreated?.(evd, evt); } catch (e) { console.error('onEvidenceCreated', e); }

    // Đặc tả 3.4 bước 4: Event SHADOW được lưu kèm bằng chứng và đưa vào hàng đợi gán nhãn (không tính diễn tập)
    if (isShadowEvent && !params.is_drill) {
      this.labelingQueue.unshift({
        id: `lbl-${crypto.randomUUID().slice(0, 8)}`,
        event_id: eventId,
        camera_id: cam.id,
        zone_id: zone.id,
        dataset_split: this.datasetSplitFor(eventId),
        predicted_signals: recorded.map((sg) => sg.type),
        predicted_level: evalOut.level,
        label_a: null,
        label_b: null,
        created_at: nowIso,
      });
    }

    // R-14: chất lượng hình thấp sinh cảnh báo kỹ thuật riêng, không hạ cảnh báo an toàn
    if (evalOut.low_quality_flagged) {
      this.createTechnicalAlert({
        camera_id: cam.id,
        zone_id: zone.id,
        rule_id: 'R-14/QLT',
        explanation_vi: `Chất lượng hình ảnh thấp trên ${cam.name} tại thời điểm phát hiện ${eventId} (R-14).`,
        actor_id: 'quality-c05',
        actor_name: 'Quality Monitor (C05)',
      });
    }

    let alertResult: AlertRecord | null = null;
    if (evalOut.effective_mode !== 'SHADOW' && evalOut.effective_mode !== 'OFF' && evalOut.should_emit) {
      const triggerRealSiren = !params.is_drill || Boolean(params.trigger_real_siren);
      if (evalOut.deduplicated_action === 'UPGRADE' && recentAlert) {
        recentAlert.level = evalOut.level;
        recentAlert.signal_mode = evalOut.effective_mode;
        recentAlert.escalation_state = evalOut.escalation_stage;
        recentAlert.rule_id = evalOut.rule_id;
        recentAlert.explanation_vi = evalOut.explanation_vi;
        recentAlert.updated_at = nowIso;
        recentAlert.escalation_started_at = nowIso; // thông báo lại ngay, đồng hồ leo thang tính lại (R-11)
        recentAlert.ack_deadline_at = this.ackDeadlineFor(evalOut.level, nowMs);
        recentAlert.version += 1;
        recentAlert.level_history = [
          ...(recentAlert.level_history || []),
          { level: evalOut.level, rule_id: evalOut.rule_id, changed_at: nowIso },
        ];
        // Đặc tả 6.5: nâng lên Mức 1 hủy tạm hoãn
        if (evalOut.level === 1 && recentAlert.state === 'SNOOZED') {
          recentAlert.snoozed_until = null;
          recentAlert.snooze_reason = null;
          recentAlert.state = 'NOTIFIED';
        }
        recentAlert.actions.push({
          id: crypto.randomUUID(),
          action: 'LEVEL_UPGRADED',
          actor_id: 'risk-engine',
          actor_name: 'Risk Engine (C09)',
          note: `Nâng mức cảnh báo lên Mức ${evalOut.level} (${evalOut.rule_id})`,
          created_at: nowIso,
        });
        this.dispatchAlertOutbox(recentAlert, triggerRealSiren);
        alertResult = recentAlert;
        this.broadcastSse('alert.updated', { alert: recentAlert });
      } else {
        const primaryDuty = this.dutyShifts.find((s) => !s.is_backup && s.checked_in);
        const newAlert: AlertRecord = {
          id: `alt-${crypto.randomUUID().slice(0, 8)}`,
          event_id: eventId,
          camera_id: cam.id,
          zone_id: zone.id,
          kind: 'SAFETY',
          level: evalOut.level,
          state: 'NOTIFIED',
          escalation_state: evalOut.escalation_stage,
          escalation_step_index: 1,
          signal_mode: evalOut.effective_mode,
          rule_id: evalOut.rule_id,
          explanation_vi: evalOut.explanation_vi,
          ack_deadline_at: this.ackDeadlineFor(evalOut.level, nowMs),
          escalation_started_at: nowIso,
          acknowledged_by: null,
          acknowledged_at: null,
          snoozed_until: null,
          snooze_reason: null,
          evidence_viewed: false,
          verify_result: null,
          reason_code: null,
          assigned_to: primaryDuty?.user_name || 'Người trực ca hiện tại',
          case_id: null,
          is_drill: Boolean(params.is_drill),
          level_history: [{ level: evalOut.level, rule_id: evalOut.rule_id, changed_at: nowIso }],
          verifications: [],
          actions: [
            {
              id: crypto.randomUUID(),
              action: 'NOTIFIED',
              actor_id: 'system-c12',
              actor_name: 'Notification Service (C12)',
              note:
                evalOut.effective_mode === 'ALERT_LOW'
                  ? `Ghi nhận Dashboard Mức ${evalOut.level} (Chế độ ALERT_LOW không đẩy)`
                  : `Phát thông báo Mức ${evalOut.level}${params.is_drill ? ' [DIỄN TẬP]' : ''}`,
              created_at: nowIso,
            },
          ],
          version: 1,
          created_at: nowIso,
          updated_at: nowIso,
        };
        // Lưu trước, gửi sau: Alert và outbox ghi cùng một đơn vị công việc
        this.alerts.unshift(newAlert);
        this.dispatchAlertOutbox(newAlert, triggerRealSiren);
        alertResult = newAlert;
        this.broadcastSse('alert.created', { alert: newAlert });
      }
    }

    return { event: evt, alert: alertResult, evaluation: evalOut, dropped_signals };
  }

  /** Hạn tiếp nhận theo Đặc tả 6.4: Mức 1/2 theo chính sách; Mức 3 nhắc sau 15 phút; Mức 4 chỉ ghi nhận (không có hạn) */
  public ackDeadlineFor(level: AlertLevel, nowMs: number): string | null {
    const pol = this.escalationPolicy;
    if (level === 1) return formatVnIso(new Date(nowMs + pol.level1_ack_sla_sec * 1000));
    if (level === 2) return formatVnIso(new Date(nowMs + pol.level2_ack_sla_sec * 1000));
    if (level === 3) return formatVnIso(new Date(nowMs + pol.level3_remind_sec * 1000));
    return null;
  }

  public checkDutyReadiness(actor?: UserAccount): { ready: boolean; alert?: AlertRecord } {
    const primaryCheckedIn = this.dutyShifts.some((s) => !s.is_backup && s.checked_in && s.readiness_passed);
    if (primaryCheckedIn) {
      return { ready: true };
    }
    const backup = this.dutyShifts.find((s) => s.is_backup);
    const alert = this.createTechnicalAlert({
      camera_id: this.cameras[0]?.id || 'cam-01',
      zone_id: this.zones[0]?.id || 'zone-courtyard',
      rule_id: 'NOT-05',
      explanation_vi: 'Không có người trực sẵn sàng (ca chính chưa nhận ca hoặc kiểm tra thiết bị chưa đạt).',
      actor_id: actor?.id || 'system-not05',
      actor_name: backup?.user_name || 'Quản lý nhà trường (R5)',
    });
    return { ready: false, alert };
  }

  /** Xóa theo chính sách lưu (Đặc tả 8.2). Không bao giờ xóa bằng chứng của vụ việc hoặc cảnh báo còn mở. */
  public runStorageCleanup(actor: UserAccount, nowMs = Date.now()): { deleted_count: number; preserved_open_cases_count: number } {
    const protectedEventIds = new Set<string>();
    for (const c of this.cases) {
      if (c.state !== 'CLOSED' && c.state !== 'CANCELLED') {
        for (const eid of c.linked_event_ids) protectedEventIds.add(eid);
      }
    }
    for (const a of this.alerts) {
      if (a.kind === 'SAFETY' && a.state !== 'CLOSED') protectedEventIds.add(a.event_id);
    }
    let deleted_count = 0;
    let preserved_open_cases_count = 0;
    const kept: EvidenceRecord[] = [];
    const deletedEventIds = new Set<string>();
    for (const evd of this.evidence) {
      const expired = new Date(evd.expires_at).getTime() <= nowMs;
      if (expired) {
        if (protectedEventIds.has(evd.event_id)) {
          preserved_open_cases_count += 1;
          kept.push(evd);
        } else {
          deleted_count += 1;
          deletedEventIds.add(evd.event_id);
          try { this.hooks.onEvidenceDeleted?.(evd); } catch (e) { console.error('onEvidenceDeleted', e); }
        }
      } else {
        kept.push(evd);
      }
    }
    this.evidence = kept;
    for (const e of this.events) {
      if (deletedEventIds.has(e.id)) { e.evidence_id = null; e.state = 'ARCHIVED'; }
    }
    this.lastCleanupMs = nowMs;
    this.appendAudit(actor.id, actor.role, 'STORAGE_CLEANUP_RUN', `deleted=${deleted_count};preserved=${preserved_open_cases_count}`);
    return { deleted_count, preserved_open_cases_count };
  }

  public createTypeDApproval(params: {
    operation_type: TypeDOperation;
    target_id: string;
    summary_vi: string;
    payload: Record<string, unknown>;
    requester: UserAccount;
  }): ApprovalRequest {
    const req: ApprovalRequest = {
      id: `apr-${crypto.randomUUID().slice(0, 8)}`,
      operation_type: params.operation_type,
      target_id: params.target_id,
      summary_vi: params.summary_vi,
      payload: params.payload,
      requester_id: params.requester.id,
      requester_name: params.requester.full_name,
      requester_role: params.requester.role,
      status: 'PENDING',
      approver_id: null,
      approver_name: null,
      decision_note: null,
      created_at: formatVnIso(),
      decided_at: null,
    };
    this.approvals.unshift(req);
    this.appendAudit(params.requester.id, params.requester.role, 'APPROVAL_REQUESTED', req.id);
    this.broadcastSse('approval.requested', { approval: req });
    return req;
  }

  public decideApproval(
    approvalId: string,
    approver: UserAccount,
    approved: boolean,
    note: string
  ): { ok: true; approval: ApprovalRequest } | { ok: false; status: number; code: string; message: string } {
    const req = this.approvals.find((a) => a.id === approvalId);
    if (!req) {
      return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Không tìm thấy yêu cầu phê duyệt.' };
    }
    if (req.status !== 'PENDING') {
      return { ok: false, status: 409, code: 'ALREADY_DECIDED', message: 'Yêu cầu này đã được xử lý trước đó.' };
    }
    if (req.requester_id === approver.id) {
      return {
        ok: false,
        status: 403,
        code: 'TWO_PERSON_VIOLATION',
        message: 'Vi phạm quy tắc duyệt hai người: người phê duyệt phải khác người yêu cầu.',
      };
    }

    // Người duyệt phải thuộc vai trò có quyền D cho đúng thao tác (ma trận Đặc tả 9.2)
    if (!APPROVER_ROLES[req.operation_type]?.includes(approver.role)) {
      return {
        ok: false,
        status: 403,
        code: 'APPROVER_ROLE_NOT_ALLOWED',
        message: 'Vai trò của bạn không được phép phê duyệt loại thao tác này theo ma trận quyền (Đặc tả 9.2).',
      };
    }
    if (approved && req.operation_type === 'SIGNAL_MODE_CHANGE') {
      const chk = this.validateSignalModeChange(String(req.payload.signal_type), String(req.payload.target_mode));
      if (!chk.ok) return { ok: false, status: chk.status, code: chk.code, message: chk.message };
    }

    req.status = approved ? 'APPROVED' : 'REJECTED';
    req.approver_id = approver.id;
    req.approver_name = approver.full_name;
    req.decision_note = note;
    req.decided_at = formatVnIso();

    if (approved) {
      if (req.operation_type === 'SIGNAL_MODE_CHANGE') {
        const sig = req.payload.signal_type as SignalType;
        const mode = req.payload.target_mode as SignalMode;
        if (sig && mode) {
          this.signalModes[sig] = mode;
          this.signalModeSince[sig] = formatVnIso();
          this.broadcastSse('status.ai', { signal_type: sig, mode });
        }
      } else if (req.operation_type === 'PRIVACY_MASK_UPDATE') {
        const cam = this.cameras.find((c) => c.id === req.target_id);
        if (cam && Array.isArray(req.payload.privacy_masks)) {
          cam.privacy_masks = req.payload.privacy_masks as CameraRecord['privacy_masks'];
          cam.version += 1;
          cam.updated_at = formatVnIso();
          try { this.hooks.onCameraConfigChanged?.(cam.id); } catch (e) { console.error('onCameraConfigChanged', e); }
          // Check privacy mask coverage ratio (>50% frame covered -> technical alert)
          const totalMaskedAreaPct = cam.privacy_masks.reduce((acc, m) => acc + ((m.w * m.h) / 100), 0);
          if (totalMaskedAreaPct > 50) {
            this.createTechnicalAlert({
              camera_id: cam.id,
              zone_id: cam.zone_id,
              rule_id: 'ZONE-05/MASK-OVERLAP',
              explanation_vi: `Vùng che riêng tư trên ${cam.name} phủ ${Math.round(totalMaskedAreaPct)}% (>50% khung hình), làm suy giảm vùng quan sát.`,
              actor_id: approver.id,
              actor_name: approver.full_name,
            });
          }
        }
      } else if (req.operation_type === 'KEYWORD_LIST_UPDATE') {
        const kwId = req.payload.keyword_id as string;
        const enabled = req.payload.enabled as boolean;
        const kw = this.keywords.find((k) => k.id === kwId);
        if (kw && typeof enabled === 'boolean') {
          kw.enabled = enabled;
        }
      } else if (req.operation_type === 'RULE_UPDATE') {
        const r = this.rules.find((item) => item.id === req.target_id);
        if (r) {
          if (typeof req.payload.threshold === 'number') r.threshold = req.payload.threshold;
          if (typeof req.payload.window_sec === 'number') r.window_sec = req.payload.window_sec;
          if (typeof req.payload.cooldown_sec === 'number') r.cooldown_sec = req.payload.cooldown_sec;
          if (typeof req.payload.enabled === 'boolean') r.enabled = req.payload.enabled;
          // Mọi thay đổi tạo phiên bản mới (Đặc tả 7.9): không sửa trực tiếp quy tắc đang chạy
          this.ruleSetPatch += 1;
          r.version = `v1.4.${this.ruleSetPatch}`;
          this.applyRuleToParams(r);
        }
      } else if (req.operation_type === 'EVIDENCE_DOWNLOAD') {
        const issued = this.issueDownloadToken(req);
        req.payload = { ...req.payload, download_token: issued.token, download_expires_at: issued.expires_at, download_used: false };
      } else if (req.operation_type === 'RETENTION_POLICY_UPDATE') {
        const p = req.payload as Partial<RetentionPolicy>;
        if (typeof p.clip_days === 'number') this.retentionPolicy.clip_days = p.clip_days;
        if (typeof p.metadata_days === 'number') this.retentionPolicy.metadata_days = p.metadata_days;
        if (typeof p.shadow_unlabeled_days === 'number') this.retentionPolicy.shadow_unlabeled_days = p.shadow_unlabeled_days;
        if (typeof p.shadow_labeled_days === 'number') this.retentionPolicy.shadow_labeled_days = p.shadow_labeled_days;
        if (typeof p.false_positive_days === 'number') this.retentionPolicy.false_positive_days = p.false_positive_days;
        if (typeof p.confirmed_after_close_months === 'number') this.retentionPolicy.confirmed_after_close_months = p.confirmed_after_close_months;
        if (typeof p.ai_signals_months === 'number') this.retentionPolicy.ai_signals_months = p.ai_signals_months;
        if (typeof p.drill_days === 'number') this.retentionPolicy.drill_days = p.drill_days;
      }
    }

    this.appendAudit(approver.id, approver.role, approved ? 'APPROVAL_APPROVED' : 'APPROVAL_REJECTED', req.id);
    this.broadcastSse('approval.decided', { approval: req });
    return { ok: true, approval: req };
  }

  // ───────────────────────── Chế độ tín hiệu: quy tắc chuyển (Đặc tả 5.5) ─────────────────────────
  public validateSignalModeChange(
    sigType: string,
    targetMode: string,
    nowMs = Date.now()
  ): { ok: true } | { ok: false; status: number; code: string; message: string } {
    if (!ALL_SIGNAL_TYPES.includes(sigType as SignalType)) {
      return { ok: false, status: 404, code: 'SIGNAL_TYPE_UNKNOWN', message: 'Loại tín hiệu không tồn tại.' };
    }
    if (!ALL_SIGNAL_MODES.includes(targetMode as SignalMode)) {
      return { ok: false, status: 400, code: 'INVALID_MODE', message: 'Chế độ tín hiệu không hợp lệ.' };
    }
    const sig = sigType as SignalType;
    const target = targetMode as SignalMode;
    const rank: Record<SignalMode, number> = { OFF: 0, SHADOW: 1, ALERT_LOW: 2, ALERT_FULL: 3 };
    if (KEYWORD_SIGNAL_TYPES.includes(sig) && (target === 'ALERT_LOW' || target === 'ALERT_FULL')) {
      return {
        ok: false, status: 400, code: 'KEYWORD_SHADOW_ONLY',
        message: 'Từ khóa (AUD-06, AUD-07) chỉ được ở SHADOW cho tới khi có quyết định riêng bằng văn bản của nhà trường (Đặc tả 5.5).',
      };
    }
    const current = this.signalModes[sig];
    if (current === target) return { ok: false, status: 409, code: 'MODE_UNCHANGED', message: 'Chế độ tín hiệu không thay đổi.' };
    if (rank[target] > rank[current] + 1) {
      return {
        ok: false, status: 400, code: 'MODE_SKIP_NOT_ALLOWED',
        message: 'Không được nhảy cóc chế độ: phải đi theo thứ tự OFF → SHADOW → ALERT_LOW → ALERT_FULL (Đặc tả 5.5).',
      };
    }
    // Điều kiện thời gian áp dụng ở môi trường vận hành thật (PILOT): SHADOW ≥ 4 tuần, ALERT_LOW ≥ 2 tuần
    if (this.featureStatus.environment === 'PILOT' && rank[target] > rank[current]) {
      const sinceMs = new Date(this.signalModeSince[sig] || 0).getTime();
      const days = (nowMs - sinceMs) / DAY_MS;
      if (current === 'SHADOW' && target === 'ALERT_LOW' && days < SHADOW_MIN_DWELL_DAYS) {
        return { ok: false, status: 409, code: 'MODE_DWELL_NOT_MET', message: `Cần SHADOW tối thiểu ${SHADOW_MIN_DWELL_DAYS} ngày trên dữ liệu thật trước khi bật ALERT_LOW (hiện ${Math.floor(days)} ngày).` };
      }
      if (current === 'ALERT_LOW' && target === 'ALERT_FULL' && days < ALERT_LOW_MIN_DWELL_DAYS) {
        return { ok: false, status: 409, code: 'MODE_DWELL_NOT_MET', message: `Cần chạy ALERT_LOW tối thiểu ${ALERT_LOW_MIN_DWELL_DAYS} ngày trước khi bật ALERT_FULL (hiện ${Math.floor(days)} ngày).` };
      }
    }
    return { ok: true };
  }

  /** Áp thông số quy tắc đã được duyệt vào Risk Engine (không hard-code: Hồ sơ 02 mục 8) */
  public applyRuleToParams(r: RuleConfig): void {
    const p = this.riskParams;
    switch (r.id) {
      case 'R-04': p.s3_min_confidence = r.threshold; p.s3_min_duration_sec = r.window_sec; break;
      case 'R-05': p.motionless_min_sec = r.window_sec; break;
      case 'R-10': p.brief_fall_recover_sec = r.window_sec; break;
      case 'R-11': p.merge_window_sec = r.window_sec; break;
      case 'R-12': p.cooldown_sec = r.cooldown_sec; break;
      default: break;
    }
  }

  // ───────────────────────── Liên kết tải bằng chứng có chữ ký, hết hạn ngắn, dùng một lần ─────────────────────────
  private signDownload(approvalId: string, evidenceId: string, requesterId: string, expMs: number): string {
    return crypto.createHmac('sha256', this.downloadSecret).update(`${approvalId}|${evidenceId}|${requesterId}|${expMs}`).digest('hex');
  }

  public issueDownloadToken(req: ApprovalRequest, nowMs = Date.now()): { token: string; expires_at: string } {
    const expMs = nowMs + DOWNLOAD_LINK_TTL_MS;
    const sig = this.signDownload(req.id, req.target_id, req.requester_id, expMs);
    return { token: `${req.id}.${expMs}.${sig}`, expires_at: formatVnIso(new Date(expMs)) };
  }

  public consumeDownloadToken(
    evidenceId: string,
    token: string,
    userId: string,
    nowMs = Date.now()
  ): { ok: true; approval: ApprovalRequest } | { ok: false; status: number; code: string; message: string } {
    const [approvalId, expRaw, sig] = String(token || '').split('.');
    const req = this.approvals.find((a) => a.id === approvalId);
    if (!req || req.operation_type !== 'EVIDENCE_DOWNLOAD' || req.status !== 'APPROVED' || req.target_id !== evidenceId) {
      return { ok: false, status: 403, code: 'DOWNLOAD_TOKEN_INVALID', message: 'Liên kết tải không hợp lệ.' };
    }
    const expMs = Number(expRaw);
    const expected = this.signDownload(req.id, req.target_id, req.requester_id, expMs);
    const a = Buffer.from(sig || '', 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, status: 403, code: 'DOWNLOAD_TOKEN_INVALID', message: 'Chữ ký liên kết tải không hợp lệ.' };
    }
    if (req.requester_id !== userId) {
      return { ok: false, status: 403, code: 'DOWNLOAD_NOT_REQUESTER', message: 'Chỉ người yêu cầu được dùng liên kết tải này.' };
    }
    if (req.payload.download_used === true || !Number.isFinite(expMs) || expMs < nowMs) {
      return { ok: false, status: 410, code: 'DOWNLOAD_LINK_EXPIRED', message: 'Liên kết tải đã hết hạn hoặc đã được dùng.' };
    }
    req.payload = { ...req.payload, download_used: true };
    return { ok: true, approval: req };
  }

  // ───────────────────────── Bộ định thời: leo thang, tạm hoãn, bảo trì, nhắc, xóa theo chính sách ─────────────────────────
  private recordNotification(alert: AlertRecord, channel: NotificationAttempt['channel'], recipient: string, note: string): void {
    const now = formatVnIso();
    this.outbox.unshift({
      id: `obx-${crypto.randomUUID().slice(0, 8)}`,
      alert_id: alert.id,
      channel,
      payload: { level: alert.level, is_drill: alert.is_drill },
      status: 'SENT',
      attempts: 1,
      created_at: now,
    });
    this.notificationAttempts.unshift({
      id: `nat-${crypto.randomUUID().slice(0, 8)}`,
      alert_id: alert.id,
      channel,
      recipient,
      status: channel === 'DASHBOARD_ONLY' ? 'DASHBOARD_ONLY' : 'SENT',
      latency_ms: Math.max(0, Date.now() - new Date(alert.created_at).getTime()),
      step_index: alert.escalation_step_index,
      note: `${note}${alert.is_drill ? ' [DIỄN TẬP]' : ''}`,
      created_at: now,
    });
  }

  private nameOf(role: RoleCode, backup?: boolean): string {
    const shift = this.dutyShifts.find((s) => (backup ? s.is_backup : s.role === role));
    return shift?.user_name || this.users.find((u) => u.role === role)?.full_name || `Người nhận (${role})`;
  }

  /** Chuyển cảnh báo sang bước leo thang kế tiếp (Đặc tả 6.4); bước 4 = ESCALATION_EXHAUSTED */
  public advanceEscalation(alert: AlertRecord, toIndex: number, nowMs = Date.now()): void {
    const nowIso = formatVnIso(new Date(nowMs));
    alert.escalation_step_index = toIndex;
    alert.updated_at = nowIso;
    alert.version += 1;
    if (toIndex >= 4) {
      alert.state = 'ESCALATION_EXHAUSTED';
      this.recordNotification(alert, 'LOCAL_SIREN', 'Phòng trực / Phòng bảo vệ', 'Hết danh sách leo thang: còi liên tục, banner toàn màn hình');
      this.recordNotification(alert, 'IN_APP', 'Toàn bộ người trực', 'ESCALATION_EXHAUSTED: nhắc lặp mỗi 60 giây đến khi có người tiếp nhận');
      this.lastExhaustedRepeatMs.set(alert.id, nowMs);
    } else {
      alert.state = 'ESCALATED';
      if (toIndex === 2) {
        this.recordNotification(alert, 'WEB_PUSH', `${this.nameOf('R5', true)} / ${this.nameOf('R5')}`, 'Leo thang bước 1: người dự phòng và người quản lý');
        if (alert.level === 1) this.recordNotification(alert, 'SECOND_CHANNEL', this.nameOf('R5'), 'Leo thang bước 1: kênh thứ hai độc lập');
      } else {
        this.recordNotification(
          alert,
          alert.level === 1 ? 'SECOND_CHANNEL' : 'WEB_PUSH',
          alert.level === 1 ? 'Người phụ trách an ninh / lãnh đạo (gọi thoại)' : this.nameOf('R5'),
          alert.level === 1 ? 'Leo thang bước 2: gọi thoại người phụ trách an ninh hoặc lãnh đạo' : 'Leo thang bước 2: người quản lý'
        );
      }
    }
    alert.actions.push({
      id: crypto.randomUUID(),
      action: toIndex >= 4 ? 'ESCALATION_EXHAUSTED' : 'ESCALATED',
      actor_id: 'escalation-c11',
      actor_name: 'Escalation Tracker (C11)',
      note: toIndex >= 4 ? 'Hết danh sách leo thang mà chưa có người tiếp nhận' : `Tự động leo thang sang bước ${toIndex - 1} do quá hạn tiếp nhận`,
      created_at: nowIso,
    });
    this.broadcastSse('alert.escalated', { alert });
  }

  public tick(nowMs = Date.now()): { escalated: number; exhausted: number; snooze_expired: number; reminders: number; maintenance_ended: number; cleaned: number } {
    const out = { escalated: 0, exhausted: 0, snooze_expired: 0, reminders: 0, maintenance_ended: 0, cleaned: 0 };
    const pol = this.escalationPolicy;
    const nowIso = formatVnIso(new Date(nowMs));
    for (const a of this.alerts) {
      if (a.kind !== 'SAFETY') continue;
      // Tạm hoãn tự hết hạn (Đặc tả 6.5)
      if (a.state === 'SNOOZED' && a.snoozed_until && new Date(a.snoozed_until).getTime() <= nowMs) {
        a.state = 'NOTIFIED'; a.snoozed_until = null; a.snooze_reason = null;
        a.escalation_started_at = nowIso; a.updated_at = nowIso; a.version += 1;
        a.ack_deadline_at = this.ackDeadlineFor(a.level, nowMs);
        a.actions.push({ id: crypto.randomUUID(), action: 'SNOOZE_EXPIRED', actor_id: 'scheduler', actor_name: 'Bộ định thời', note: 'Hết hạn tạm hoãn, cảnh báo quay lại chờ tiếp nhận', created_at: nowIso });
        this.broadcastSse('alert.updated', { alert: a });
        out.snooze_expired += 1;
        continue;
      }
      // Leo thang tự động theo hạn (Đặc tả 6.4): chỉ Mức 1 và 2
      if ((a.state === 'NOTIFIED' || a.state === 'ESCALATED') && (a.level === 1 || a.level === 2)) {
        const base = new Date(a.escalation_started_at || a.created_at).getTime();
        const el = (nowMs - base) / 1000;
        const [s1, s2, ex] = a.level === 1
          ? [pol.level1_ack_sla_sec, pol.level1_step2_sec, pol.level1_exhausted_sec]
          : [pol.level2_ack_sla_sec, pol.level2_step2_sec, pol.level2_exhausted_sec];
        const target = el >= ex ? 4 : el >= s2 ? 3 : el >= s1 ? 2 : 1;
        for (let idx = a.escalation_step_index + 1; idx <= target; idx++) {
          this.advanceEscalation(a, idx, nowMs);
          if (idx >= 4) out.exhausted += 1; else out.escalated += 1;
        }
      }
      // ESCALATION_EXHAUSTED: nhắc lặp mỗi 60 giây, không tự đóng
      if (a.state === 'ESCALATION_EXHAUSTED') {
        const last = this.lastExhaustedRepeatMs.get(a.id) ?? 0;
        if (nowMs - last >= pol.repeat_exhausted_sec * 1000) {
          this.recordNotification(a, 'LOCAL_SIREN', 'Phòng trực / Phòng bảo vệ', 'Nhắc lặp ESCALATION_EXHAUSTED (mỗi 60 giây)');
          this.lastExhaustedRepeatMs.set(a.id, nowMs);
          out.reminders += 1;
        }
      }
      // Mức 1: đã tiếp nhận nhưng chưa xác minh sau 120 giây → nhắc và báo người dự phòng
      if (a.level === 1 && a.state === 'ACKNOWLEDGED' && !a.unverified_reminded && a.acknowledged_at &&
          new Date(a.acknowledged_at).getTime() + pol.unverified_reminder_sec * 1000 <= nowMs) {
        a.unverified_reminded = true; a.updated_at = nowIso; a.version += 1;
        this.recordNotification(a, 'WEB_PUSH', `${a.assigned_to} và ${this.nameOf('R5', true)}`, 'Nhắc: đã tiếp nhận nhưng chưa bắt đầu xác minh (Mức 1)');
        a.actions.push({ id: crypto.randomUUID(), action: 'UNVERIFIED_REMINDER', actor_id: 'scheduler', actor_name: 'Bộ định thời', note: 'Mức 1 đã tiếp nhận nhưng chưa xác minh sau 120 giây: đã nhắc và báo người dự phòng', created_at: nowIso });
        out.reminders += 1;
      }
      // Mức 3: nhắc nếu chưa xem sau 15 phút
      if (a.level === 3 && a.state === 'NOTIFIED' && !a.actions.some((x) => x.action === 'REMINDER_L3') &&
          new Date(a.created_at).getTime() + pol.level3_remind_sec * 1000 <= nowMs) {
        this.recordNotification(a, 'WEB_PUSH', a.assigned_to || 'Người trực ca hiện tại', 'Nhắc Mức 3: chưa xem sau 15 phút');
        a.actions.push({ id: crypto.randomUUID(), action: 'REMINDER_L3', actor_id: 'scheduler', actor_name: 'Bộ định thời', note: 'Nhắc cảnh báo Mức 3 chưa xem sau 15 phút', created_at: nowIso });
        out.reminders += 1;
      }
    }
    // Bảo trì camera có thời hạn tự hết hạn (CAM-09): sau bảo trì trạng thái là UNKNOWN cho tới khi Ingest xác nhận lại
    for (const cam of this.cameras) {
      if (cam.state === 'MAINTENANCE' && cam.maintenance_until && new Date(cam.maintenance_until).getTime() <= nowMs) {
        this.setCameraState(cam, 'UNKNOWN', 'Hết hạn bảo trì: chờ Ingest xác nhận lại kết nối'); cam.maintenance_until = null; cam.version += 1;
        this.appendAudit('scheduler', 'R1', 'CAMERA_MAINTENANCE_ENDED', cam.id);
        this.broadcastSse('status.camera', { camera_id: cam.id, state: cam.state });
        out.maintenance_ended += 1;
      }
    }
    if (this.inProcessHeartbeats) {
      for (const id of ['c09', 'c12', 'c19']) this.registerHeartbeat(id, 'MONITORED');
    }
    this.runWatchdog(nowMs);
    // Xóa theo chính sách lưu mỗi 24 giờ (STORE-04)
    if (nowMs - this.lastCleanupMs >= DAY_MS) {
      const r = this.runStorageCleanup({ id: 'scheduler', role: 'R2' } as UserAccount, nowMs);
      out.cleaned = r.deleted_count;
    }
    return out;
  }

  // ───────────────────────── Vòng đời bằng chứng theo kết quả xác minh / vụ việc ─────────────────────────
  public applyEvidenceRetentionForVerification(eventId: string, result: string, nowMs = Date.now()): void {
    const rp = this.retentionPolicy;
    if (result === 'FALSE_POSITIVE' || result === 'DUPLICATE') this.setEvidenceExpiry(eventId, nowMs + rp.false_positive_days * DAY_MS);
    else if (result === 'CONFIRMED') this.setEvidenceExpiry(eventId, nowMs + rp.confirmed_after_close_months * 30 * DAY_MS);
  }

  public onCaseClosed(c: CaseRecord, nowMs = Date.now()): void {
    const nowIso = formatVnIso(new Date(nowMs));
    for (const eid of c.linked_event_ids) {
      this.setEvidenceExpiry(eid, nowMs + this.retentionPolicy.confirmed_after_close_months * 30 * DAY_MS);
    }
    for (const a of this.alerts) {
      if (a.case_id === c.id && a.state === 'CASE_LINKED') {
        a.state = 'CLOSED'; a.updated_at = nowIso; a.version += 1;
        a.actions.push({ id: crypto.randomUUID(), action: 'CLOSED_WITH_CASE', actor_id: 'case-service', actor_name: 'Dịch vụ vụ việc', note: `Vụ việc ${c.id} đã đóng`, created_at: nowIso });
        this.broadcastSse('alert.updated', { alert: a });
      }
    }
  }

  // ───────────────────────── Replay: chạy lại Risk Engine trên sự kiện đã lưu (LBL-08) ─────────────────────────
  public replayEvents(ruleId?: string): {
    events_tested: number; matches: number; changed: Array<{ event_id: string; old_level: number; new_level: number; old_rule: string; new_rule: string }>; deterministic: boolean;
  } {
    const run = () => {
      const changed: Array<{ event_id: string; old_level: number; new_level: number; old_rule: string; new_rule: string }> = [];
      let tested = 0; let matches = 0;
      const allLive = Object.fromEntries(ALL_SIGNAL_TYPES.map((t) => [t, 'ALERT_FULL'])) as Record<SignalType, SignalMode>;
      for (const e of this.events) {
        if (e.is_drill || !e.signals_detail?.length) continue;
        const baseRule = e.rule_id.split('+')[0];
        if (ruleId && baseRule !== ruleId) continue;
        tested += 1;
        const res = evaluateRisk({
          camera_id: e.camera_id, zone_id: e.zone_id,
          signals: e.signals_detail.map((d) => ({ type: d.type, confidence: d.confidence, duration_sec: d.duration_sec, self_recovered: d.self_recovered, repeat_count: d.repeat_count, high_speed: d.high_speed, timestamp: d.timestamp })),
          low_image_quality: e.low_quality_flagged, school_hours_active: true, signal_modes: allLive,
          existing_recent_alert: null, params: this.riskParams, now_ms: 0, model_version: e.model_version, rule_version: e.rule_version,
        });
        if (res.level === e.level && res.rule_id.split('+')[0] === baseRule) matches += 1;
        else changed.push({ event_id: e.id, old_level: e.level, new_level: res.level, old_rule: baseRule, new_rule: res.rule_id });
      }
      return { events_tested: tested, matches, changed };
    };
    const first = run();
    const second = run();
    return { ...first, deterministic: JSON.stringify(first) === JSON.stringify(second) };
  }

  /** Ghi lại mọi thay đổi trạng thái camera (CAM-07) — không bịa lịch sử */
  public setCameraState(cam: CameraRecord, state: CameraRecord['state'], note: string): void {
    if (cam.state === state && this.cameraHistory[cam.id]?.length) return;
    cam.state = state;
    cam.updated_at = formatVnIso();
    (this.cameraHistory[cam.id] ||= []).push({ timestamp: formatVnIso(), state, note });
    this.recomputeZoneStates();
  }

  /** Trạng thái khu vực tổng hợp từ camera, chất lượng và AI (Đặc tả 4.3) */
  public recomputeZoneStates(): void {
    const ai = this.components.find((c) => c.id === 'c06');
    for (const z of this.zones) {
      const cams = this.cameras.filter((c) => c.zone_id === z.id);
      let st: ZoneRecord['state'];
      if (cams.length === 0) st = 'UNKNOWN';
      else if (cams.every((c) => c.state === 'MAINTENANCE')) st = 'MAINTENANCE';
      else if (cams.every((c) => c.state === 'UNKNOWN')) st = 'UNKNOWN';
      else if (cams.every((c) => c.state === 'OFFLINE' || c.state === 'UNKNOWN' || c.state === 'MAINTENANCE')) st = 'NOT_MONITORED';
      else if (cams.some((c) => c.state === 'DEGRADED' || c.state === 'OFFLINE' || c.state === 'RECONNECTING')) st = 'DEGRADED';
      else if (ai && ai.status !== 'MONITORED') st = 'DEGRADED';
      else if (this.zoneAudioMissing.has(z.id)) st = 'PARTIAL'; // chỉ video, không có audio
      else st = 'MONITORED';
      z.state = st;
    }
  }

  public releaseLiveLease(cameraId: string, userId: string): void {
    this.liveLeases.delete(`${cameraId}|${userId}`);
    const cam = this.cameras.find((c) => c.id === cameraId);
    if (cam) cam.active_connections = [...this.liveLeases.keys()].filter((k) => k.startsWith(`${cameraId}|`)).length;
  }

  public renewLiveLease(cameraId: string, userId: string, nowMs = Date.now(), ttlMs = 30_000): void {
    if (this.liveLeases.has(`${cameraId}|${userId}`)) this.liveLeases.set(`${cameraId}|${userId}`, nowMs + ttlMs);
  }

  /** Nhịp tim thành phần (Đặc tả 3.4 bước 7). Thành phần có nhịp tim được Watchdog theo dõi. */
  public registerHeartbeat(
    id: string,
    status: SystemComponentStatus['status'] = 'MONITORED',
    metrics: { cpu_pct?: number; memory_mb?: number; tier1_fps?: number | null; tier2_fps?: number | null } = {}
  ): void {
    const c = this.components.find((x) => x.id === id);
    if (!c) return;
    this.heartbeatTracked.add(id);
    c.last_heartbeat = formatVnIso();
    const changed = c.status !== status;
    c.status = status;
    if (metrics.cpu_pct !== undefined) c.cpu_pct = metrics.cpu_pct;
    if (metrics.memory_mb !== undefined) c.memory_mb = metrics.memory_mb;
    if (metrics.tier1_fps !== undefined) c.tier1_fps = metrics.tier1_fps;
    if (metrics.tier2_fps !== undefined) c.tier2_fps = metrics.tier2_fps;
    if (changed) this.recomputeZoneStates();
    if (status === 'MONITORED') {
      for (const a of this.alerts) {
        if (a.kind === 'TECHNICAL' && a.rule_id === `WATCHDOG-${id}` && a.state !== 'CLOSED') { a.state = 'CLOSED'; a.updated_at = formatVnIso(); }
      }
      for (const inc of this.incidents) {
        if (inc.component_id === id && inc.status === 'OPEN' && inc.title.startsWith('Watchdog:')) { inc.status = 'RESOLVED'; inc.resolved_at = formatVnIso(); }
      }
    }
  }

  /** Watchdog: thành phần mất nhịp quá 60 giây (Đặc tả 7.9) → NOT_MONITORED + cảnh báo kỹ thuật */
  public runWatchdog(nowMs = Date.now()): void {
    for (const id of this.heartbeatTracked) {
      const c = this.components.find((x) => x.id === id);
      if (!c || c.status === 'NOT_MONITORED') continue;
      if (nowMs - new Date(c.last_heartbeat).getTime() <= 60_000) continue;
      c.status = 'NOT_MONITORED';
      this.incidents.unshift({
        id: `inc-${crypto.randomUUID().slice(0, 6)}`, component_id: id, title: `Watchdog: ${c.name} mất nhịp tim quá 60 giây`,
        severity: 'HIGH', status: 'OPEN', detected_at: formatVnIso(new Date(nowMs)), resolved_at: null,
      });
      const cam = this.cameras[0];
      this.createTechnicalAlert({
        camera_id: cam?.id || 'system', zone_id: cam?.zone_id || 'system', rule_id: `WATCHDOG-${id}`,
        explanation_vi: `${c.name} ngừng báo nhịp tim quá 60 giây: giám sát suy giảm.`, actor_id: 'watchdog-c19', actor_name: 'Watchdog (C19)',
      });
      this.recomputeZoneStates();
      this.broadcastSse('status.system', { component: c });
    }
  }

  /** CAM-08: tối đa max_connections người xem đồng thời; mỗi người một suất, tự hết hạn sau 30 giây nếu không làm mới */
  public acquireLiveLease(cam: CameraRecord, userId: string, nowMs = Date.now(), ttlMs = 30_000): boolean {
    const prefix = `${cam.id}|`;
    let others = 0;
    for (const [k, exp] of this.liveLeases) {
      if (!k.startsWith(prefix)) continue;
      if (exp <= nowMs) { this.liveLeases.delete(k); continue; }
      if (k !== `${prefix}${userId}`) others += 1;
    }
    if (others >= cam.max_connections) {
      cam.active_connections = others;
      return false;
    }
    this.liveLeases.set(`${prefix}${userId}`, nowMs + ttlMs);
    cam.active_connections = others + 1;
    return true;
  }
}
