// Tải mô hình phát hiện người (YOLOX-nano, Apache-2.0). Chạy: npm run models:download
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const URL_ = 'https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_nano.onnx';
const OUT = path.resolve('models', 'yolox_nano.onnx');
fs.mkdirSync(path.dirname(OUT), { recursive: true });
if (fs.existsSync(OUT) && fs.statSync(OUT).size > 3_000_000) {
  console.log('Đã có', OUT);
  process.exit(0);
}
console.log('Đang tải', URL_);
const res = await fetch(URL_, { redirect: 'follow' });
if (!res.ok) { console.error('Tải thất bại:', res.status); process.exit(1); }
const buf = Buffer.from(await res.arrayBuffer());
if (buf.length < 3_000_000) { console.error('Tệp tải về quá nhỏ, có thể bị lỗi'); process.exit(1); }
fs.writeFileSync(OUT, buf);
console.log('Đã lưu', OUT, buf.length, 'byte, sha256', createHash('sha256').update(buf).digest('hex'));
