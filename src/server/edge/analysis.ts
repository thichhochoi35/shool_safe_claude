/**
 * Phân tích khung hình tại Ingest (Đặc tả 3.3 C05, C06): chất lượng hình, theo dõi người, đặc trưng hành vi.
 * Các hàm ở đây là thuần túy (không I/O) để kiểm thử độc lập.
 *
 * LƯU Ý TRUNG THỰC: chưa có mô hình nhận dạng hành động (tầng 2). Các tín hiệu VID-02/03/05/06/07/08 dưới đây
 * là SUY LUẬN HÌNH HỌC từ hộp bao người (tỷ lệ khung, giao nhau, chuyển động), mức tin cậy được giới hạn thấp
 * và mặc định chỉ chạy SHADOW. VID-04 (đấm, đá) KHÔNG được phát vì cần mô hình hành động thật.
 */
export const FRAME_W = 416;
export const FRAME_H = 416;
export const FRAME_BYTES = FRAME_W * FRAME_H * 3;
export const PAD_VALUE = 114;

export interface Box { x1: number; y1: number; x2: number; y2: number; score: number }
export interface Signal {
  type: 'VID-02' | 'VID-03' | 'VID-04' | 'VID-05' | 'VID-06' | 'VID-07' | 'VID-08' | 'AUD-01' | 'AUD-02' | 'AUD-06' | 'AUD-07' | 'AUD-03' | 'AUD-04' | 'AUD-05';
  confidence: number;
  duration_sec?: number;
  self_recovered?: boolean;
  high_speed?: boolean;
}

const bw = (b: Box) => b.x2 - b.x1;
const bh = (b: Box) => b.y2 - b.y1;
export function iou(a: Box, b: Box): number {
  const x1 = Math.max(a.x1, b.x1), y1 = Math.max(a.y1, b.y1), x2 = Math.min(a.x2, b.x2), y2 = Math.min(a.y2, b.y2);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const uni = bw(a) * bh(a) + bw(b) * bh(b) - inter;
  return uni <= 0 ? 0 : inter / uni;
}
/** Khoảng cách giữa hai hộp (0 nếu giao nhau) */
export function boxGap(a: Box, b: Box): number {
  const dx = Math.max(0, Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2));
  const dy = Math.max(0, Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2));
  return Math.hypot(dx, dy);
}

// ───────────────────────── Chất lượng hình (QLT-01..04) ─────────────────────────
export interface QualityMetrics {
  brightness: number; // 0–100
  sharpness: number; // 0–100
  dark: boolean;
  blurry: boolean;
  frozen: boolean;
  occluded: boolean;
}

/** Lấy mẫu xám (bước 4) vùng nội dung của khung BGR 416x416 */
export function grayDownsample(bgr: Uint8Array, contentH: number, step = 4): { w: number; h: number; data: Uint8Array } {
  const w = Math.floor(FRAME_W / step);
  const h = Math.max(1, Math.floor(contentH / step));
  const data = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = ((y * step) * FRAME_W + x * step) * 3;
      data[y * w + x] = (bgr[i] * 29 + bgr[i + 1] * 150 + bgr[i + 2] * 77) >> 8; // B,G,R → Y
    }
  }
  return { w, h, data };
}

export class QualityMonitor {
  private prev: Uint8Array | null = null;
  private frozenSince: number | null = null;
  private occludedSince: number | null = null;
  constructor(private frozenSec = 5, private occludedSec = 3) {}

  update(bgr: Uint8Array, contentH: number, nowMs: number): QualityMetrics {
    const g = grayDownsample(bgr, contentH);
    const n = g.data.length;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += g.data[i];
    const mean = sum / n;
    let varSum = 0;
    for (let i = 0; i < n; i++) varSum += (g.data[i] - mean) ** 2;
    const std = Math.sqrt(varSum / n);
    // Laplacian (4 láng giềng) → phương sai
    let lSum = 0, lSq = 0, lN = 0;
    for (let y = 1; y < g.h - 1; y++) {
      for (let x = 1; x < g.w - 1; x++) {
        const c = g.data[y * g.w + x];
        const l = 4 * c - g.data[y * g.w + x - 1] - g.data[y * g.w + x + 1] - g.data[(y - 1) * g.w + x] - g.data[(y + 1) * g.w + x];
        lSum += l; lSq += l * l; lN += 1;
      }
    }
    const lMean = lN ? lSum / lN : 0;
    const lVar = lN ? lSq / lN - lMean * lMean : 0;
    const sharpness = Math.max(0, Math.min(100, Math.round((100 * Math.log10(1 + Math.max(0, lVar))) / 3)));
    const brightness = Math.round((mean / 255) * 100);

    // Đứng hình: khung hình gần như không đổi
    let diff = 0;
    if (this.prev && this.prev.length === n) {
      for (let i = 0; i < n; i++) diff += Math.abs(g.data[i] - this.prev[i]);
      diff /= n;
    } else diff = 99;
    this.prev = g.data;
    if (diff < 0.35) { if (this.frozenSince === null) this.frozenSince = nowMs; } else this.frozenSince = null;
    const frozen = this.frozenSince !== null && nowMs - this.frozenSince >= this.frozenSec * 1000;

    // Bị che: ảnh gần như đồng nhất
    if (std < 6) { if (this.occludedSince === null) this.occludedSince = nowMs; } else this.occludedSince = null;
    const occluded = this.occludedSince !== null && nowMs - this.occludedSince >= this.occludedSec * 1000;

    return { brightness, sharpness, dark: mean < 35, blurry: sharpness < 18 && !occluded, frozen, occluded };
  }
}

/** Năng lượng chuyển động trong một hộp giữa hai khung xám đã lấy mẫu (0–255) */
export function motionEnergy(prev: Uint8Array | null, cur: { w: number; h: number; data: Uint8Array }, box: Box, step = 4): number {
  if (!prev || prev.length !== cur.data.length) return 0;
  const x1 = Math.max(0, Math.floor(box.x1 / step)), x2 = Math.min(cur.w, Math.ceil(box.x2 / step));
  const y1 = Math.max(0, Math.floor(box.y1 / step)), y2 = Math.min(cur.h, Math.ceil(box.y2 / step));
  let s = 0, c = 0;
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) { s += Math.abs(cur.data[y * cur.w + x] - prev[y * cur.w + x]); c += 1; }
  return c ? s / c : 0;
}

// ───────────────────────── Theo dõi người ─────────────────────────
export interface Track {
  id: number;
  box: Box;
  firstSeen: number;
  lastSeen: number;
  hist: Array<{ t: number; cx: number; cy: number; w: number; h: number }>;
}

export class Tracker {
  private nextId = 1;
  tracks: Track[] = [];
  constructor(private maxAgeMs = 1500) {}
  update(dets: Box[], nowMs: number): Track[] {
    const used = new Set<number>();
    for (const t of this.tracks) {
      let best = -1, bestScore = 0.15;
      dets.forEach((d, i) => {
        if (used.has(i)) return;
        const dist = Math.hypot((d.x1 + d.x2) / 2 - (t.box.x1 + t.box.x2) / 2, (d.y1 + d.y2) / 2 - (t.box.y1 + t.box.y2) / 2);
        const near = 1 - Math.min(1, dist / Math.max(bh(t.box), 1));
        const score = Math.max(iou(d, t.box), near * 0.5);
        if (score > bestScore) { bestScore = score; best = i; }
      });
      if (best >= 0) {
        used.add(best);
        t.box = dets[best];
        t.lastSeen = nowMs;
        t.hist.push({ t: nowMs, cx: (t.box.x1 + t.box.x2) / 2, cy: (t.box.y1 + t.box.y2) / 2, w: bw(t.box), h: bh(t.box) });
        while (t.hist.length && nowMs - t.hist[0].t > 8000) t.hist.shift();
      }
    }
    dets.forEach((d, i) => {
      if (used.has(i)) return;
      this.tracks.push({ id: this.nextId++, box: d, firstSeen: nowMs, lastSeen: nowMs, hist: [{ t: nowMs, cx: (d.x1 + d.x2) / 2, cy: (d.y1 + d.y2) / 2, w: bw(d), h: bh(d) }] });
    });
    this.tracks = this.tracks.filter((t) => nowMs - t.lastSeen <= this.maxAgeMs);
    return this.tracks.filter((t) => t.lastSeen === nowMs);
  }
}

// ───────────────────────── Đặc trưng hành vi (suy luận hình học) ─────────────────────────
export interface BehaviorParams {
  standing_aspect: number; // w/h dưới ngưỡng này = đứng
  lying_aspect: number; // w/h trên ngưỡng này = nằm
  fall_window_sec: number; // chuyển từ đứng sang nằm trong thời gian này = ngã đột ngột
  collapse_window_sec: number; // chuyển chậm hơn nhưng trong thời gian này = ngã quỵ
  fall_confirm_sec: number; // chờ để biết có tự đứng dậy không (R-10)
  motionless_sec: number; // nằm bất động tối thiểu cho VID-07
  contact_gap_ratio: number; // khoảng cách / chiều cao trung bình coi là tiếp xúc
  contact_min_sec: number; // VID-02
  shove_min_sec: number; // VID-03
  shove_motion_thr: number; // năng lượng chuyển động tối thiểu cho VID-03
  crowd_min_people: number; // VID-08: số người xung quanh
  crowd_radius_ratio: number;
  max_confidence: number; // trần tin cậy của suy luận hình học
}
export const DEFAULT_BEHAVIOR_PARAMS: BehaviorParams = {
  standing_aspect: 0.9, lying_aspect: 1.15, fall_window_sec: 1.0, collapse_window_sec: 3.0, fall_confirm_sec: 5,
  motionless_sec: 20, contact_gap_ratio: 0.12, contact_min_sec: 1, shove_min_sec: 2, shove_motion_thr: 14,
  crowd_min_people: 3, crowd_radius_ratio: 1.6, max_confidence: 0.7,
};

interface FallState { startedAt: number; kind: 'VID-05' | 'VID-06'; confirmed: boolean; sentMotionless: number; lyingSince: number; baseH: number }
interface PairState { since: number; lastSeen: number; motionSum: number; motionN: number; sentVid02: number; sentVid03: number; sentVid08: number; crowdSince: number | null }

export class BehaviorAnalyzer {
  private falls = new Map<number, FallState>();
  private pairs = new Map<string, PairState>();
  private standingH = new Map<number, number>();
  constructor(private p: BehaviorParams = DEFAULT_BEHAVIOR_PARAMS) {}

  /**
   * @param tracks các track nhìn thấy ở khung hiện tại
   * @param nowMs thời điểm (ms)
   * @param motion hàm năng lượng chuyển động trong một hộp
   */
  update(tracks: Track[], nowMs: number, motion: (b: Box) => number): Signal[] {
    const out: Signal[] = [];
    const conf = (scores: number[], factor: number) => Math.min(this.p.max_confidence, Math.max(0.3, (scores.reduce((a, b) => a + b, 0) / scores.length) * factor));

    // ── Ngã / ngã quỵ / nằm bất động ──
    const seenIds = new Set(tracks.map((t) => t.id));
    for (const t of tracks) {
      const w = bw(t.box), h = bh(t.box);
      const aspect = w / Math.max(h, 1);
      if (aspect < this.p.standing_aspect) {
        const prevH = this.standingH.get(t.id) ?? h;
        this.standingH.set(t.id, Math.max(h, prevH * 0.98)); // chiều cao đứng ước lượng (giảm dần chậm)
      }
      const fs = this.falls.get(t.id);
      const lying = aspect > this.p.lying_aspect;
      const standH = this.standingH.get(t.id);
      if (!fs && lying && standH) {
        // tìm thời điểm gần nhất còn đứng trong lịch sử
        const lastStanding = [...t.hist].reverse().find((s) => s.w / Math.max(s.h, 1) < this.p.standing_aspect);
        if (lastStanding && h < standH * 0.75) {
          const dt = (nowMs - lastStanding.t) / 1000;
          if (dt <= this.p.collapse_window_sec) {
            this.falls.set(t.id, { startedAt: lastStanding.t, kind: dt <= this.p.fall_window_sec ? 'VID-05' : 'VID-06', confirmed: false, sentMotionless: -Infinity, lyingSince: nowMs, baseH: standH });
          }
        }
      } else if (fs) {
        const lyingFor = (nowMs - fs.lyingSince) / 1000;
        if (!lying && aspect < this.p.standing_aspect) {
          // đã tự đứng dậy
          if (!fs.confirmed) out.push({ type: fs.kind, confidence: conf([t.box.score], 0.8), duration_sec: Math.max(0.1, (nowMs - fs.startedAt) / 1000), self_recovered: true });
          this.falls.delete(t.id);
          continue;
        }
        if (!fs.confirmed && (nowMs - fs.startedAt) / 1000 >= this.p.fall_confirm_sec) {
          fs.confirmed = true;
          out.push({ type: fs.kind, confidence: conf([t.box.score], 0.8), duration_sec: this.p.fall_confirm_sec, self_recovered: false });
        }
        if (fs.confirmed && lyingFor >= this.p.motionless_sec && motion(t.box) < 6 && nowMs - fs.sentMotionless >= 10_000) {
          fs.sentMotionless = nowMs;
          out.push({ type: 'VID-07', confidence: conf([t.box.score], 0.8), duration_sec: lyingFor });
        }
      }
    }
    // Giữ trạng thái ngã khi mất dấu ngắn (che khuất), bỏ sau 3 giây
    for (const [id, fs] of this.falls) {
      if (!seenIds.has(id) && nowMs - fs.startedAt > (this.p.fall_confirm_sec + 25) * 1000) this.falls.delete(id);
    }

    // ── Tiếp xúc (VID-02), xô đẩy (VID-03), vây quanh (VID-08) ──
    const livePairs = new Set<string>();
    for (let i = 0; i < tracks.length; i++) {
      for (let j = i + 1; j < tracks.length; j++) {
        const a = tracks[i], b = tracks[j];
        const avgH = (bh(a.box) + bh(b.box)) / 2;
        const gap = boxGap(a.box, b.box);
        if (gap > avgH * this.p.contact_gap_ratio && iou(a.box, b.box) <= 0.03) continue;
        const key = `${Math.min(a.id, b.id)}-${Math.max(a.id, b.id)}`;
        livePairs.add(key);
        const union: Box = { x1: Math.min(a.box.x1, b.box.x1), y1: Math.min(a.box.y1, b.box.y1), x2: Math.max(a.box.x2, b.box.x2), y2: Math.max(a.box.y2, b.box.y2), score: 1 };
        const ps = this.pairs.get(key) ?? { since: nowMs, lastSeen: nowMs, motionSum: 0, motionN: 0, sentVid02: -Infinity, sentVid03: -Infinity, sentVid08: -Infinity, crowdSince: null };
        ps.lastSeen = nowMs; ps.motionSum += motion(union); ps.motionN += 1;
        this.pairs.set(key, ps);
        const dur = (nowMs - ps.since) / 1000;
        const scores = [a.box.score, b.box.score];
        if (dur >= this.p.contact_min_sec && nowMs - ps.sentVid02 >= 5000) {
          ps.sentVid02 = nowMs;
          out.push({ type: 'VID-02', confidence: conf(scores, 0.75), duration_sec: dur });
        }
        const meanMotion = ps.motionN ? ps.motionSum / ps.motionN : 0;
        if (dur >= this.p.shove_min_sec && meanMotion >= this.p.shove_motion_thr && nowMs - ps.sentVid03 >= 5000) {
          ps.sentVid03 = nowMs;
          out.push({ type: 'VID-03', confidence: conf(scores, 0.6), duration_sec: dur, high_speed: meanMotion >= this.p.shove_motion_thr * 2 });
        }
        // vây quanh: nhiều người khác quanh cặp tiếp xúc
        const cx = (union.x1 + union.x2) / 2, cy = (union.y1 + union.y2) / 2;
        const around = tracks.filter((t) => t !== a && t !== b && Math.hypot((t.box.x1 + t.box.x2) / 2 - cx, (t.box.y1 + t.box.y2) / 2 - cy) <= avgH * this.p.crowd_radius_ratio).length;
        if (around >= this.p.crowd_min_people) {
          ps.crowdSince = ps.crowdSince ?? nowMs;
          if ((nowMs - ps.crowdSince) / 1000 >= 2 && nowMs - ps.sentVid08 >= 5000) {
            ps.sentVid08 = nowMs;
            out.push({ type: 'VID-08', confidence: conf(scores, 0.6), duration_sec: (nowMs - ps.crowdSince) / 1000 });
          }
        } else ps.crowdSince = null;
      }
    }
    for (const [key, ps] of this.pairs) {
      if (!livePairs.has(key) && nowMs - ps.lastSeen > 3000) this.pairs.delete(key); // tách ra quá 3 giây (Đặc tả 5.2)
    }
    return out;
  }
}
