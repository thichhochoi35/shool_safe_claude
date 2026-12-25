import { describe, it, expect } from 'vitest';
import { SoundDetector, matchGroups, loadSoundEngine } from '../src/server/edge/sound.ts';
import { StrikeDetector } from '../src/server/edge/strike.ts';

const phrases = { A: ['cứu với'], B: ['giết mày'] };
const loud = new Int16Array(48000).fill(8000);

describe('AUD-02/06/07, VID-04', () => {
  it('nhóm từ khóa chưa bật thì không nhận dạng lời nói', () => {
    let calls = 0;
    const d = new SoundDetector({ tag: () => [{ name: 'Crying, sobbing', prob: 0.8 }], transcribe: () => { calls++; return 'CỨU VỚI'; }, phrases });
    expect(d.push(loud, new Set()).map((s) => s.type)).toEqual(['AUD-02']);
    expect(calls).toBe(0);
    expect(matchGroups('CỨU VỚI!', phrases, new Set(['A']))).toEqual(['A']);
  });
  it('VID-04 cần đủ 3 lần bùng chuyển động', () => {
    const d = new StrikeDetector(10);
    const t = (id: number, x: number) => ({ id, box: { x1: x, y1: 0, x2: x + 40, y2: 100 } }) as any;
    const out = [20, 0, 20, 0, 20].map((m, i) => d.update([t(1, 0), t(2, 30)], i * 500, () => m).length);
    expect(out).toEqual([0, 0, 0, 0, 1]);
  });
  it.skipIf(!loadSoundEngine())('mô hình thật nạp và chạy được', () => {
    const e = loadSoundEngine()!;
    expect(e.tag(new Float32Array(48000)).length).toBeGreaterThan(0);
    expect(typeof e.transcribe!(new Float32Array(48000))).toBe('string');
  });
});
