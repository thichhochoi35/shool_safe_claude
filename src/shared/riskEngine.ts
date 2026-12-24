import type {
  AlertLevel,
  EscalationState,
  SignalMode,
  SignalObservation,
  SignalType,
} from './types.ts';

/**
 * Tham số Risk Engine (Đặc tả 5.3: mọi giá trị là KĐ, phải cấu hình có phiên bản —
 * Hồ sơ 02 mục 8 cấm hard-code). Giá trị mặc định = giá trị khởi điểm trong Đặc tả.
 */
export interface RiskParams {
  /** R-04: độ tin cậy tối thiểu của S3 đứng một mình */
  s3_min_confidence: number;
  /** R-04: S3 kéo dài tối thiểu (giây) */
  s3_min_duration_sec: number;
  /** S3 theo VID-04: số lần động tác tấn công tối thiểu trong cửa sổ 10 giây */
  s3_min_repeat_count: number;
  /** S3 theo VID-03: kéo dài tối thiểu (giây) kèm tốc độ cao */
  s3_vid03_min_duration_sec: number;
  /** R-02/R-05: nằm bất động tối thiểu (giây) */
  motionless_min_sec: number;
  /** R-10: ngã ngắn tự đứng dậy trong (giây) */
  brief_fall_recover_sec: number;
  /** R-12: thời gian chống lặp (giây) */
  cooldown_sec: number;
  /** R-11: cửa sổ gộp (giây) */
  merge_window_sec: number;
}

export const DEFAULT_RISK_PARAMS: RiskParams = {
  s3_min_confidence: 0.75,
  s3_min_duration_sec: 3,
  s3_min_repeat_count: 3,
  s3_vid03_min_duration_sec: 5,
  motionless_min_sec: 20,
  brief_fall_recover_sec: 5,
  cooldown_sec: 30,
  merge_window_sec: 60,
};

export interface RiskEvaluationInput {
  camera_id: string;
  zone_id: string;
  signals: SignalObservation[];
  low_image_quality: boolean;
  school_hours_active: boolean;
  zone_threshold_override?: AlertLevel | null;
  signal_modes: Record<SignalType, SignalMode>;
  existing_recent_alert?: {
    id: string;
    level: AlertLevel;
    last_updated_ms: number;
    cooldown_sec?: number;
  } | null;
  /** Ghi đè từng tham số; không có thì dùng mặc định */
  params?: Partial<RiskParams>;
  /** @deprecated dùng params.merge_window_sec */
  merge_window_sec?: number;
  now_ms: number;
  model_version: string;
  rule_version: string;
}

export interface RiskEvaluationOutput {
  /** false khi không có quy tắc nào khớp (R-00) hoặc bị chống lặp (R-12) */
  should_emit: boolean;
  /** true khi không quy tắc nào khớp: không tạo Event */
  no_rule_matched: boolean;
  deduplicated_action: 'CREATE' | 'UPGRADE' | 'COOLDOWN_SKIP';
  level: AlertLevel;
  escalation_stage: EscalationState;
  rule_id: string;
  explanation_vi: string;
  effective_mode: SignalMode;
  low_quality_flagged: boolean;
  rule_version: string;
  model_version: string;
  /** Tín hiệu SHADOW/OFF không được dùng làm căn cứ cho cảnh báo thật */
  excluded_signals: SignalType[];
}

const R01_AUDIO: SignalType[] = ['AUD-01', 'AUD-02', 'AUD-03', 'AUD-06'];
const R03_AUDIO: SignalType[] = ['AUD-02', 'AUD-06'];
const LEVEL3_AUDIO: SignalType[] = ['AUD-01', 'AUD-02', 'AUD-05', 'AUD-06', 'AUD-07'];
const AUDIO: SignalType[] = ['AUD-01', 'AUD-02', 'AUD-03', 'AUD-04', 'AUD-05', 'AUD-06', 'AUD-07'];

const has = (types: SignalType[], ...c: SignalType[]) => c.some((x) => types.includes(x));
const rank: Record<SignalMode, number> = { OFF: 0, SHADOW: 1, ALERT_LOW: 2, ALERT_FULL: 3 };

function highestMode(modes: SignalMode[]): SignalMode {
  return modes.reduce<SignalMode>((a, b) => (rank[b] > rank[a] ? b : a), 'OFF');
}

interface StageFacts {
  s1: boolean; // VID-02 (hoặc gợi ý S1 từ Escalation Tracker)
  s2: boolean; // VID-03 liên tục từ 2 giây
  s3: boolean; // VID-04 từ 3 lần/10 giây, hoặc VID-03 từ 5 giây tốc độ cao
  consequence: boolean; // VID-05, VID-06 hoặc VID-07
}

function stageFacts(signals: SignalObservation[], p: RiskParams): StageFacts {
  let s1 = false, s2 = false, s3 = false, consequence = false;
  for (const s of signals) {
    if (s.escalation_hint === 'S1') s1 = true;
    if (s.escalation_hint === 'S2') s2 = true;
    if (s.escalation_hint === 'S3') s3 = true;
    if (s.escalation_hint === 'S4') consequence = true;
    switch (s.type) {
      case 'VID-02': s1 = true; break;
      case 'VID-03':
        if (s.duration_sec === undefined || s.duration_sec >= 2) s2 = true; else s1 = true;
        if (s.high_speed === true && (s.duration_sec ?? 0) >= p.s3_vid03_min_duration_sec) s3 = true;
        break;
      case 'VID-04':
        // Tín hiệu VID-04 đã là "động tác tấn công lặp lại"; nếu bộ đếm báo ít hơn ngưỡng thì chỉ là S2
        if (s.repeat_count === undefined || s.repeat_count >= p.s3_min_repeat_count) s3 = true; else s2 = true;
        break;
      case 'VID-05': case 'VID-06': case 'VID-07': consequence = true; break;
      default: break;
    }
  }
  return { s1, s2, s3, consequence };
}

export function deriveEscalationStage(signals: SignalObservation[], params: Partial<RiskParams> = {}): EscalationState {
  const f = stageFacts(signals, { ...DEFAULT_RISK_PARAMS, ...params });
  if (f.consequence && (f.s2 || f.s3)) return 'S4';
  if (f.s3) return 'S3';
  if (f.s2) return 'S2';
  if (f.s1) return 'S1';
  return 'S0';
}

export function evaluateRisk(input: RiskEvaluationInput): RiskEvaluationOutput {
  const p: RiskParams = {
    ...DEFAULT_RISK_PARAMS,
    ...(input.merge_window_sec ? { merge_window_sec: input.merge_window_sec } : {}),
    ...(input.params || {}),
  };
  const modeOf = (t: SignalType): SignalMode => input.signal_modes[t] ?? 'SHADOW';

  // 1. Tín hiệu OFF bị loại hẳn. Tín hiệu SHADOW chưa đủ tư cách làm căn cứ cho cảnh báo thật
  //    (Đặc tả 1.3.8, 5.5): nếu còn tín hiệu ALERT thì chỉ dùng tín hiệu ALERT để xét quy tắc.
  const active = input.signals.filter((s) => modeOf(s.type) !== 'OFF');
  const liveSignals = active.filter((s) => modeOf(s.type) === 'ALERT_LOW' || modeOf(s.type) === 'ALERT_FULL');
  const evalSignals = liveSignals.length > 0 ? liveSignals : active;
  const effective_mode: SignalMode = active.length === 0
    ? 'OFF'
    : liveSignals.length > 0 ? highestMode(liveSignals.map((s) => modeOf(s.type))) : 'SHADOW';
  const excluded_signals = input.signals
    .filter((s) => !evalSignals.includes(s))
    .map((s) => s.type);

  const stage = deriveEscalationStage(evalSignals, p);
  const base = {
    escalation_stage: stage,
    effective_mode,
    low_quality_flagged: input.low_image_quality,
    rule_version: input.rule_version,
    model_version: input.model_version,
    excluded_signals,
  };
  const none = (explanation_vi: string): RiskEvaluationOutput => ({
    ...base,
    should_emit: false,
    no_rule_matched: true,
    deduplicated_action: 'COOLDOWN_SKIP',
    level: 4,
    rule_id: 'R-00',
    explanation_vi,
  });
  if (evalSignals.length === 0) return none('Không có tín hiệu hoạt động trong vùng quan sát.');

  const types = evalSignals.map((s) => s.type);
  const f = stageFacts(evalSignals, p);
  const hasAudio = has(types, ...AUDIO);
  const hasCoreVideo = has(types, 'VID-03', 'VID-04', 'VID-05', 'VID-06', 'VID-07');

  const s3Strong = evalSignals.some(
    (s) =>
      (s.type === 'VID-04' || s.type === 'VID-03' || s.escalation_hint === 'S3') &&
      s.confidence >= p.s3_min_confidence &&
      (s.duration_sec ?? p.s3_min_duration_sec) >= p.s3_min_duration_sec
  ) && f.s3;
  // R-02: S3 rồi S4 = ngã quỵ (VID-06) hoặc nằm bất động từ 20 giây (VID-07)
  const s4ForR02 = evalSignals.some(
    (s) => s.type === 'VID-06' || (s.type === 'VID-07' && (s.duration_sec ?? p.motionless_min_sec) >= p.motionless_min_sec)
  );
  const motionlessLong = evalSignals.some(
    (s) => s.type === 'VID-07' && (s.duration_sec ?? p.motionless_min_sec) >= p.motionless_min_sec
  );
  const hasFall = has(types, 'VID-05', 'VID-06');
  const briefSelfRecover =
    types.includes('VID-05') &&
    !f.s2 && !f.s3 && !has(types, 'VID-06', 'VID-07', 'VID-08') && !hasAudio &&
    evalSignals.some(
      (s) => s.type === 'VID-05' && (s.self_recovered === true || (s.duration_sec !== undefined && s.duration_sec <= p.brief_fall_recover_sec))
    );

  let level: AlertLevel = 4;
  let rule_id = '';
  let explanation_vi = '';
  const set = (l: AlertLevel, r: string, e: string) => { level = l; rule_id = r; explanation_vi = e; };

  if (f.s3 && has(types, ...R01_AUDIO)) {
    set(1, 'R-01', 'Tín hiệu cho thấy xô sát leo thang (S3) kèm âm thanh hoặc từ khóa nghi ngờ kêu cứu tại khu vực.');
  } else if (f.s3 && s4ForR02) {
    set(1, 'R-02', 'Tín hiệu cho thấy xô sát leo thang (S3) nối tiếp trạng thái ngã quỵ hoặc nằm bất động từ 20 giây (S4).');
  } else if (hasFall && has(types, ...R03_AUDIO)) {
    set(1, 'R-03', 'Tín hiệu cho thấy ngã kèm âm thanh khóc hoặc kêu cứu.');
  } else if (s3Strong) {
    set(2, 'R-04', 'Tín hiệu cho thấy xô sát leo thang (S3) kéo dài từ 3 giây với độ tin cậy cao, cần kiểm tra trực tiếp.');
  } else if (motionlessLong) {
    set(2, 'R-05', 'Tín hiệu cho thấy trạng thái nằm hoặc bất động từ 20 giây sau khi ngã.');
  } else if ((f.s2 || f.s3) && has(types, 'VID-08')) {
    set(2, 'R-06', 'Tín hiệu cho thấy xô sát (S2) kèm dấu hiệu nhiều người tụ lại vây quanh.');
  } else if (briefSelfRecover) {
    set(4, 'R-10', 'Tín hiệu cho thấy ngã ngắn và đã tự đứng dậy trong 5 giây, chỉ ghi nhận.');
  } else if (f.s3 || f.s2) {
    // R-07: S2 một mình → Mức 3 (S3 chưa đủ điều kiện R-04 cũng rơi vào đây)
    set(3, 'R-07', 'Tín hiệu cho thấy xô sát ở mức trung bình (S2), đề nghị quan sát bổ sung.');
  } else if (hasFall) {
    // Đặc tả chưa có quy tắc cho "ngã chưa thấy tự đứng dậy, không tín hiệu khác": giữ thận trọng Mức 3 (xem Sổ lỗi, G-01)
    set(3, 'R-07', 'Tín hiệu cho thấy có người ngã, chưa ghi nhận tự đứng dậy; đề nghị kiểm tra.');
  } else if (hasAudio && !hasCoreVideo) {
    if (has(types, ...LEVEL3_AUDIO)) {
      set(3, 'R-08', 'Tín hiệu âm thanh hoặc từ khóa đơn lẻ (trần Mức 3 theo R-13).');
    } else {
      set(4, 'R-09', 'Tín hiệu va đập hoặc tiếng động lớn đơn lẻ, chỉ ghi nhận.');
    }
  } else if (f.s1) {
    set(4, 'R-09', 'Tín hiệu tiếp xúc đơn lẻ (S1), chỉ ghi nhận (trần Mức 4 theo R-13).');
  } else {
    // VID-01 (chỉ phát hiện người), VID-08, VID-09: tín hiệu ngữ cảnh, không tự tạo Event
    return none('Chỉ có tín hiệu ngữ cảnh (người, vây quanh); chưa đủ điều kiện tạo sự kiện.');
  }

  // R-15 (P1): ngữ cảnh khu vực / giờ học — không bao giờ tự hạ Mức 1
  if (input.zone_threshold_override && level > input.zone_threshold_override) {
    level = input.zone_threshold_override;
    rule_id = 'R-15';
  }
  if (!input.school_hours_active && level > 1 && level < 4) {
    level = Math.min(4, level + 1) as AlertLevel;
    explanation_vi += ' (Ngoài giờ học, R-15).';
  }

  // R-13: trần mức — áp dụng SAU mọi điều chỉnh
  if (!hasCoreVideo && !f.s1 && !f.s2 && !f.s3 && hasAudio && level < 3) { level = 3; rule_id = 'R-13'; }
  if (types.length === 1 && types[0] === 'VID-02' && level < 4) { level = 4; rule_id = 'R-13'; }

  // R-14: chất lượng hình thấp chỉ gắn cờ, không hạ Mức 1
  if (input.low_image_quality) {
    explanation_vi += ' Lưu ý: chất lượng hình ảnh tại thời điểm phát hiện bị suy giảm (R-14).';
  }

  // R-11 (nâng mức trong cửa sổ gộp) và R-12 (chống lặp)
  let deduplicated_action: 'CREATE' | 'UPGRADE' | 'COOLDOWN_SKIP' = 'CREATE';
  let should_emit = true;
  const ex = input.existing_recent_alert;
  if (ex) {
    const elapsedSec = (input.now_ms - ex.last_updated_ms) / 1000;
    const cooldown = ex.cooldown_sec || p.cooldown_sec;
    if (level < ex.level && elapsedSec <= p.merge_window_sec) {
      deduplicated_action = 'UPGRADE';
      rule_id = `${rule_id}+R-11`;
    } else if (elapsedSec < cooldown && level >= ex.level) {
      deduplicated_action = 'COOLDOWN_SKIP';
      should_emit = false;
      level = ex.level;
    }
  }

  return {
    ...base,
    should_emit,
    no_rule_matched: false,
    deduplicated_action,
    level,
    rule_id,
    explanation_vi: explanation_vi.trim(),
  };
}
