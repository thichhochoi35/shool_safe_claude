/**
 * Phát hiện người tầng 1 bằng YOLOX-nano (Apache-2.0) chạy cục bộ bằng onnxruntime-node (Đặc tả 3.10:
 * kiểm tra giấy phép từng mô hình; tránh mô hình AGPL). Dữ liệu không rời máy trường.
 * Đầu vào: khung BGR 416x416 đã letterbox (nền 114) do ffmpeg tạo ở Ingest.
 */
import fs from 'node:fs';
import { FRAME_H, FRAME_W, type Box } from './analysis.ts';

const STRIDES = [8, 16, 32];
const NUM_CLASSES = 80;

interface OrtModule {
  InferenceSession: { create(path: string, opts?: Record<string, unknown>): Promise<OrtSession> };
  Tensor: new (type: string, data: Float32Array, dims: number[]) => unknown;
}
interface OrtSession {
  inputNames: string[];
  outputNames: string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array; dims: number[] }>>;
}

export function iouXyxy(a: Box, b: Box): number {
  const x1 = Math.max(a.x1, b.x1), y1 = Math.max(a.y1, b.y1), x2 = Math.min(a.x2, b.x2), y2 = Math.min(a.y2, b.y2);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const ua = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
  return ua <= 0 ? 0 : inter / ua;
}

export function nms(boxes: Box[], iouThr = 0.45): Box[] {
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  const keep: Box[] = [];
  for (const b of sorted) if (keep.every((k) => iouXyxy(k, b) < iouThr)) keep.push(b);
  return keep;
}

/** Giải mã đầu ra YOLOX (lưới + bước nhảy) chỉ cho lớp "person" (0). Khung đầu vào 416x416. */
export function decodePersons(output: Float32Array, scoreThr = 0.35): Box[] {
  const rows = output.length / (5 + NUM_CLASSES);
  const boxes: Box[] = [];
  let idx = 0;
  for (const stride of STRIDES) {
    const g = FRAME_W / stride;
    for (let gy = 0; gy < g; gy++) {
      for (let gx = 0; gx < g; gx++) {
        if (idx >= rows) return nms(boxes);
        const o = idx * (5 + NUM_CLASSES);
        const obj = output[o + 4];
        const score = obj * output[o + 5]; // lớp 0 = person
        if (score >= scoreThr) {
          const cx = (output[o] + gx) * stride, cy = (output[o + 1] + gy) * stride;
          const w = Math.exp(output[o + 2]) * stride, h = Math.exp(output[o + 3]) * stride;
          boxes.push({ x1: cx - w / 2, y1: cy - h / 2, x2: cx + w / 2, y2: cy + h / 2, score });
        }
        idx += 1;
      }
    }
  }
  return nms(boxes);
}

export class YoloxPersonDetector {
  private constructor(private session: OrtSession, private ort: OrtModule) {}

  static modelAvailable(modelPath: string): boolean {
    return fs.existsSync(modelPath) && fs.statSync(modelPath).size > 1_000_000;
  }

  static async load(modelPath: string, threads = 1): Promise<YoloxPersonDetector> {
    if (!YoloxPersonDetector.modelAvailable(modelPath)) throw new Error(`Chưa có mô hình tại ${modelPath} (chạy: npm run models:download)`);
    const ort = (await import('onnxruntime-node')) as unknown as OrtModule;
    const session = await ort.InferenceSession.create(modelPath, { intraOpNumThreads: threads, graphOptimizationLevel: 'all' });
    return new YoloxPersonDetector(session, ort);
  }

  /** @param bgr khung BGR 416x416 (letterbox) */
  async detect(bgr: Uint8Array, contentH: number, scoreThr = 0.35): Promise<Box[]> {
    const plane = FRAME_W * FRAME_H;
    const data = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      data[i] = bgr[i * 3]; data[plane + i] = bgr[i * 3 + 1]; data[2 * plane + i] = bgr[i * 3 + 2];
    }
    const tensor = new this.ort.Tensor('float32', data, [1, 3, FRAME_H, FRAME_W]);
    const res = await this.session.run({ [this.session.inputNames[0]]: tensor });
    const out = res[this.session.outputNames[0]].data;
    return decodePersons(out, scoreThr).filter((b) => b.y1 < contentH && (b.y2 - b.y1) > 12 && (b.x2 - b.x1) > 6).map((b) => ({ ...b, y2: Math.min(b.y2, contentH) }));
  }
}
