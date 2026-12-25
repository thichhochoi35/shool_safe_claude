/** VID-04 (suy luận, KHÔNG phải mô hình hành động): hai người áp sát, chuyển động phần trên cơ thể bùng lên ≥3 lần trong 10 giây. */
import type { Signal, Track } from './analysis.ts';
type Box = Track['box'];

export class StrikeDetector {
  private pairs = new Map<string, { high: boolean; hits: number[] }>();
  constructor(private threshold: number) {}

  update(tracks: Track[], now: number, motion: (b: Box) => number): Signal[] {
    const upper = (b: Box) => ({ ...b, y2: b.y1 + (b.y2 - b.y1) * 0.65 });
    let found = false;
    tracks.forEach((a, i) => tracks.slice(i + 1).forEach((b) => {
      const gap = Math.max(0, Math.max(a.box.x1, b.box.x1) - Math.min(a.box.x2, b.box.x2));
      if (gap > 0.25 * Math.min(a.box.x2 - a.box.x1, b.box.x2 - b.box.x1)) return;
      const key = `${a.id}-${b.id}`;
      const p = this.pairs.get(key) ?? { high: false, hits: [] };
      this.pairs.set(key, p);
      const m = Math.max(motion(upper(a.box)), motion(upper(b.box)));
      if (!p.high && m >= this.threshold) { p.high = true; p.hits.push(now); }
      else if (m < this.threshold * 0.7) p.high = false;
      p.hits = p.hits.filter((t) => now - t <= 10_000);
      if (p.hits.length >= 3) found = true;
    }));
    return found ? [{ type: 'VID-04', confidence: 0.4, high_speed: true }] : [];
  }
}
