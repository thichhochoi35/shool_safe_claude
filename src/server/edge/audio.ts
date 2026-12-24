/**
 * Đặc trưng âm thanh tại Ingest (Đặc tả 3.6): chỉ dựa trên CƯỜNG ĐỘ và PHỔ, không dựa vào nội dung lời nói,
 * không lưu bản chép lời. Xử lý trong RAM. Đây là suy luận năng lượng, KHÔNG phải mô hình phân loại âm thanh:
 * chưa phân biệt được cười/reo hò/chuông trường với tiếng hét; mặc định chỉ chạy SHADOW.
 * AUD-02 (khóc/kêu cứu) và từ khóa AUD-06/07 cần mô hình riêng nên KHÔNG được phát ở đây.
 */
import type { Signal } from './analysis.ts';

export const AUDIO_RATE = 16000;

export function rmsDbfs(samples: Int16Array): number {
  if (samples.length === 0) return -120;
  let s = 0;
  for (let i = 0; i < samples.length; i++) { const v = samples[i] / 32768; s += v * v; }
  const rms = Math.sqrt(s / samples.length);
  return rms <= 1e-6 ? -120 : 20 * Math.log10(rms);
}

/** FFT cơ số 2 tại chỗ */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

/** Trọng tâm phổ (Hz) của một đoạn 1024 mẫu */
export function spectralCentroid(samples: Int16Array, rate = AUDIO_RATE): number {
  const n = 1024;
  if (samples.length < n) return 0;
  const re = new Float64Array(n), im = new Float64Array(n);
  const off = samples.length - n;
  for (let i = 0; i < n; i++) re[i] = (samples[off + i] / 32768) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)));
  fft(re, im);
  let num = 0, den = 0;
  for (let k = 1; k < n / 2; k++) { const m = Math.hypot(re[k], im[k]); num += m * ((k * rate) / n); den += m; }
  return den > 0 ? num / den : 0;
}

export interface AudioParams {
  window_ms: number;
  loud_over_baseline_db: number; // AUD-01/05
  sudden_over_baseline_db: number; // AUD-03/04
  sustained_sec: number; // AUD-05
  shout_min_sec: number; // AUD-01
  shout_centroid_hz: [number, number];
  impact_centroid_max_hz: number;
  min_abs_dbfs: number; // không phát nếu tuyệt đối còn quá nhỏ
  max_confidence: number;
}
export const DEFAULT_AUDIO_PARAMS: AudioParams = {
  window_ms: 500, loud_over_baseline_db: 14, sudden_over_baseline_db: 20, sustained_sec: 3, shout_min_sec: 0.5,
  shout_centroid_hz: [700, 3500], impact_centroid_max_hz: 600, min_abs_dbfs: -35, max_confidence: 0.65,
};

export class AudioAnalyzer {
  private buf: number[] = [];
  private baseline = -60;
  private loudSince: number | null = null;
  private lastEmit = new Map<string, number>();
  private lastDb = -120;
  constructor(private p: AudioParams = DEFAULT_AUDIO_PARAMS) {}

  get baselineDb() { return this.baseline; }

  /** @returns tín hiệu âm thanh phát hiện được trong đoạn mẫu vừa nạp */
  push(samples: Int16Array, nowMs: number): Signal[] {
    const out: Signal[] = [];
    const win = Math.floor((AUDIO_RATE * this.p.window_ms) / 1000);
    for (let i = 0; i < samples.length; i++) this.buf.push(samples[i]);
    while (this.buf.length >= win) {
      const chunk = Int16Array.from(this.buf.splice(0, win));
      const db = rmsDbfs(chunk);
      const over = db - this.baseline;
      const centroid = spectralCentroid(chunk);
      const can = (k: string, gapMs: number) => nowMs - (this.lastEmit.get(k) ?? -Infinity) >= gapMs;
      const emit = (type: Signal['type'], confidence: number, duration_sec?: number) => {
        if (db < this.p.min_abs_dbfs) return;
        if (!can(type, 5000)) return;
        this.lastEmit.set(type, nowMs);
        out.push({ type, confidence: Math.min(this.p.max_confidence, confidence), duration_sec });
      };
      const sudden = over - (this.lastDb - this.baseline) >= this.p.sudden_over_baseline_db * 0.6 && over >= this.p.sudden_over_baseline_db;
      if (over >= this.p.loud_over_baseline_db) {
        // nền thích nghi RẤT chậm (hằng số thời gian ~4 phút) để tiếng ồn đều (máy móc, quạt) không báo mãi
        this.baseline = this.baseline * 0.998 + db * 0.002;
        if (this.loudSince === null) this.loudSince = nowMs;
        const dur = (nowMs - this.loudSince) / 1000;
        if (dur >= this.p.sustained_sec) emit('AUD-05', 0.5, dur);
        else if (dur >= this.p.shout_min_sec && centroid >= this.p.shout_centroid_hz[0] && centroid <= this.p.shout_centroid_hz[1]) emit('AUD-01', 0.5, dur);
      } else {
        this.loudSince = null;
        // nền chỉ thích nghi khi yên tĩnh hơn: tránh "học" tiếng ồn lớn thành nền
        this.baseline = this.baseline * 0.98 + db * 0.02;
      }
      if (sudden) {
        if (centroid <= this.p.impact_centroid_max_hz) emit('AUD-03', 0.5);
        else emit('AUD-04', 0.5);
      }
      this.lastDb = db;
    }
    return out;
  }
}
