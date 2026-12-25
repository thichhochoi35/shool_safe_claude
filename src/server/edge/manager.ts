/**
 * Bộ điều phối Edge: nối Ingest (camera IP thật) ↔ phân tích ↔ Risk Engine ↔ bằng chứng thật.
 * Đặc tả 3.3: C01 Camera, C02 Ingest, C04 Bộ đệm vòng, C05 Quality Monitor, C06 Video tầng 1, C08 Audio, C13 Evidence.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CameraRecord, EventRecord, EvidenceRecord, SignalType, UserAccount, ZoneRecord } from '../../shared/types.ts';
import { formatVnIso, type AppStore } from '../store.ts';
import {
  BehaviorAnalyzer, DEFAULT_BEHAVIOR_PARAMS, QualityMonitor, Tracker, grayDownsample, motionEnergy, type Box, type Signal,
} from './analysis.ts';
import { AudioAnalyzer } from './audio.ts';
import { loadSoundEngine, SoundDetector } from './sound.ts';
import { StrikeDetector } from './strike.ts';

const soundEngine = loadSoundEngine();
import { CameraIngest, sanitizeUrl, type IngestState } from './ingest.ts';
import { YoloxPersonDetector } from './yolox.ts';

export interface CameraConfigEntry { id: string; name: string; zone_id: string; rtsp_url: string; audio?: boolean }
export interface EdgeConfigFile {
  zones?: Array<{ id: string; name: string; location_type?: string; audio_approved?: boolean }>;
  cameras: CameraConfigEntry[];
}
export interface EdgeOptions {
  dataDir: string;
  configPath?: string;
  secretsPath?: string;
  modelPath?: string;
  ffmpegPath?: string;
  detectFps?: number;
  analysisFps?: number;
  /** Chỉ dùng cho kiểm thử: cho phép nguồn là tệp video thay vì rtsp:// */
  allowFileSources?: boolean;
  /** Chỉ dùng cho kiểm thử: ghi đè tham số Ingest (thời gian chờ, kích thước) */
  ingestOverrides?: Partial<import('./ingest.ts').IngestConfig>;
}

const SYSTEM_ACTOR = { id: 'edge-ingest', role: 'R1', full_name: 'Edge Ingest (C02)' } as unknown as UserAccount;
const envKey = (id: string, part: 'USER' | 'PASS') => `CAMERA_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${part}`;

/** Đọc cấu hình camera; tài khoản camera lấy từ tệp bí mật hoặc biến môi trường, KHÔNG nằm trong DB/giao diện */
export function loadEdgeConfig(configPath: string, allowFile = false): EdgeConfigFile {
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as EdgeConfigFile;
  if (!cfg || !Array.isArray(cfg.cameras) || cfg.cameras.length === 0) throw new Error('config/cameras.json cần danh sách "cameras".');
  const ids = new Set<string>();
  for (const c of cfg.cameras) {
    if (!c.id || !c.name || !c.zone_id || !c.rtsp_url) throw new Error(`Camera thiếu id/name/zone_id/rtsp_url: ${JSON.stringify(c.id)}`);
    if (ids.has(c.id)) throw new Error(`Trùng mã camera ${c.id}`);
    ids.add(c.id);
    if (allowFile && !/^rtsps?:\/\//i.test(c.rtsp_url)) continue;
    const u = new URL(c.rtsp_url);
    if (!/^rtsps?:$/.test(u.protocol)) throw new Error(`${c.id}: rtsp_url phải là rtsp://`);
    if (u.username || u.password) throw new Error(`${c.id}: không để tài khoản/mật khẩu trong rtsp_url; dùng secrets/cameras.json hoặc biến môi trường ${envKey(c.id, 'USER')}/${envKey(c.id, 'PASS')}`);
  }
  return cfg;
}

export function resolveCameraUrl(entry: CameraConfigEntry, secretsPath?: string): string {
  let user = process.env[envKey(entry.id, 'USER')];
  let pass = process.env[envKey(entry.id, 'PASS')];
  if ((!user || !pass) && secretsPath && fs.existsSync(secretsPath)) {
    const s = JSON.parse(fs.readFileSync(secretsPath, 'utf8')) as Record<string, { username?: string; password?: string }>;
    user = user || s[entry.id]?.username;
    pass = pass || s[entry.id]?.password;
  }
  if (!/^rtsps?:\/\//i.test(entry.rtsp_url)) return entry.rtsp_url; // nguồn tệp (kiểm thử)
  const u = new URL(entry.rtsp_url);
  if (user) { u.username = encodeURIComponent(user); u.password = encodeURIComponent(pass ?? ''); }
  return u.toString();
}

interface CamRuntime {
  ingest: CameraIngest;
  quality: QualityMonitor;
  tracker: Tracker;
  behavior: BehaviorAnalyzer;
  audio: AudioAnalyzer; sound?: SoundDetector; strike: StrikeDetector;
  prevGray: Uint8Array | null;
  lastQualityAt: number;
  lastDetectAt: number;
  degradedSince: number | null;
  healthySince: number | null;
  lastMetrics: { brightness: number; sharpness: number; frozen: boolean; occluded: boolean; dark: boolean; blurry: boolean } | null;
  active: Map<string, { sig: Signal; at: number }>;
  lastTriggerKey: string;
  lastTriggerAt: number;
  detections: number;
  persons: number;
  lastPersonsAt: number;
}

export class EdgeManager {
  readonly runtimes = new Map<string, CamRuntime>();
  detector: YoloxPersonDetector | null = null;
  detectorError = '';
  private busy = false;
  private dropped = 0;
  private inferred = 0;
  private timers: NodeJS.Timeout[] = [];
  private lastCpu = os.cpus().map((c) => ({ ...c.times }));
  private startedAt = Date.now();
  readonly evidenceDir: string;
  readonly ringRoot: string;

  constructor(private store: AppStore, private opts: EdgeOptions) {
    this.evidenceDir = path.join(opts.dataDir, 'evidence');
    this.ringRoot = path.join(opts.dataDir, 'ring');
  }

  getIngest(cameraId: string): CameraIngest | null { return this.runtimes.get(cameraId)?.ingest ?? null; }

  async start(): Promise<void> {
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    fs.mkdirSync(this.ringRoot, { recursive: true });
    const cfgPath = this.opts.configPath ?? path.resolve('config/cameras.json');
    const cfg = loadEdgeConfig(cfgPath, Boolean(this.opts.allowFileSources));
    this.applyConfigToStore(cfg);

    // Mô hình phát hiện người: thiếu mô hình thì hệ thống BÁO RÕ AI không chạy (fail-visible), vẫn xem/ghi bằng chứng được
    const modelPath = this.opts.modelPath ?? path.resolve('models/yolox_nano.onnx');
    try {
      this.detector = await YoloxPersonDetector.load(modelPath, 1);
    } catch (e) {
      this.detectorError = (e as Error).message;
      console.error('[edge] Không nạp được mô hình phát hiện người:', this.detectorError);
    }

    this.store.hooks.onEvidenceCreated = (evd, evt) => this.onEvidenceCreated(evd, evt);
    this.store.hooks.onEvidenceDeleted = (evd) => this.onEvidenceDeleted(evd);
    this.store.hooks.onCameraConfigChanged = (id) => this.reconfigureCamera(id);
    this.store.inProcessHeartbeats = true;

    for (const entry of cfg.cameras) {
      const cam = this.store.cameras.find((c) => c.id === entry.id)!;
      const zone = this.store.zones.find((z) => z.id === cam.zone_id)!;
      const ingest = new CameraIngest({
        id: entry.id, name: entry.name, url: resolveCameraUrl(entry, this.opts.secretsPath),
        audioAllowed: zone.audio_approved && entry.audio !== false,
        masks: cam.privacy_masks.map((m) => ({ x: m.x, y: m.y, w: m.w, h: m.h })),
        ringDir: path.join(this.ringRoot, entry.id), ffmpegPath: this.opts.ffmpegPath, analysisFps: this.opts.analysisFps ?? 5,
        ...(this.opts.ingestOverrides ?? {}),
      });
      const rt: CamRuntime = {
        ingest, quality: new QualityMonitor(), tracker: new Tracker(), behavior: new BehaviorAnalyzer(), audio: new AudioAnalyzer(), sound: soundEngine && new SoundDetector(soundEngine), strike: new StrikeDetector(DEFAULT_BEHAVIOR_PARAMS.shove_motion_thr * 1.5),
        prevGray: null, lastQualityAt: 0, lastDetectAt: 0, degradedSince: null, healthySince: null, lastMetrics: null,
        active: new Map(), lastTriggerKey: '', lastTriggerAt: 0, detections: 0, persons: 0, lastPersonsAt: 0,
      };
      this.runtimes.set(entry.id, rt);
      this.wire(cam, zone, rt);
      ingest.start();
    }
    this.timers.push(setInterval(() => this.heartbeat(), 5000));
    this.heartbeat();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const rt of this.runtimes.values()) rt.ingest.stop();
  }

  /** Áp dụng cấu hình camera/khu vực vào store (giữ vùng che, kiểm định đã lưu nếu cùng mã) */
  private applyConfigToStore(cfg: EdgeConfigFile): void {
    const s = this.store;
    if (cfg.zones?.length) {
      const old = s.zones;
      s.zones = cfg.zones.map((z) => {
        const prev = old.find((o) => o.id === z.id);
        return {
          id: z.id, name: z.name, location_type: z.location_type ?? prev?.location_type ?? 'Khu vực chung', state: 'UNKNOWN',
          audio_approved: z.audio_approved ?? prev?.audio_approved ?? false, roi_polygons: prev?.roi_polygons ?? [],
          camera_ids: [], level_threshold_override: prev?.level_threshold_override ?? null, version: prev?.version ?? 1,
        } as ZoneRecord;
      });
    }
    const old = s.cameras;
    s.cameras = cfg.cameras.map((c) => {
      const prev = old.find((o) => o.id === c.id);
      if (!s.zones.some((z) => z.id === c.zone_id)) throw new Error(`Camera ${c.id}: khu vực ${c.zone_id} không có trong cấu hình`);
      return {
        id: c.id, name: c.name, zone_id: c.zone_id, rtsp_ref: sanitizeUrl(c.rtsp_url), secret_ref: `vault://cameras/${c.id}`,
        state: 'UNKNOWN', fps: 0, brightness: 0, sharpness: 0, frozen: false, occluded: false, ntp_offset_ms: 0,
        max_connections: prev?.max_connections ?? 4, active_connections: 0, maintenance_until: null,
        qualification_passed: prev?.qualification_passed ?? false, qualification_notes: prev?.qualification_notes ?? 'Chưa kiểm định bảng 2.4',
        privacy_masks: prev?.privacy_masks ?? [], preview_image: prev?.preview_image ?? '/src/assets/images/cam_courtyard_synthetic_1796699204715.jpg',
        version: prev?.version ?? 1, updated_at: formatVnIso(),
      } as CameraRecord;
    });
    for (const z of s.zones) z.camera_ids = s.cameras.filter((c) => c.zone_id === z.id).map((c) => c.id);
    s.recomputeZoneStates();
  }

  /** Vùng che / quyền thu âm thay đổi: khởi động lại tiến trình để có hiệu lực ngay (Đặc tả 7.2) */
  reconfigureCamera(cameraId: string): void {
    const rt = this.runtimes.get(cameraId);
    const cam = this.store.cameras.find((c) => c.id === cameraId);
    const zone = cam && this.store.zones.find((z) => z.id === cam.zone_id);
    if (!rt || !cam || !zone) return;
    rt.ingest.reconfigure({ masks: cam.privacy_masks.map((m) => ({ x: m.x, y: m.y, w: m.w, h: m.h })), audioAllowed: zone.audio_approved });
  }

  // ───────────────────────── Nối sự kiện Ingest → hệ thống ─────────────────────────
  private wire(cam: CameraRecord, zone: ZoneRecord, rt: CamRuntime): void {
    const s = this.store;
    rt.ingest.on('state', (st: IngestState, note: string) => {
      const c = s.cameras.find((x) => x.id === cam.id);
      if (!c || c.state === 'MAINTENANCE') return;
      if (st === 'ONLINE') {
        s.setCameraState(c, 'ONLINE', note);
        this.closeTech('CAM-OFFLINE', c.id);
        for (const inc of s.incidents) if (inc.component_id === c.id && inc.status === 'OPEN') { inc.status = 'RESOLVED'; inc.resolved_at = formatVnIso(); }
        if (zone.audio_approved) { if (rt.ingest.audioActive) s.zoneAudioMissing.delete(zone.id); else s.zoneAudioMissing.add(zone.id); s.recomputeZoneStates(); }
      } else if (st === 'RECONNECTING') s.setCameraState(c, 'RECONNECTING', note);
      else if (st === 'OFFLINE') {
        s.setCameraState(c, 'OFFLINE', note);
        if (!s.incidents.some((i) => i.component_id === c.id && i.status === 'OPEN')) {
          s.incidents.unshift({ id: `inc-${crypto.randomUUID().slice(0, 6)}`, component_id: c.id, title: `${c.name} ngắt kết nối (Mất khả năng giám sát)`, severity: 'HIGH', status: 'OPEN', detected_at: formatVnIso(), resolved_at: null });
        }
        s.createTechnicalAlert({ camera_id: c.id, zone_id: c.zone_id, rule_id: 'CAM-OFFLINE', explanation_vi: `${c.name} mất kết nối: ${note}. Khu vực ở trạng thái Mất khả năng giám sát.`, actor_id: 'ingest-c02', actor_name: 'Ingest (C02)' });
      }
      s.broadcastSse('status.camera', { camera: c });
    });
    rt.ingest.on('frame', (frame: Uint8Array, t: number) => this.onFrame(cam.id, rt, frame, t));
    rt.ingest.on('audio', (pcm: Int16Array, t: number) => {
      const sigs = rt.audio.push(pcm, t);
      const groups = new Set<string>(this.store.keywords.filter((k) => k.enabled).map((k) => k.group));
      sigs.push(...(rt.sound?.push(pcm, groups) ?? []));
      if (sigs.length) this.onSignals(cam.id, rt, sigs, t);
    });
  }

  private closeTech(rule: string, cameraId: string): void {
    for (const a of this.store.alerts) {
      if (a.kind === 'TECHNICAL' && a.rule_id === rule && a.camera_id === cameraId && a.state !== 'CLOSED') { a.state = 'CLOSED'; a.updated_at = formatVnIso(); a.version += 1; }
    }
  }

  private onFrame(cameraId: string, rt: CamRuntime, frame: Uint8Array, t: number): void {
    const s = this.store;
    const cam = s.cameras.find((c) => c.id === cameraId);
    if (!cam) return;
    const contentH = rt.ingest.contentH;
    // Chất lượng hình mỗi giây (C05)
    if (t - rt.lastQualityAt >= 1000) {
      rt.lastQualityAt = t;
      const q = rt.quality.update(frame, contentH, t);
      rt.lastMetrics = q;
      cam.brightness = q.brightness; cam.sharpness = q.sharpness; cam.frozen = q.frozen; cam.occluded = q.occluded; cam.fps = rt.ingest.fps;
      const bad = q.dark || q.blurry || q.frozen || q.occluded;
      if (bad) { rt.healthySince = null; rt.degradedSince = rt.degradedSince ?? t; } else { rt.degradedSince = null; rt.healthySince = rt.healthySince ?? t; }
      if (cam.state === 'ONLINE' && rt.degradedSince && t - rt.degradedSince >= 10_000) {
        s.setCameraState(cam, 'DEGRADED', `Chất lượng hình suy giảm (${q.dark ? 'tối ' : ''}${q.blurry ? 'mờ ' : ''}${q.frozen ? 'đứng hình ' : ''}${q.occluded ? 'bị che' : ''})`.trim());
        s.createTechnicalAlert({ camera_id: cam.id, zone_id: cam.zone_id, rule_id: 'QLT-DEGRADED', explanation_vi: `Chất lượng hình ${cam.name} không đủ điều kiện phân tích AI (QLT-01..04).`, actor_id: 'quality-c05', actor_name: 'Quality Monitor (C05)' });
      } else if (cam.state === 'DEGRADED' && rt.healthySince && t - rt.healthySince >= 5000) {
        s.setCameraState(cam, 'ONLINE', 'Chất lượng hình đã hồi phục');
        this.closeTech('QLT-DEGRADED', cam.id);
      }
    }
    // Phát hiện người tầng 1 (C06), có hạ cấp có kiểm soát khi quá tải
    const detectFps = this.opts.detectFps ?? 4;
    if (!this.detector || cam.state === 'MAINTENANCE' || t - rt.lastDetectAt < 1000 / detectFps) return;
    if (this.busy) { this.dropped += 1; return; }
    rt.lastDetectAt = t;
    this.busy = true;
    const gray = grayDownsample(frame, contentH);
    const prev = rt.prevGray;
    rt.prevGray = gray.data;
    const copy = new Uint8Array(frame); // khung gốc có thể bị ghi đè khi chờ suy luận
    void this.detector.detect(copy, contentH).then((boxes: Box[]) => {
      this.inferred += 1;
      rt.detections += 1;
      rt.persons = boxes.length;
      if (boxes.length) rt.lastPersonsAt = t;
      const tracks = rt.tracker.update(boxes, t);
      const sigs = rt.behavior.update(tracks, t, (b) => motionEnergy(prev, gray, b));
      sigs.push(...rt.strike.update(tracks, t, (b) => motionEnergy(prev, gray, b)));
      if (sigs.length) this.onSignals(cameraId, rt, sigs, t);
    }).catch((e) => console.error('[edge] suy luận lỗi', (e as Error).message)).finally(() => { this.busy = false; });
  }

  /** Gộp tín hiệu trong cửa sổ 10 giây rồi đưa vào Risk Engine (Đặc tả 5.3) */
  private onSignals(cameraId: string, rt: CamRuntime, sigs: Signal[], t: number): void {
    const cam = this.store.cameras.find((c) => c.id === cameraId);
    if (!cam || cam.state === 'MAINTENANCE') return;
    for (const sg of sigs) rt.active.set(sg.type, { sig: sg, at: t });
    for (const [k, v] of rt.active) if (t - v.at > 10_000) rt.active.delete(k);
    const key = [...rt.active.keys()].sort().join('+');
    if (!key || (key === rt.lastTriggerKey && t - rt.lastTriggerAt < 30_000)) return; // chống lặp
    rt.lastTriggerKey = key; rt.lastTriggerAt = t;
    try {
      this.store.triggerRiskEvent({
        camera_id: cameraId,
        signals: [...rt.active.values()].map(({ sig }) => ({
          type: sig.type as SignalType, confidence: sig.confidence, duration_sec: sig.duration_sec, self_recovered: sig.self_recovered, high_speed: sig.high_speed,
        })),
        low_image_quality: Boolean(rt.lastMetrics && (rt.lastMetrics.dark || rt.lastMetrics.blurry || rt.lastMetrics.frozen || rt.lastMetrics.occluded)),
        actor: SYSTEM_ACTOR,
      });
    } catch (e) { console.error('[edge] triggerRiskEvent', (e as Error).message); }
  }

  // ───────────────────────── Bằng chứng thật (C13) ─────────────────────────
  private onEvidenceCreated(evd: EvidenceRecord, evt: EventRecord): void {
    const rt = this.runtimes.get(evt.camera_id);
    if (!rt || rt.ingest.state !== 'ONLINE') return; // chỉ camera thật đang có luồng mới có clip thật
    evd.clip_status = 'PENDING';
    const eventMs = Date.now();
    const snap = rt.ingest.latestJpeg();
    if (snap) {
      const f = path.join(this.evidenceDir, `${evd.id}.jpg`);
      fs.writeFileSync(f, snap);
      evd.snapshot_file = f;
      evd.preview_image = `/api/v1/evidence/${evd.id}/snapshot.jpg`;
    }
    const wait = (evd.post_sec + 2 + (rt.ingest.cfg.segmentSec ?? 2)) * 1000;
    setTimeout(() => void this.sealClip(evd, evt, rt, eventMs), wait).unref?.();
  }

  private async sealClip(evd: EvidenceRecord, evt: EventRecord, rt: CamRuntime, eventMs: number): Promise<void> {
    const s = this.store;
    const out = path.join(this.evidenceDir, `${evd.id}.mp4`);
    // Âm thanh chỉ vào clip khi Event đủ điều kiện lưu (cảnh báo thật/diễn tập, không phải SHADOW) và khu vực được phép
    const withAudio = evt.signal_mode !== 'SHADOW' && rt.ingest.audioActive;
    try {
      const r = await rt.ingest.cutClip(eventMs, evd.pre_sec, evd.post_sec, out, withAudio);
      if (!r) throw new Error('Bộ đệm vòng không có đoạn video phù hợp');
      const hash = crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex');
      evd.sha256_hash = hash;
      evd.clip_file = out;
      evd.clip_duration_sec = r.durationSec;
      evd.audio_stripped = !withAudio;
      evd.masked_verified = true; // vùng che áp tại Ingest trước mọi đầu ra; luồng gốc không được ghi ra đĩa
      evd.clip_status = 'SEALED';
      s.appendAudit('edge-ingest', 'R1', 'EVIDENCE_CLIP_SEALED', evd.id, hash); // mã băm vào chuỗi nhật ký (Đặc tả 3.9)
    } catch (e) {
      evd.clip_status = 'FAILED';
      s.appendAudit('edge-ingest', 'R1', 'EVIDENCE_CLIP_FAILED', evd.id, null);
      console.error('[edge] không cắt được clip', evd.id, (e as Error).message);
    }
  }

  private onEvidenceDeleted(evd: EvidenceRecord): void {
    for (const f of [evd.clip_file, evd.snapshot_file]) if (f) fs.rmSync(f, { force: true });
  }

  // ───────────────────────── Nhịp tim & trạng thái ─────────────────────────
  private hostCpuPct(): number {
    const cur = os.cpus().map((c) => ({ ...c.times }));
    let idle = 0, total = 0;
    cur.forEach((c, i) => {
      const p = this.lastCpu[i] ?? c;
      const di = c.idle - p.idle;
      const dt = (c.user - p.user) + (c.nice - p.nice) + (c.sys - p.sys) + (c.irq - p.irq) + di;
      idle += di; total += dt;
    });
    this.lastCpu = cur;
    return total > 0 ? Math.round(((total - idle) / total) * 100) : 0;
  }

  private heartbeat(): void {
    const s = this.store;
    const metrics = { cpu_pct: this.hostCpuPct(), memory_mb: Math.round(process.memoryUsage().rss / 1048576) };
    const rts = [...this.runtimes.values()];
    const anyOnline = rts.some((r) => r.ingest.state === 'ONLINE');
    s.registerHeartbeat('c01', anyOnline ? 'MONITORED' : 'DEGRADED', metrics);
    s.registerHeartbeat('c03', anyOnline ? 'MONITORED' : 'DEGRADED', metrics);
    const secs = Math.max(1, (Date.now() - this.startedAt) / 1000);
    if (this.detector) s.registerHeartbeat('c06', anyOnline ? 'MONITORED' : 'DEGRADED', { ...metrics, tier1_fps: Math.round((this.inferred / secs) * 10) / 10, tier2_fps: 0 });
    else s.registerHeartbeat('c06', 'NOT_MONITORED', metrics);
    if (rts.some((r) => r.ingest.audioActive)) s.registerHeartbeat('c08', 'MONITORED', metrics);
    else { const c = s.components.find((x) => x.id === 'c08'); if (c) c.status = 'NOT_MONITORED'; }
    if (!this.detector) {
      const cam = s.cameras[0];
      s.createTechnicalAlert({ camera_id: cam?.id || 'system', zone_id: cam?.zone_id || 'system', rule_id: 'AI-MODEL-MISSING', explanation_vi: `Chưa nạp mô hình phát hiện người (${this.detectorError}). Giám sát bằng AI KHÔNG hoạt động.`, actor_id: 'edge-ai', actor_name: 'AI Worker (C06)' });
    }
  }

  status() {
    return {
      detector: { loaded: Boolean(this.detector), error: this.detectorError || null, model: 'YOLOX-nano (Apache-2.0)', inferred: this.inferred, dropped_frames: this.dropped },
      cameras: [...this.runtimes.entries()].map(([id, rt]) => ({
        id, state: rt.ingest.state, fps: rt.ingest.fps, resolution: rt.ingest.info ? `${rt.ingest.info.width}x${rt.ingest.info.height}` : null,
        codec: rt.ingest.info?.codec ?? null, audio_track_present: rt.ingest.info?.hasAudio ?? null, audio_active: rt.ingest.audioActive,
        restarts: rt.ingest.restarts, last_frame_age_sec: rt.ingest.lastFrameAt ? Math.round((Date.now() - rt.ingest.lastFrameAt) / 100) / 10 : null,
        last_error: rt.ingest.lastError || null, persons_now: rt.persons, quality: rt.lastMetrics,
        audio_baseline_dbfs: rt.audio.baselineDb !== undefined && rt.ingest.audioActive ? Math.round(rt.audio.baselineDb) : null,
      })),
    };
  }
}
