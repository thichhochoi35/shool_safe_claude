/**
 * AUD-02 (mô hình gắn nhãn AudioSet) và AUD-06/07 (nhận dạng tiếng Việt cục bộ).
 * Xử lý trong RAM; văn bản nhận dạng bị bỏ ngay sau khi so khớp, không lưu, không ghi log.
 * CHƯA đo độ chính xác trong trường học: chỉ dùng ở SHADOW.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Signal } from './analysis.ts';
import { rmsDbfs } from './audio.ts';

const require = createRequire(import.meta.url);
const RATE = 16000, WIN = RATE * 3, HOP = RATE * 1.5;
const CRY = /crying|sobbing|wail|screaming/i;
export type Phrases = Record<'A' | 'B', string[]>;

const norm = (s: string) => ` ${s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
export const matchGroups = (text: string, p: Phrases, on: Set<string>): Array<'A' | 'B'> =>
  (['A', 'B'] as const).filter((g) => on.has(g) && p[g].some((x) => norm(text).includes(norm(x))));

export interface SoundEngine {
  tag(x: Float32Array): Array<{ name: string; prob: number }>;
  transcribe?(x: Float32Array): string;
  phrases: Phrases;
}

export function loadSoundEngine(dir = 'models'): SoundEngine | undefined {
  const t = path.join(dir, 'audio-tagging'), a = path.join(dir, 'asr-vi');
  if (!fs.existsSync(path.join(t, 'model.int8.onnx'))) return undefined;
  try {
    const sherpa = require('sherpa-onnx-node');
    const tagger = new sherpa.AudioTagging({ model: { zipformer: { model: path.join(t, 'model.int8.onnx') }, numThreads: 1 }, labels: path.join(t, 'class_labels_indices.csv'), topK: 5 });
    const wave = (engine: any, x: Float32Array) => { const s = engine.createStream(); s.acceptWaveform({ sampleRate: RATE, samples: x }); return s; };
    const engine: SoundEngine = { tag: (x) => tagger.compute(wave(tagger, x), 5), phrases: JSON.parse(fs.readFileSync(path.join(dir, 'keywords.vi.json'), 'utf8')) };
    if (fs.existsSync(path.join(a, 'tokens.txt'))) {
      const f = (n: string) => path.join(a, n);
      const rec = new sherpa.OfflineRecognizer({
        featConfig: { sampleRate: RATE, featureDim: 80 },
        modelConfig: { transducer: { encoder: f('encoder-epoch-12-avg-8.int8.onnx'), decoder: f('decoder-epoch-12-avg-8.onnx'), joiner: f('joiner-epoch-12-avg-8.int8.onnx') }, tokens: f('tokens.txt'), numThreads: 1 },
      });
      engine.transcribe = (x) => { const s = wave(rec, x); rec.decode(s); return rec.getResult(s).text; };
    }
    return engine;
  } catch (e) {
    console.error('[sound] KHÔNG nạp được mô hình: AUD-02/06/07 không hoạt động.', (e as Error).message);
    return undefined;
  }
}

export class SoundDetector {
  private buf: number[] = [];
  constructor(private engine: SoundEngine) {}

  /** @param groups nhóm từ khóa đã được bật (AI-09); rỗng thì không chạy nhận dạng lời nói */
  push(pcm: Int16Array, groups: Set<string>): Signal[] {
    for (const v of pcm) this.buf.push(v);
    const out: Signal[] = [];
    while (this.buf.length >= WIN) {
      const chunk = Int16Array.from(this.buf.slice(0, WIN));
      this.buf.splice(0, HOP);
      if (rmsDbfs(chunk) < -45) continue; // yên lặng: không tốn CPU
      const x = Float32Array.from(chunk, (v) => v / 32768);
      const cry = Math.max(0, ...this.engine.tag(x).filter((e) => CRY.test(e.name)).map((e) => e.prob));
      if (cry >= 0.3) out.push({ type: 'AUD-02', confidence: Math.min(cry, 0.65), duration_sec: 3 });
      if (groups.size && this.engine.transcribe) {
        for (const g of matchGroups(this.engine.transcribe(x), this.engine.phrases, groups)) out.push({ type: g === 'A' ? 'AUD-06' : 'AUD-07', confidence: 0.5 });
      }
    }
    return out;
  }
}
