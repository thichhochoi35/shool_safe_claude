/**
 * Hình mờ động (tên người xem + thời gian) ghi thẳng vào clip xem/tải (Đặc tả 3.9, EVD-04).
 * Dùng textfile để tránh lỗi escape ký tự tiếng Việt/dấu hai chấm.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/TTF/DejaVuSans.ttf',
  '/Library/Fonts/Arial Unicode.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  'C:/Windows/Fonts/arial.ttf',
  'C:/Windows/Fonts/segoeui.ttf',
];

export function findFont(): string | null {
  const env = process.env.WATERMARK_FONT;
  if (env && fs.existsSync(env)) return env;
  return FONT_CANDIDATES.find((f) => fs.existsSync(f)) ?? null;
}

const ffEscapePath = (p: string) => p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");

/** Ghi hình mờ động vào clip. Trả về false nếu thiếu phông hoặc ffmpeg lỗi. */
export function burnWatermark(src: string, dest: string, text: string, ffmpeg = 'ffmpeg'): Promise<boolean> {
  const font = findFont();
  if (!font) return Promise.resolve(false);
  const textFile = path.join(os.tmpdir(), `sw-wm-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  fs.writeFileSync(textFile, text, 'utf8');
  // vị trí thay đổi theo thời gian để khó che/cắt bỏ
  const vf = `drawtext=fontfile='${ffEscapePath(font)}':textfile='${ffEscapePath(textFile)}':fontsize=h/22:fontcolor=white@0.55:box=1:boxcolor=black@0.35:boxborderw=6:x='mod(t*37\\,max(w-tw\\,1))':y='h*0.12+(h*0.7)*abs(sin(t/9))'`;
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-c:a', 'copy', '-movflags', '+faststart', dest];
  return new Promise((resolve) => {
    const p = spawn(ffmpeg, args, { stdio: 'ignore' });
    const t = setTimeout(() => { p.kill('SIGKILL'); resolve(false); }, 120_000);
    const done = (ok: boolean) => { clearTimeout(t); fs.rmSync(textFile, { force: true }); resolve(ok && fs.existsSync(dest)); };
    p.on('close', (code) => done(code === 0));
    p.on('error', () => done(false));
  });
}
