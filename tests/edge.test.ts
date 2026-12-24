/**
 * Kiểm thử đường ống camera (Edge): phân tích hình, hành vi hình học, âm thanh, YOLOX, Ingest + vùng che + clip.
 * Nguồn hình giả lập bằng ffmpeg (lavfi) thay cho camera IP; luồng đi qua đúng mã Ingest dùng cho RTSP.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BehaviorAnalyzer, DEFAULT_BEHAVIOR_PARAMS, FRAME_BYTES, FRAME_H, FRAME_W, QualityMonitor, Tracker, type Box,
} from '../src/server/edge/analysis.ts';
import { AudioAnalyzer, rmsDbfs, spectralCentroid } from '../src/server/edge/audio.ts';
import { CameraIngest, buildFilterGraph, sanitizeUrl } from '../src/server/edge/ingest.ts';
import { YoloxPersonDetector, decodePersons, nms } from '../src/server/edge/yolox.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const MODEL = path.resolve('models/yolox_nano.onnx');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-edge-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const bgr = (fill: (x: number, y: number) => [number, number, number], contentH = FRAME_H) => {
  const b = new Uint8Array(FRAME_BYTES);
  for (let y = 0; y < FRAME_H; y++) for (let x = 0; x < FRAME_W; x++) {
    const [B, G, R] = y < contentH ? fill(x, y) : [114, 114, 114];
    const i = (y * FRAME_W + x) * 3; b[i] = B; b[i + 1] = G; b[i + 2] = R;
  }
  return b;
};

describe('Edge: chất lượng hình (QLT-01..04)', () => {
  it('phát hiện tối, mờ, đứng hình, bị che', () => {
    const q = new QualityMonitor(2, 1);
    const sharp = bgr((x, y) => { const v = ((x >> 3) + (y >> 3)) % 2 ? 230 : 20; return [v, v, v]; });
    const m1 = q.update(sharp, 234, 0);
    expect(m1.brightness).toBeGreaterThan(30);
    expect(m1.dark).toBe(false);
    expect(m1.sharpness).toBeGreaterThan(40);
    const dark = bgr(() => [5, 5, 5]);
    expect(new QualityMonitor().update(dark, 234, 0).dark).toBe(true);
    // đứng hình: cùng một khung sau > 2 giây
    q.update(sharp, 234, 1000);
    expect(q.update(sharp, 234, 3500).frozen).toBe(true);
    // bị che: ảnh đồng nhất sau > 1 giây
    const flat = bgr(() => [128, 128, 128]);
    const qo = new QualityMonitor(99, 1);
    qo.update(flat, 234, 0);
    expect(qo.update(flat, 234, 1500).occluded).toBe(true);
    // mờ: ảnh phẳng nhẹ có độ nhiễu thấp nhưng không đồng nhất hoàn toàn
    const blur = bgr((x, y) => { const v = 120 + Math.round(Math.sin(x / 60) * 8 + Math.sin(y / 70) * 8); return [v, v, v]; });
    expect(new QualityMonitor().update(blur, 234, 0).blurry).toBe(true);
  });
});

describe('Edge: hành vi hình học (suy luận từ hộp bao người)', () => {
  const person = (cx: number, top: number, w: number, h: number, score = 0.9): Box => ({ x1: cx - w / 2, y1: top, x2: cx + w / 2, y2: top + h, score });
  const run = (frames: Array<{ t: number; boxes: Box[] }>, motion = 3) => {
    const tracker = new Tracker();
    const an = new BehaviorAnalyzer({ ...DEFAULT_BEHAVIOR_PARAMS, fall_confirm_sec: 5, motionless_sec: 20 });
    const sigs: Array<{ t: number; s: ReturnType<BehaviorAnalyzer['update']>[number] }> = [];
    for (const f of frames) {
      const tr = tracker.update(f.boxes, f.t);
      for (const s of an.update(tr, f.t, () => motion)) sigs.push({ t: f.t, s });
    }
    return sigs;
  };
  const standing = (t: number) => ({ t, boxes: [person(200, 100, 50, 130)] });
  const lying = (t: number) => ({ t, boxes: [person(200, 190, 130, 45)] });

  it('ngã rồi nằm: VID-05 xác nhận sau 5 giây, VID-07 sau 20 giây nằm bất động', () => {
    const frames = [];
    for (let t = 0; t <= 2000; t += 200) frames.push(standing(t));
    for (let t = 2200; t <= 30000; t += 200) frames.push(lying(t));
    const sigs = run(frames, 2);
    const fall = sigs.find((x) => x.s.type === 'VID-05');
    expect(fall).toBeTruthy();
    expect(fall!.s.self_recovered).toBe(false);
    expect(sigs.some((x) => x.s.type === 'VID-07' && (x.s.duration_sec ?? 0) >= 20)).toBe(true);
    expect(sigs.every((x) => x.s.confidence <= DEFAULT_BEHAVIOR_PARAMS.max_confidence)).toBe(true);
  });

  it('ngã ngắn rồi tự đứng dậy trong 5 giây: VID-05 có self_recovered=true (R-10 → Mức 4)', () => {
    const frames = [];
    for (let t = 0; t <= 2000; t += 200) frames.push(standing(t));
    for (let t = 2200; t <= 4000; t += 200) frames.push(lying(t));
    for (let t = 4200; t <= 8000; t += 200) frames.push(standing(t));
    const sigs = run(frames);
    const fall = sigs.find((x) => x.s.type === 'VID-05');
    expect(fall?.s.self_recovered).toBe(true);
    expect(sigs.some((x) => x.s.type === 'VID-07')).toBe(false);
  });

  it('người ngồi/cúi (không nằm) không bị coi là ngã', () => {
    const frames = [];
    for (let t = 0; t <= 2000; t += 200) frames.push(standing(t));
    for (let t = 2200; t <= 12000; t += 200) frames.push({ t, boxes: [person(200, 150, 60, 80)] }); // ngồi: tỷ lệ < 1.15
    expect(run(frames).filter((x) => x.s.type === 'VID-05' || x.s.type === 'VID-07')).toHaveLength(0);
  });

  it('hai người sát nhau ≥1 giây → VID-02; chuyển động mạnh ≥2 giây → VID-03; không phát VID-04', () => {
    const frames = [];
    for (let t = 0; t <= 4000; t += 200) frames.push({ t, boxes: [person(180, 100, 50, 130), person(225, 100, 50, 130)] });
    const sigs = run(frames, 30);
    expect(sigs.some((x) => x.s.type === 'VID-02')).toBe(true);
    expect(sigs.some((x) => x.s.type === 'VID-03')).toBe(true);
    expect(sigs.some((x) => (x.s.type as string) === 'VID-04')).toBe(false);
    // đứng xa nhau: không có tín hiệu
    const far = [];
    for (let t = 0; t <= 4000; t += 200) far.push({ t, boxes: [person(60, 100, 50, 130), person(350, 100, 50, 130)] });
    expect(run(far, 30)).toHaveLength(0);
  });

  it('VID-08 khi ≥3 người vây quanh một cặp đang tiếp xúc', () => {
    const frames = [];
    for (let t = 0; t <= 5000; t += 200) {
      frames.push({ t, boxes: [person(200, 100, 50, 130), person(245, 100, 50, 130), person(120, 100, 50, 130), person(330, 100, 50, 130), person(222, 20, 50, 70)] });
    }
    expect(run(frames, 5).some((x) => x.s.type === 'VID-08')).toBe(true);
  });
});

describe('Edge: âm thanh (chỉ cường độ + phổ, không lưu lời nói)', () => {
  const tone = (hz: number, ms: number, amp: number, rate = 16000) =>
    Int16Array.from({ length: Math.floor((rate * ms) / 1000) }, (_, i) => Math.round(amp * 32767 * Math.sin((2 * Math.PI * hz * i) / rate)));
  const noise = (ms: number, amp: number) => Int16Array.from({ length: 16 * ms }, () => Math.round((Math.random() * 2 - 1) * amp * 32767));

  it('tính mức dBFS và trọng tâm phổ', () => {
    expect(rmsDbfs(tone(1000, 100, 0.5))).toBeGreaterThan(-12);
    expect(rmsDbfs(new Int16Array(100))).toBe(-120);
    expect(spectralCentroid(tone(1500, 200, 0.5))).toBeGreaterThan(1200);
    expect(spectralCentroid(tone(200, 200, 0.5))).toBeLessThan(400);
  });
  it('tiếng động lớn đột ngột → AUD-04; tiếng to kéo dài → AUD-05; nền yên tĩnh không phát', () => {
    const a = new AudioAnalyzer();
    let t = 0;
    const feed = (s: Int16Array) => { t += (s.length / 16000) * 1000; return a.push(s, t); };
    for (let i = 0; i < 20; i++) expect(feed(noise(500, 0.002))).toHaveLength(0);
    const bang = feed(tone(2500, 500, 0.8));
    expect(bang.some((s) => s.type === 'AUD-04')).toBe(true);
    const a2 = new AudioAnalyzer();
    let t2 = 0;
    for (let i = 0; i < 20; i++) a2.push(noise(500, 0.002), (t2 += 500));
    const sustained: string[] = [];
    for (let i = 0; i < 10; i++) for (const s of a2.push(tone(300, 500, 0.7), (t2 += 500))) sustained.push(s.type);
    expect(sustained).toContain('AUD-05');
  });
  it('không bao giờ phát AUD-02/AUD-06/AUD-07 (cần mô hình riêng)', () => {
    const a = new AudioAnalyzer();
    let t = 0;
    const kinds = new Set<string>();
    for (let i = 0; i < 60; i++) for (const s of a.push(i % 7 < 3 ? tone(1200, 500, 0.8) : noise(500, 0.002), (t += 500))) kinds.add(s.type);
    for (const k of ['AUD-02', 'AUD-06', 'AUD-07']) expect(kinds.has(k)).toBe(false);
  });
});

describe('Edge: bộ lọc ffmpeg & bảo mật URL', () => {
  it('vùng che áp NGAY SAU GIẢI MÃ, trước khi tách ba đầu ra (xem, AI, bộ đệm)', () => {
    const g = buildFilterGraph({ masks: [{ x: 10, y: 20, w: 30, h: 15 }] });
    expect(g.startsWith('[0:v:0]drawbox=')).toBe(true);
    expect(g.indexOf('drawbox')).toBeLessThan(g.indexOf('split=3'));
    expect(g).toContain('x=iw*0.1000:y=ih*0.2000:w=iw*0.3000:h=ih*0.1500');
    expect(buildFilterGraph({ masks: [] }).startsWith('[0:v:0]split=3')).toBe(true);
  });
  it('không ghi mật khẩu camera vào log', () => {
    expect(sanitizeUrl('rtsp://admin:BiMat@192.168.1.5:554/stream1')).toBe('rtsp://***@192.168.1.5:554/stream1');
  });
});

describe.skipIf(!YoloxPersonDetector.modelAvailable(MODEL) || !hasFfmpeg)('Edge: YOLOX phát hiện người', () => {
  it('giải mã/NMS: loại hộp trùng', () => {
    const b = [{ x1: 0, y1: 0, x2: 10, y2: 10, score: 0.9 }, { x1: 1, y1: 1, x2: 11, y2: 11, score: 0.8 }, { x1: 50, y1: 50, x2: 60, y2: 60, score: 0.7 }];
    expect(nms(b)).toHaveLength(2);
    expect(decodePersons(new Float32Array(3549 * 85))).toHaveLength(0);
  });
  it('phát hiện ≥3 người trong ảnh mẫu (bus.jpg) sau letterbox ffmpeg', async () => {
    const img = '/tmp/bus.jpg';
    if (!fs.existsSync(img)) return;
    const r = spawnSync('ffmpeg', ['-v', 'error', '-i', img, '-vf', 'scale=416:416:force_original_aspect_ratio=decrease,pad=416:416:0:0:color=0x727272,format=bgr24', '-f', 'rawvideo', '-frames:v', '1', 'pipe:1'], { maxBuffer: 10_000_000 });
    expect(r.stdout.length).toBe(FRAME_BYTES);
    const det = await YoloxPersonDetector.load(MODEL);
    const contentH = Math.round((416 * 1080) / 810 / 2) * 2 > 416 ? 416 : 416;
    const boxes = await det.detect(new Uint8Array(r.stdout), contentH);
    expect(boxes.length).toBeGreaterThanOrEqual(3);
    expect(boxes.every((b) => b.score >= 0.35)).toBe(true);
  }, 60_000);
});

describe.skipIf(!hasFfmpeg)('Edge: Ingest luồng giả lập (thay cho RTSP)', () => {
  const src = path.join(tmp, 'src.mp4');
  it('tạo nguồn thử', () => {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
    expect(r.status).toBe(0);
  });

  it('nhận khung hình, JPEG xem trực tiếp, vùng che làm tối đúng vùng, cắt clip từ bộ đệm vòng', async () => {
    const ing = new CameraIngest({
      id: 'cam-t', name: 'Cam thử', url: src, audioAllowed: true, masks: [{ x: 0, y: 0, w: 50, h: 50 }],
      ringDir: path.join(tmp, 'ring'), liveWidth: 320, segmentWidth: 320, segmentSec: 2, stallSec: 20,
    });
    const states: string[] = [];
    const frames: Uint8Array[] = [];
    ing.on('state', (s: string) => states.push(s));
    ing.on('frame', (f: Uint8Array) => { if (frames.length < 40) frames.push(f); });
    let audioSamples = 0;
    ing.on('audio', (s: Int16Array) => { audioSamples += s.length; });
    ing.start();
    await new Promise<void>((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        if (frames.length >= 25 && ing.latestJpeg()) { clearInterval(iv); resolve(); }
        else if (Date.now() - t0 > 45000) { clearInterval(iv); reject(new Error('Hết thời gian chờ khung hình: ' + ing.lastError)); }
      }, 200);
    });
    expect(states).toContain('ONLINE');
    expect(ing.info?.width).toBe(320);
    expect(ing.audioActive).toBe(true);
    // JPEG hợp lệ
    const jpg = ing.latestJpeg()!;
    expect(jpg[0]).toBe(0xff); expect(jpg[1]).toBe(0xd8);
    // Vùng che: góc trên-trái của nội dung phải ĐEN ở khung phân tích; vùng không che thì không đen hoàn toàn
    const f = frames[frames.length - 1];
    const px = (x: number, y: number) => { const i = (y * FRAME_W + x) * 3; return (f[i] + f[i + 1] + f[i + 2]) / 3; };
    let maskedSum = 0, openSum = 0, n = 0;
    for (let y = 8; y < 40; y += 4) for (let x = 8; x < 180; x += 6) { maskedSum += px(x, y); n += 1; }
    for (let y = 8; y < 40; y += 4) for (let x = 230; x < 400; x += 6) openSum += px(x, y);
    expect(maskedSum / n).toBeLessThan(8);
    expect(openSum / n).toBeGreaterThan(20);
    expect(audioSamples).toBeGreaterThan(16000);
    // Cắt clip từ bộ đệm vòng (đã che), âm thanh lấy từ RAM
    await new Promise((r) => setTimeout(r, 2500));
    const out = path.join(tmp, 'clip.mp4');
    const clip = await ing.cutClip(Date.now() - 2000, 4, 1, out, true);
    expect(clip).not.toBeNull();
    expect(fs.statSync(out).size).toBeGreaterThan(2000);
    const probeOut = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', out]).stdout.toString();
    expect(probeOut).toContain('video');
    expect(probeOut).toContain('audio');
    // bộ đệm vòng không có âm thanh trên đĩa (chỉ RAM)
    const seg = fs.readdirSync(path.join(tmp, 'ring')).find((x) => x.endsWith('.ts'))!;
    const segProbe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', path.join(tmp, 'ring', seg)]).stdout.toString();
    expect(segProbe).not.toContain('audio');
    ing.stop();
  }, 90_000);

  it('khu vực chưa duyệt thu âm: cắt audio tại Ingest (không có audio vào AI/bộ đệm)', async () => {
    const ing = new CameraIngest({ id: 'cam-n', name: 'Cam không âm', url: src, audioAllowed: false, masks: [], ringDir: path.join(tmp, 'ring2'), liveWidth: 320, segmentWidth: 320 });
    let audio = 0, frames = 0;
    ing.on('audio', () => { audio += 1; });
    ing.on('frame', () => { frames += 1; });
    ing.start();
    await new Promise<void>((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => { if (frames >= 10) { clearInterval(iv); resolve(); } else if (Date.now() - t0 > 40000) { clearInterval(iv); reject(new Error('timeout')); } }, 200);
    });
    expect(ing.audioActive).toBe(false);
    expect(audio).toBe(0);
    expect(ing.audioSnapshot()).toBeNull();
    ing.stop();
  }, 60_000);

  it('nguồn hỏng: chuyển RECONNECTING rồi OFFLINE và báo lỗi (không treo)', async () => {
    const ing = new CameraIngest({ id: 'cam-x', name: 'Cam hỏng', url: path.join(tmp, 'khong-co.mp4'), audioAllowed: false, masks: [], ringDir: path.join(tmp, 'ring3'), offlineAfterSec: 3, stallSec: 2 });
    const states: string[] = [];
    ing.on('state', (s: string) => states.push(s));
    ing.start();
    await new Promise((r) => setTimeout(r, 7000));
    expect(states).toContain('OFFLINE');
    expect(states).not.toContain('ONLINE');
    ing.stop();
  }, 30_000);
});
