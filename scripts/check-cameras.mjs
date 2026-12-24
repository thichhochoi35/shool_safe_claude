// Kiểm tra trước khi demo: ffmpeg, mô hình, cấu hình, và từng camera IP (RTSP). Chạy: npm run demo:check
// Không in mật khẩu camera ra màn hình.
import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

let failed = 0;
const ok = (m) => console.log(`  [ĐẠT]   ${m}`);
const bad = (m) => { failed += 1; console.log(`  [LỖI]   ${m}`); };
const warn = (m) => console.log(`  [LƯU Ý] ${m}`);
const redact = (s) => String(s).replace(/\/\/[^/@\s]+@/g, '//***@');
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');

console.log('1) Công cụ');
const v = spawnSync(ffmpeg, ['-version'], { encoding: 'utf8' });
if (v.status === 0) ok(v.stdout.split('\n')[0]); else bad('Không chạy được ffmpeg. Cài ffmpeg và thêm vào PATH (Windows: winget install Gyan.FFmpeg).');
const major = Number(process.versions.node.split('.')[0]);
if (major >= 20) ok(`Node.js ${process.versions.node}`); else bad(`Cần Node.js 20 trở lên (đang ${process.versions.node}).`);

console.log('2) Mô hình phát hiện người');
const model = path.resolve(process.env.EDGE_MODEL || 'models/yolox_nano.onnx');
if (fs.existsSync(model) && fs.statSync(model).size > 3_000_000) ok(`${model} (YOLOX-nano, Apache-2.0)`);
else bad('Chưa có mô hình. Chạy: npm run models:download');

console.log('3) Biến môi trường');
for (const [k, need] of [['SCHOOLWATCH_ENV', 'STAGING'], ['EDGE_ENABLED', 'true']]) {
  if (process.env[k] === need) ok(`${k}=${need}`); else bad(`Đặt ${k}=${need} trong tệp .env`);
}
const pw = process.env.ADMIN_BOOT_PASSWORD || '';
if (pw.length >= 10 && /[A-Za-z]/.test(pw) && /\d/.test(pw)) ok('ADMIN_BOOT_PASSWORD đạt chính sách (>= 10 ký tự, có chữ và số)');
else bad('Đặt ADMIN_BOOT_PASSWORD (>= 10 ký tự, có chữ và số): mật khẩu tài khoản quản trị kythuat@truonghoc.vn');
if (process.env.COOKIE_SECURE === 'false') warn('COOKIE_SECURE=false: chỉ dùng khi demo qua HTTP trong mạng LAN; vận hành thật phải dùng HTTPS.');

console.log('4) Cấu hình camera');
const cfgPath = path.resolve(process.env.EDGE_CONFIG || 'config/cameras.json');
if (!fs.existsSync(cfgPath)) { bad(`Chưa có ${cfgPath}. Sao chép config/cameras.example.json thành config/cameras.json và sửa IP.`); process.exit(1); }
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
ok(`${cfg.cameras.length} camera, ${(cfg.zones || []).length} khu vực`);
if (cfg.cameras.length !== 2) warn('Kế hoạch Giai đoạn 0 dùng 2 camera.');
const secPath = path.resolve(process.env.EDGE_SECRETS || 'secrets/cameras.json');
const secrets = fs.existsSync(secPath) ? JSON.parse(fs.readFileSync(secPath, 'utf8')) : {};
const envKey = (id, p) => `CAMERA_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${p}`;

console.log('5) Kết nối từng camera (RTSP/TCP)');
for (const c of cfg.cameras) {
  const u = new URL(c.rtsp_url);
  if (u.username || u.password) { bad(`${c.id}: không để tài khoản/mật khẩu trong rtsp_url; dùng secrets/cameras.json hoặc biến môi trường`); continue; }
  const user = process.env[envKey(c.id, 'USER')] || secrets[c.id]?.username;
  const pass = process.env[envKey(c.id, 'PASS')] || secrets[c.id]?.password;
  if (!user) warn(`${c.id}: chưa có tài khoản camera (secrets/cameras.json hoặc ${envKey(c.id, 'USER')}) — thử không xác thực`);
  if (user) { u.username = encodeURIComponent(user); u.password = encodeURIComponent(pass ?? ''); }
  const url = u.toString();
  const t0 = Date.now();
  const p = spawnSync(ffprobe, ['-v', 'error', '-rtsp_transport', 'tcp', '-timeout', '8000000', '-show_entries', 'stream=codec_type,codec_name,width,height,avg_frame_rate', '-of', 'json', url], { encoding: 'utf8', timeout: 20000 });
  if (p.status !== 0) {
    const why = /401|Unauthorized/i.test(p.stderr) ? 'sai tài khoản/mật khẩu camera (Tapo: tạo "Camera Account" trong ứng dụng Tapo)'
      : /refused|timed out|Connection|No route|unreachable/i.test(p.stderr) ? 'không kết nối được (kiểm tra IP, Wi-Fi, cổng 554, tường lửa)'
      : redact(p.stderr).trim().slice(0, 160);
    bad(`${c.id} (${redact(c.rtsp_url)}): ${why}`);
    continue;
  }
  const streams = JSON.parse(p.stdout).streams || [];
  const vs = streams.find((s) => s.codec_type === 'video');
  const as = streams.find((s) => s.codec_type === 'audio');
  ok(`${c.id}: ${vs?.width}x${vs?.height} ${vs?.codec_name} ${vs?.avg_frame_rate}; âm thanh: ${as ? as.codec_name : 'KHÔNG CÓ'} (${Date.now() - t0} ms)`);
  if (vs && vs.width > 1280) warn(`${c.id}: luồng độ phân giải cao (${vs.width}px) tốn CPU; với Tapo nên dùng /stream2 cho demo.`);
  const zone = (cfg.zones || []).find((z) => z.id === c.zone_id);
  if (zone?.audio_approved && !as) warn(`${c.id}: khu vực được duyệt thu âm nhưng camera không có track âm thanh (bật micro trong ứng dụng Tapo).`);
  const read = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-stats', '-rtsp_transport', 'tcp', '-timeout', '8000000', '-i', url, '-t', '4', '-map', '0:v:0', '-f', 'null', '-'], { encoding: 'utf8', timeout: 25000 });
  const frames = [...String(read.stderr).matchAll(/frame=\s*(\d+)/g)].pop();
  if (read.status === 0 && frames && Number(frames[1]) >= 20) ok(`${c.id}: đọc ổn định ${frames[1]} khung trong 4 giây`);
  else bad(`${c.id}: luồng không ổn định (${frames ? frames[1] : 0} khung/4 giây). Với Wi-Fi 2.4 GHz nên chuyển camera có dây PoE nếu mất gói > 1% (Đặc tả 2.4).`);
}
console.log(failed ? `\nCÒN ${failed} LỖI cần xử lý trước khi demo.` : '\nSẴN SÀNG: chạy npm run build && npm run demo');
process.exit(failed ? 1 : 0);
