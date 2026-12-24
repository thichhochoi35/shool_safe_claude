/**
 * Ingest (Đặc tả 3.3 C02): MỘT kết nối RTSP mỗi camera → giải mã → áp vùng che riêng tư NGAY SAU GIẢI MÃ,
 * trước khi khung hình đến xem trực tiếp, AI, bộ đệm hay bằng chứng. Luồng gốc không bao giờ được ghi ra đĩa.
 * Khu vực chưa duyệt thu âm: cắt track âm thanh ngay từ đầu (không vào bộ đệm, không vào AI).
 * Dùng ffmpeg; các cổng TCP cục bộ (127.0.0.1) để chạy được trên Windows/Linux/macOS.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { FRAME_BYTES } from './analysis.ts';

export interface MaskPct { x: number; y: number; w: number; h: number }
export interface IngestConfig {
  id: string;
  name: string;
  /** URL đầy đủ (có thể kèm tài khoản). KHÔNG BAO GIỜ ghi log. Có thể là đường dẫn tệp (kiểm thử). */
  url: string;
  audioAllowed: boolean;
  masks: MaskPct[];
  ringDir: string;
  ffmpegPath?: string;
  segmentSec?: number;
  ringSec?: number;
  liveFps?: number;
  liveWidth?: number;
  analysisFps?: number;
  segmentWidth?: number;
  /** Quá thời gian này không có khung hình mới thì coi là mất luồng (giây) */
  stallSec?: number;
  /** Sau thời gian này kể từ lần cuối có hình thì chuyển OFFLINE (giây) — Đặc tả 3.8 */
  offlineAfterSec?: number;
}
export type IngestState = 'STARTING' | 'ONLINE' | 'RECONNECTING' | 'OFFLINE' | 'STOPPED';
export interface ProbeInfo { width: number; height: number; hasAudio: boolean; codec: string }

/** Chuỗi lọc ffmpeg: vùng che ĐẦU TIÊN rồi mới tách đầu ra (thuần túy, kiểm thử được) */
export function buildFilterGraph(cfg: Pick<IngestConfig, 'masks' | 'liveFps' | 'liveWidth' | 'analysisFps' | 'segmentWidth'>): string {
  const f = (n: number) => Number(n).toFixed(4);
  const boxes = (cfg.masks || [])
    .map((m) => `drawbox=x=iw*${f(m.x / 100)}:y=ih*${f(m.y / 100)}:w=iw*${f(m.w / 100)}:h=ih*${f(m.h / 100)}:color=black@1:t=fill`)
    .join(',');
  const head = boxes ? `[0:v:0]${boxes},split=3[m1][m2][m3]` : '[0:v:0]split=3[m1][m2][m3]';
  return [
    head,
    `[m1]fps=${cfg.liveFps ?? 6},scale=${cfg.liveWidth ?? 640}:-2[live]`,
    `[m2]fps=${cfg.analysisFps ?? 5},scale=416:416:force_original_aspect_ratio=decrease,pad=416:416:0:0:color=0x727272,format=bgr24[an]`,
    `[m3]scale=${cfg.segmentWidth ?? 640}:-2,fps=10,format=yuv420p[seg]`,
  ].join(';');
}

export function sanitizeUrl(u: string): string {
  return u.replace(/\/\/[^/@\s]+@/g, '//***@');
}

function probe(ffprobe: string, url: string, timeoutMs = 12000): Promise<ProbeInfo | null> {
  return new Promise((resolve) => {
    const isRtsp = /^rtsps?:\/\//i.test(url);
    const args = ['-v', 'error', ...(isRtsp ? ['-rtsp_transport', 'tcp', '-timeout', '8000000'] : []), '-show_entries', 'stream=codec_type,codec_name,width,height', '-of', 'json', url];
    const p = spawn(ffprobe, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); resolve(null); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => { clearTimeout(timer); resolve(null); });
    p.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out) as { streams?: Array<{ codec_type: string; codec_name: string; width?: number; height?: number }> };
        const v = j.streams?.find((s) => s.codec_type === 'video');
        if (!v?.width || !v.height) return resolve(null);
        resolve({ width: v.width, height: v.height, hasAudio: Boolean(j.streams?.some((s) => s.codec_type === 'audio')), codec: v.codec_name });
      } catch { resolve(null); }
    });
  });
}

function listen(onData: (b: Buffer) => void): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => { sock.on('data', onData); sock.on('error', () => undefined); });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as net.AddressInfo).port }));
  });
}

export class CameraIngest extends EventEmitter {
  state: IngestState = 'STOPPED';
  info: ProbeInfo | null = null;
  contentH = 416;
  lastFrameAt = 0;
  lastGoodAt = 0;
  fps = 0;
  audioActive = false;
  restarts = 0;
  /** Tổng số lần khởi chạy ffmpeg (không bị đặt lại khi online) */
  spawns = 0;
  lastError = '';
  private proc: ChildProcess | null = null;
  private servers: net.Server[] = [];
  private stopped = true;
  private frameBuf: Buffer[] = [];
  private frameLen = 0;
  private jpegBuf: Buffer = Buffer.alloc(0);
  private latest: Buffer | null = null;
  private frameTimes: number[] = [];
  private timers: NodeJS.Timeout[] = [];
  private startedAt = 0;
  /** Vòng đệm âm thanh 30 giây CHỈ trong RAM (Đặc tả 3.3 C04) */
  private audioRing: Array<{ t: number; pcm: Buffer }> = [];

  constructor(public cfg: IngestConfig) { super(); }

  latestJpeg(): Buffer | null { return this.latest; }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    fs.mkdirSync(this.cfg.ringDir, { recursive: true });
    this.purgeRing(0);
    this.timers.push(setInterval(() => this.watch(), 1000));
    this.timers.push(setInterval(() => this.purgeRing((this.cfg.ringSec ?? 90) + 10), 10_000));
    this.setState('STARTING', 'Khởi động Ingest');
    void this.spawnOnce();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.killProc();
    this.setState('STOPPED', 'Đã dừng');
  }

  /** Áp dụng lại vùng che / quyền thu âm: khởi động lại tiến trình để cấu hình có hiệu lực ngay */
  reconfigure(patch: Partial<Pick<IngestConfig, 'masks' | 'audioAllowed'>>): void {
    Object.assign(this.cfg, patch);
    this.killProc(); // watch() sẽ tự khởi động lại với cấu hình mới
  }

  private setState(s: IngestState, note: string): void {
    if (this.state === s) return;
    this.state = s;
    this.emit('state', s, note);
  }

  private killProc(): void {
    if (this.proc) { try { this.proc.kill('SIGKILL'); } catch { /* đã thoát */ } this.proc = null; }
    for (const s of this.servers) { try { s.close(); } catch { /* ignore */ } }
    this.servers = [];
  }

  private watch(): void {
    if (this.stopped) return;
    const now = Date.now();
    const stallMs = (this.cfg.stallSec ?? 10) * 1000;
    const since = Math.max(this.lastFrameAt, this.startedAt);
    if (this.proc && now - since > stallMs) {
      this.lastError = 'Không nhận được khung hình mới';
      this.killProc();
    }
    if (!this.proc) {
      const lastGood = this.lastGoodAt || this.startedAt || now;
      const downSec = (now - lastGood) / 1000;
      if (downSec >= (this.cfg.offlineAfterSec ?? 30)) this.setState('OFFLINE', `Mất kết nối ${Math.round(downSec)} giây`);
      else if (this.state === 'ONLINE' || this.state === 'STARTING') this.setState('RECONNECTING', this.lastError || 'Đang kết nối lại');
      const backoff = Math.min(15_000, 2000 * 2 ** Math.min(this.restarts, 3));
      if (now - this.startedAt >= backoff) void this.spawnOnce();
    }
    // FPS đo thực
    this.frameTimes = this.frameTimes.filter((t) => now - t <= 5000);
    this.fps = Math.round((this.frameTimes.length / 5) * 10) / 10;
  }

  private async spawnOnce(): Promise<void> {
    if (this.stopped || this.proc) return;
    this.startedAt = Date.now();
    this.restarts += 1;
    this.spawns += 1;
    const ffprobe = (this.cfg.ffmpegPath ?? 'ffmpeg').replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
    const info = await probe(ffprobe, this.cfg.url);
    if (this.stopped || this.proc) return;
    if (!info) { this.lastError = 'Không đọc được luồng (kiểm tra địa chỉ, tài khoản camera, mạng)'; this.emit('error-note', this.lastError); return; }
    this.info = info;
    this.contentH = Math.max(2, Math.min(416, Math.round((416 * info.height) / info.width / 2) * 2));
    this.audioActive = this.cfg.audioAllowed && info.hasAudio;

    const frames = await listen((b) => this.onFrameData(b));
    const jpegs = await listen((b) => this.onJpegData(b));
    this.servers.push(frames.server, jpegs.server);
    let audioPort = 0;
    if (this.audioActive) {
      const audio = await listen((b) => this.onAudioData(b));
      this.servers.push(audio.server);
      audioPort = audio.port;
    }
    const isRtsp = /^rtsps?:\/\//i.test(this.cfg.url);
    const seg = this.cfg.segmentSec ?? 2;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      ...(isRtsp ? ['-rtsp_transport', 'tcp', '-timeout', '8000000', '-fflags', '+genpts+discardcorrupt'] : ['-re', '-stream_loop', '-1']),
      '-i', this.cfg.url,
      '-filter_complex', buildFilterGraph(this.cfg),
      '-map', '[live]', '-c:v', 'mjpeg', '-q:v', '7', '-f', 'image2pipe', `tcp://127.0.0.1:${jpegs.port}`,
      '-map', '[an]', '-f', 'rawvideo', `tcp://127.0.0.1:${frames.port}`,
      // bộ đệm vòng video: chỉ luồng ĐÃ CHE, KHÔNG có âm thanh (âm thanh chỉ nằm RAM)
      '-map', '[seg]', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '30', '-g', '20', '-sc_threshold', '0',
      '-force_key_frames', `expr:gte(t,n_forced*${seg})`, '-f', 'segment', '-segment_time', String(seg), '-strftime', '1', '-segment_format', 'mpegts',
      path.join(this.cfg.ringDir, '%Y%m%d-%H%M%S.ts'),
    ];
    if (audioPort) args.push('-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', `tcp://127.0.0.1:${audioPort}`);

    this.frameBuf = []; this.frameLen = 0; this.jpegBuf = Buffer.alloc(0);
    const p = spawn(this.cfg.ffmpegPath ?? 'ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc = p;
    p.stderr?.on('data', (d: Buffer) => { this.lastError = sanitizeUrl(String(d)).trim().slice(-200); });
    p.on('close', () => {
      if (this.proc === p) this.proc = null;
      for (const s of this.servers) { try { s.close(); } catch { /* ignore */ } }
      this.servers = [];
    });
    p.on('error', (e) => { this.lastError = `Không chạy được ffmpeg: ${e.message}`; this.proc = null; });
  }

  private onFrameData(b: Buffer): void {
    this.frameBuf.push(b); this.frameLen += b.length;
    while (this.frameLen >= FRAME_BYTES) {
      const all = Buffer.concat(this.frameBuf);
      const frame = all.subarray(0, FRAME_BYTES);
      const rest = all.subarray(FRAME_BYTES);
      this.frameBuf = rest.length ? [Buffer.from(rest)] : [];
      this.frameLen = rest.length;
      const now = Date.now();
      this.lastFrameAt = now; this.lastGoodAt = now; this.frameTimes.push(now);
      if (this.state !== 'ONLINE') { this.restarts = 0; this.setState('ONLINE', 'Nhận được luồng hình'); }
      this.emit('frame', new Uint8Array(frame.buffer, frame.byteOffset, FRAME_BYTES), now);
    }
  }

  private onJpegData(b: Buffer): void {
    this.jpegBuf = this.jpegBuf.length ? Buffer.concat([this.jpegBuf, b]) : b;
    for (;;) {
      const soi = this.jpegBuf.indexOf(Buffer.from([0xff, 0xd8]));
      if (soi < 0) { this.jpegBuf = Buffer.alloc(0); return; }
      const eoi = this.jpegBuf.indexOf(Buffer.from([0xff, 0xd9]), soi + 2);
      if (eoi < 0) { if (soi > 0) this.jpegBuf = this.jpegBuf.subarray(soi); return; }
      const jpeg = Buffer.from(this.jpegBuf.subarray(soi, eoi + 2));
      this.jpegBuf = this.jpegBuf.subarray(eoi + 2);
      this.latest = jpeg;
      this.emit('jpeg', jpeg);
    }
  }

  private onAudioData(b: Buffer): void {
    const now = Date.now();
    this.audioRing.push({ t: now, pcm: b });
    while (this.audioRing.length && now - this.audioRing[0].t > 30_000) this.audioRing.shift(); // chỉ giữ 30 giây trong RAM
    const even = b.length - (b.length % 2);
    this.emit('audio', new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + even)), now);
  }

  /** Âm thanh 30 giây gần nhất (chỉ dùng khi Event đủ điều kiện lưu và khu vực được phép) */
  audioSnapshot(): Buffer | null {
    if (!this.audioActive || !this.audioRing.length) return null;
    return Buffer.concat(this.audioRing.map((x) => x.pcm));
  }

  private purgeRing(keepSec: number): void {
    try {
      const now = Date.now();
      for (const f of fs.readdirSync(this.cfg.ringDir)) {
        if (!f.endsWith('.ts')) continue;
        const full = path.join(this.cfg.ringDir, f);
        if (keepSec === 0 || now - fs.statSync(full).mtimeMs > keepSec * 1000) fs.rmSync(full, { force: true });
      }
    } catch { /* thư mục chưa có */ }
  }

  /** Cắt clip bằng chứng từ bộ đệm vòng (đã che): [eventMs - preSec, eventMs + postSec] */
  async cutClip(eventMs: number, preSec: number, postSec: number, outFile: string, withAudio: boolean): Promise<{ durationSec: number } | null> {
    const segs = fs.readdirSync(this.cfg.ringDir).filter((f) => f.endsWith('.ts')).sort();
    const parse = (f: string) => {
      const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.ts$/.exec(f);
      return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : NaN;
    };
    const segMs = (this.cfg.segmentSec ?? 2) * 1000;
    const from = eventMs - preSec * 1000, to = eventMs + postSec * 1000;
    const chosen = segs.filter((f) => { const t = parse(f); return Number.isFinite(t) && t + segMs >= from && t <= to; });
    if (chosen.length === 0) return null;
    const list = outFile + '.txt';
    fs.writeFileSync(list, chosen.map((f) => `file '${path.join(this.cfg.ringDir, f).replace(/\\/g, '/')}'`).join('\n'));
    const pcm = withAudio ? this.audioSnapshot() : null;
    const pcmFile = outFile + '.pcm';
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list];
    if (pcm) { fs.writeFileSync(pcmFile, pcm); args.push('-f', 's16le', '-ar', '16000', '-ac', '1', '-i', pcmFile, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '48k', '-shortest'); }
    else args.push('-c', 'copy');
    args.push('-movflags', '+faststart', outFile);
    const ok = await new Promise<boolean>((resolve) => {
      const p = spawn(this.cfg.ffmpegPath ?? 'ffmpeg', args, { stdio: 'ignore' });
      const t = setTimeout(() => { p.kill('SIGKILL'); resolve(false); }, 60_000);
      p.on('close', (code) => { clearTimeout(t); resolve(code === 0); });
      p.on('error', () => { clearTimeout(t); resolve(false); });
    });
    fs.rmSync(list, { force: true });
    fs.rmSync(pcmFile, { force: true }); // âm thanh tạm xóa ngay sau khi trộn vào clip
    if (!ok || !fs.existsSync(outFile)) return null;
    return { durationSec: chosen.length * (segMs / 1000) };
  }
}
