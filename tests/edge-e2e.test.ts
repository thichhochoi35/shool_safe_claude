/**
 * Đầu–cuối với camera GIẢ LẬP (tệp video đi qua đúng mã Ingest dùng cho RTSP):
 * Ingest → trạng thái camera → xem trực tiếp MJPEG → diễn tập → clip bằng chứng thật (SHA-256) → hình mờ → vùng che đổi có hiệu lực.
 * Cần ffmpeg. Chạy nặng trên máy 1 CPU (~2 phút).
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../src/server/app.ts';
import { EdgeManager } from '../src/server/edge/manager.ts';
import { Persistence } from '../src/server/persist.ts';
import { AppStore, hashPassword } from '../src/server/store.ts';
import { findFont } from '../src/server/edge/watermark.ts';
import type { RoleCode } from '../src/shared/types.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-e2e-'));
const PW = 'Kiem#Thu2026Ok';
const closers: Array<() => void> = [];
afterAll(() => { for (const c of closers) try { c(); } catch { /* ignore */ } fs.rmSync(tmp, { recursive: true, force: true }); });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | Promise<T>, ms: number, what: string): Promise<NonNullable<T>> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() - t0 > ms) throw new Error('Hết thời gian chờ: ' + what);
    await sleep(500);
  }
}

describe.skipIf(!hasFfmpeg)('Edge đầu–cuối (2 camera giả lập)', () => {
  it('chuỗi trọn vẹn', async () => {
    // 2 nguồn: cam-01 có âm thanh (khu vực duyệt thu âm), cam-02 không duyệt thu âm
    const src1 = path.join(tmp, 'c1.mp4'), src2 = path.join(tmp, 'c2.mp4');
    for (const f of [src1, src2]) {
      expect(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=16000', '-t', '10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f]).status).toBe(0);
    }
    const cfgPath = path.join(tmp, 'cameras.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      zones: [
        { id: 'zone-a', name: 'Sân trường', audio_approved: true },
        { id: 'zone-b', name: 'Hành lang', audio_approved: false },
      ],
      cameras: [
        { id: 'cam-01', name: 'CAM-01 Sân', zone_id: 'zone-a', rtsp_url: src1 },
        { id: 'cam-02', name: 'CAM-02 Hành lang', zone_id: 'zone-b', rtsp_url: src2 },
      ],
    }));
    const featFile = path.join(tmp, 'feature-status.json');
    fs.copyFileSync(path.resolve('feature-status.json'), featFile);
    const store = new AppStore(featFile);
    for (const f of store.featureStatus.features) f.status = 'LIVE';
    store.featureStatus.environment = 'STAGING';
    const hash = hashPassword(PW);
    const roles: RoleCode[] = ['R1', 'R2', 'R3', 'R4', 'R5'];
    store.users = roles.map((r) => ({ id: `u-${r.toLowerCase()}`, email: `${r.toLowerCase()}@t.vn`, full_name: `Người dùng ${r}`, role: r, active: true, mfa_enabled: false, session_version: 1, created_at: new Date().toISOString(), password_hash: hash }));

    const edge = new EdgeManager(store, {
      dataDir: path.join(tmp, 'data'), configPath: cfgPath, modelPath: path.resolve('models/yolox_nano.onnx'),
      allowFileSources: true, detectFps: 2, ingestOverrides: { liveWidth: 320, segmentWidth: 320, offlineAfterSec: 3, stallSec: 6 },
    });
    await edge.start();
    closers.push(() => edge.stop());
    const app = createApiApp(store, { scheduler: false, edge });
    const server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    closers.push(() => server.close());
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const cookies: Record<string, string> = {};
    const api = async (role: RoleCode, method: string, url: string, body?: unknown) => {
      const h: Record<string, string> = { 'Content-Type': 'application/json', 'X-Requested-With': 'SchoolWatch-UI', Cookie: cookies[role] || '' };
      if (method !== 'GET') h['Idempotency-Key'] = crypto.randomUUID();
      const res = await fetch(base + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
      const ct = res.headers.get('content-type') || '';
      const data = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
      return { status: res.status, data, ct };
    };
    for (const r of roles) {
      const res = await fetch(base + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'SchoolWatch-UI' }, body: JSON.stringify({ email: `${r.toLowerCase()}@t.vn`, password: PW }) });
      cookies[r] = (res.headers.get('set-cookie') || '').split(';')[0];
    }

    // 1) Camera lên ONLINE, khu vực MONITORED/PARTIAL, AI báo đang chạy (mô hình đã nạp)
    await until(() => store.cameras.every((c) => c.state === 'ONLINE'), 60_000, 'camera ONLINE');
    expect(edge.detector).not.toBeNull();
    store.registerHeartbeat('c06', 'MONITORED');
    const dash = (await api('R4', 'GET', '/api/v1/dashboard/summary')).data as Record<string, any>;
    expect(['MONITORED', 'PARTIAL']).toContain(dash.monitoring_status);
    expect(store.zones.find((z) => z.id === 'zone-a')!.state).toMatch(/MONITORED|PARTIAL/);
    // chất lượng hình thật được đo (không còn hằng số 80/85)
    await until(() => store.cameras[0].brightness > 0 && store.cameras[0].fps > 0, 20_000, 'chỉ số chất lượng');
    // cam-02: khu vực chưa duyệt thu âm → không có audio
    expect(edge.getIngest('cam-02')!.audioActive).toBe(false);
    expect(edge.getIngest('cam-01')!.audioActive).toBe(true);

    // 2) Xem trực tiếp: giao diện nhận đường dẫn MJPEG; luồng trả JPEG thật
    const live = (await api('R4', 'GET', '/api/v1/cameras/cam-01/live-session')).data as Record<string, any>;
    expect(live.preview_image).toBe('/api/v1/cameras/cam-01/live.mjpeg');
    expect(live.live_source).toBe('REAL_CAMERA');
    const firstChunk = await new Promise<Buffer>((resolve, reject) => {
      const rq = http.get(base + live.preview_image, { headers: { Cookie: cookies.R4 } }, (res) => {
        expect(res.statusCode).toBe(200);
        expect(String(res.headers['content-type'])).toContain('multipart/x-mixed-replace');
        let acc = Buffer.alloc(0);
        res.on('data', (d: Buffer) => {
          acc = Buffer.concat([acc, d]);
          if (acc.indexOf(Buffer.from([0xff, 0xd9])) > 0) { resolve(acc); rq.destroy(); } // đã đủ một ảnh JPEG
        });
      });
      rq.on('error', (e) => { if (!rq.destroyed) reject(e); });
    });
    expect(firstChunk.toString('latin1', 0, 40)).toContain('--frame');
    expect(firstChunk.indexOf(Buffer.from([0xff, 0xd8]))).toBeGreaterThan(0);
    // không đăng nhập thì không xem được
    expect((await fetch(base + '/api/v1/cameras/cam-01/live.mjpeg')).status).toBe(401);

    // 3) Diễn tập Mức 1 trên camera thật: có ảnh chụp ngay, clip thật sau ~25 giây, SHA-256 vào nhật ký
    await sleep(2500); // để bộ đệm vòng có đoạn video
    const drill = await api('R4', 'POST', '/api/v1/drills', { title: 'Diễn tập camera thật', camera_id: 'cam-01', target_level: 1 });
    expect(drill.status).toBe(201);
    const evdId = (drill.data as any).event.evidence_id as string;
    const evd = store.evidence.find((e) => e.id === evdId)!;
    expect(evd.clip_status).toBe('PENDING');
    expect(evd.snapshot_file && fs.existsSync(evd.snapshot_file)).toBeTruthy();
    expect(evd.preview_image).toBe(`/api/v1/evidence/${evdId}/snapshot.jpg`);
    await until(() => evd.clip_status === 'SEALED' || evd.clip_status === 'FAILED', 60_000, 'niêm phong clip');
    expect(evd.clip_status).toBe('SEALED');
    const fileHash = crypto.createHash('sha256').update(fs.readFileSync(evd.clip_file!)).digest('hex');
    expect(evd.sha256_hash).toBe(fileHash);
    expect(store.auditLog.some((a) => a.action === 'EVIDENCE_CLIP_SEALED' && a.target === evdId)).toBe(true);
    expect(store.verifyAuditChain().valid).toBe(true);
    // Diễn tập Mức 1: audio nằm trong clip (khu vực duyệt thu âm, event không phải SHADOW)
    const pr = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', evd.clip_file!]).stdout.toString();
    expect(pr).toContain('video');
    expect(pr).toContain('audio');

    // 4) Người trực xem bằng chứng: ảnh chụp thật + clip có hình mờ đúng người xem
    const stream = (await api('R4', 'GET', `/api/v1/evidence/${evdId}/stream`)).data as Record<string, any>;
    expect(stream.clip_url).toBe(`/api/v1/evidence/${evdId}/clip.mp4`);
    const snap = await api('R4', 'GET', `/api/v1/evidence/${evdId}/snapshot.jpg`);
    expect(snap.status).toBe(200);
    expect((snap.data as Buffer)[0]).toBe(0xff);
    if (findFont()) {
      const clip = await api('R4', 'GET', `/api/v1/evidence/${evdId}/clip.mp4`);
      expect(clip.status).toBe(200);
      expect(clip.ct).toContain('video/mp4');
      expect((clip.data as Buffer).length).toBeGreaterThan(2000);
      expect((clip.data as Buffer).equals(fs.readFileSync(evd.clip_file!))).toBe(false); // đã ghi hình mờ, khác clip gốc
    }
    expect(store.evidenceAccessLogs.some((l) => l.evidence_id === evdId && l.actor_id === 'u-r4' && l.action === 'VIEW_SNAPSHOT')).toBe(true);
    // R3 không xem được clip của cảnh báo thật
    expect((await api('R3', 'GET', `/api/v1/evidence/${evdId}/snapshot.jpg`)).status).toBe(403);

    // 5) Đổi vùng che (hai người duyệt) → Ingest khởi động lại và vùng che có hiệu lực trên luồng xem
    const ing = edge.getIngest('cam-01')!;
    const spawnsBefore = ing.spawns;
    const prop = await api('R1', 'PUT', '/api/v1/cameras/cam-01/privacy-masks', { privacy_masks: [{ id: 'pm-1', label: 'Cửa sổ', x: 0, y: 0, w: 100, h: 100 }] });
    expect(prop.status).toBe(202);
    const dec = await api('R2', 'POST', `/api/v1/approvals/${(prop.data as any).approval.id}/decision`, { approved: true });
    expect(dec.status).toBe(200);
    await until(() => ing.state === 'ONLINE' && ing.spawns > spawnsBefore && ing.latestJpeg(), 60_000, 'Ingest khởi động lại với vùng che mới');
    await sleep(2500);
    const masked = (await api('R4', 'GET', '/api/v1/cameras/cam-01/snapshot.jpg')).data as Buffer;
    const raw = spawnSync('ffmpeg', ['-v', 'error', '-f', 'mjpeg', '-i', 'pipe:0', '-vf', 'scale=32:18,format=gray', '-f', 'rawvideo', 'pipe:1'], { input: masked }).stdout;
    const mean = raw.reduce((a, b) => a + b, 0) / raw.length;
    expect(mean).toBeLessThan(10); // che 100% khung hình → toàn đen

    // 6) Mất nguồn: camera OFFLINE, khu vực Mất khả năng giám sát, cảnh báo kỹ thuật (đường dẫn nguồn bị xóa)
    fs.rmSync(src2);
    edge.getIngest('cam-02')!.reconfigure({}); // buộc kết nối lại; nguồn đã mất
    await until(() => store.cameras.find((c) => c.id === 'cam-02')!.state === 'OFFLINE', 40_000, 'cam-02 OFFLINE');
    expect(store.alerts.some((a) => a.kind === 'TECHNICAL' && a.rule_id === 'CAM-OFFLINE' && a.camera_id === 'cam-02' && a.state !== 'CLOSED')).toBe(true);
    expect(store.zones.find((z) => z.id === 'zone-b')!.state).toBe('NOT_MONITORED');
    const live2 = await api('R4', 'GET', '/api/v1/cameras/cam-02/live-session');
    expect(live2.status).toBe(409);

    // 7) Lưu bền vững: khởi động lại vẫn còn bằng chứng, nhật ký, cảnh báo
    const persist = new Persistence(path.join(tmp, 'persist'));
    persist.save(store);
    const fresh = new AppStore(featFile);
    expect(persist.load(fresh)).toBe(true);
    expect(fresh.evidence.some((e) => e.id === evdId && e.sha256_hash === fileHash)).toBe(true);
    expect(fresh.users.length).toBe(5);
    expect(fresh.verifyAuditChain().valid).toBe(true);
  }, 300_000);
});
