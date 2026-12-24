import type { LabelingItem, LabelRecord, LabelValue } from './types.ts';

/** Khoảng tin cậy Wilson 95% cho tỷ lệ (Hồ sơ 03: báo cáo kèm số mẫu và khoảng tin cậy) */
export function wilsonInterval(successes: number, n: number, z = 1.96): { low: number; high: number } | null {
  if (n <= 0) return null;
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
}

/** Hệ số đồng thuận Cohen kappa trên các cặp nhãn (LBL-04) */
export function cohenKappa(pairs: Array<[LabelValue, LabelValue]>): number | null {
  const n = pairs.length;
  if (n === 0) return null;
  const cats: LabelValue[] = ['CORRECT', 'INCORRECT', 'UNSURE'];
  let agree = 0;
  const ca: Record<string, number> = {};
  const cb: Record<string, number> = {};
  for (const [a, b] of pairs) {
    if (a === b) agree += 1;
    ca[a] = (ca[a] || 0) + 1;
    cb[b] = (cb[b] || 0) + 1;
  }
  const po = agree / n;
  const pe = cats.reduce((acc, c) => acc + ((ca[c] || 0) / n) * ((cb[c] || 0) / n), 0);
  if (pe === 1) return po === 1 ? 1 : null;
  return (po - pe) / (1 - pe);
}

/** Chuẩn hóa nhãn cũ {is_incident} sang nhãn mới nếu còn dữ liệu cũ */
export function normalizeLabel(l: (LabelRecord & { is_incident?: boolean }) | null): LabelValue | null {
  if (!l) return null;
  if (l.label) return l.label;
  if (typeof l.is_incident === 'boolean') return l.is_incident ? 'CORRECT' : 'INCORRECT';
  return null;
}

export interface QualityIndicator {
  code: string;
  name: string;
  target: string;
  value: number | null;
  passed: boolean | null;
  status: 'PASSED' | 'FAILED' | 'INSUFFICIENT_DATA';
  note: string;
}

export interface QualityReport {
  data_source: string;
  generated_at_note: string;
  sample_size: number;
  single_labeled: number;
  dual_labeled: number;
  disputed: number;
  unsure: number;
  precision: { value: number | null; ci_low: number | null; ci_high: number | null; n: number };
  cohen_kappa: number | null;
  kappa_pairs: number;
  camera_hours: number | null;
  p95_latency_sec: number | null;
  false_alarm_level1_per_cam_hr: number | null;
  false_alarm_level2_per_cam_hr: number | null;
  gonogo_13_indicators: QualityIndicator[];
  g0_decision: 'INSUFFICIENT_DATA' | 'GO' | 'GO_CONDITIONAL' | 'NO_GO';
  limitations: string[];
}

const INDICATORS: Array<[string, string, string]> = [
  ['1', 'Ổn định luồng 72 giờ', '≥ 98%, tự nối lại ≤ 30 giây (P95)'],
  ['2', 'Âm thanh khả dụng', '≥ 98% thời gian có audio hợp lệ'],
  ['3', 'Độ trễ phát hiện', '≤ 10 giây (P95)'],
  ['4', 'Độ trễ thông báo thử', '≤ 5 giây (P95)'],
  ['5', 'Recall đánh nhau', '≥ 80%, cận dưới khoảng tin cậy ≥ 70%'],
  ['6', 'Recall ngã, ngã quỵ, nằm bất động', '≥ 85%'],
  ['7', 'Recall xô đẩy, va chạm mạnh', '≥ 70%'],
  ['8', 'Recall hét, kêu cứu, va đập', '≥ 85%'],
  ['9', 'Báo nhầm Mức 1', '≤ 0,01 sự kiện/camera-giờ (≥ 300 camera-giờ)'],
  ['10', 'Báo nhầm Mức 2 trở lên', '≤ 0,1 sự kiện/camera-giờ'],
  ['11', 'Tải hệ thống 72 giờ', 'CPU/GPU ≤ 70%, không sập'],
  ['12', 'Quyền riêng tư kỹ thuật', '100%'],
  ['13', 'Từ khóa bạo lực (thử nghiệm)', 'Recall ≥ 70%, báo nhầm ≤ 1/camera-giờ'],
];

/**
 * Tính chỉ số từ dữ liệu gán nhãn thực tế. KHÔNG bao giờ bịa số liệu:
 * chỉ tiêu nào chưa có dữ liệu đo thì trả INSUFFICIENT_DATA; quyết định G0 chỉ là GO khi mọi chỉ tiêu bắt buộc đạt.
 * Các chỉ tiêu cần dữ liệu ngoài hệ thống gán nhãn (luồng 72 giờ, tải, camera-giờ, kịch bản diễn tập) phải được
 * nạp từ công cụ đo Go/No-Go (WP-DEV-15) — hiện chưa có nên chưa thể kết luận.
 */
export function computeQualityReport(queue: LabelingItem[], missedReports = 0): QualityReport {
  let single = 0, dual = 0, disputed = 0, unsure = 0;
  let correct = 0, incorrect = 0;
  const pairs: Array<[LabelValue, LabelValue]> = [];
  for (const it of queue) {
    const a = normalizeLabel(it.label_a as never);
    const b = normalizeLabel(it.label_b as never);
    if (!a && !b) continue;
    if (a && b) {
      dual += 1;
      pairs.push([a, b]);
      if (a !== b) { disputed += 1; continue; }
    } else {
      single += 1;
    }
    const consensus = (a || b) as LabelValue;
    if (consensus === 'UNSURE') { unsure += 1; continue; }
    if (consensus === 'CORRECT') correct += 1; else incorrect += 1;
  }
  const n = correct + incorrect;
  const ci = wilsonInterval(correct, n);
  const kappa = cohenKappa(pairs);
  const indicators: QualityIndicator[] = INDICATORS.map(([code, name, target]) => ({
    code, name, target, value: null, passed: null, status: 'INSUFFICIENT_DATA',
    note: 'Chưa có dữ liệu đo (cần kịch bản diễn tập, tối thiểu 300 camera-giờ nền thật và công cụ đo Go/No-Go).',
  }));
  return {
    data_source: 'Tính từ nhãn thật trong hàng đợi gán nhãn (không dùng số liệu mẫu)',
    generated_at_note: 'Tái lập được từ dữ liệu nguồn: precision = nhãn Đúng / (Đúng + Sai) trên sự kiện SHADOW đã có đồng thuận.',
    sample_size: n,
    single_labeled: single,
    dual_labeled: dual,
    disputed,
    unsure,
    precision: { value: n > 0 ? correct / n : null, ci_low: ci ? ci.low : null, ci_high: ci ? ci.high : null, n },
    cohen_kappa: kappa,
    kappa_pairs: pairs.length,
    camera_hours: null,
    p95_latency_sec: null,
    false_alarm_level1_per_cam_hr: null,
    false_alarm_level2_per_cam_hr: null,
    gonogo_13_indicators: indicators,
    g0_decision: 'INSUFFICIENT_DATA',
    limitations: [
      'Recall chỉ đo được trên tập kịch bản diễn tập có chủ đích và báo AI bỏ sót; chưa có dữ liệu như vậy.',
      `Số báo AI bỏ sót đã ghi nhận: ${missedReports}.`,
      'Sự kiện thật hiếm: với ít hơn 300 camera-giờ chỉ được báo cáo cận trên khoảng tin cậy, không khẳng định đạt.',
    ],
  };
}
