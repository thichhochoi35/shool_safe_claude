import { describe, it, expect } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Outbound, backup, restore } from '../src/server/outbound.ts';

const attempt = (id: string, channel: string) => ({ id, alert_id: 'a1', channel, status: 'SENT', note: '', created_at: 'now' });
const storeWith = () => ({ notificationAttempts: [] as any[], alerts: [{ id: 'a1', level: 1, is_drill: true, assigned_to: 'Tên Người' }] }) as any;

describe('Outbound', () => {
  it('gửi còi thật, không lộ tên; kênh chưa cấu hình ghi FAILED', async () => {
    let body = '';
    const srv = http.createServer((q, r) => { q.on('data', (d) => (body += d)); q.on('end', () => r.end()); });
    await new Promise<void>((ok) => srv.listen(0, ok));
    const store = storeWith();
    const out = new Outbound(store, { sirenUrl: `http://127.0.0.1:${(srv.address() as any).port}` });
    store.notificationAttempts.push(attempt('1', 'LOCAL_SIREN'), attempt('2', 'SECOND_CHANNEL'));
    await out.flush();
    srv.close();
    expect(store.notificationAttempts.map((a: any) => a.status)).toEqual(['SENT', 'FAILED']);
    expect(body).toContain('"level":1');
    expect(body).not.toContain('Tên Người');
  });

  it('đầu nhận lỗi: giữ QUEUED, thử lại, sau 5 lần thì FAILED', async () => {
    const store = storeWith();
    const out = new Outbound(store, { sirenUrl: 'http://127.0.0.1:1' });
    store.notificationAttempts.push(attempt('1', 'LOCAL_SIREN'));
    await out.flush();
    expect(store.notificationAttempts[0].status).toBe('QUEUED');
    for (let i = 0; i < 4; i++) await out.flush();
    expect(store.notificationAttempts[0].status).toBe('FAILED');
  });

  it('sao lưu mã hóa và khôi phục; sai khóa thì từ chối', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
    const src = path.join(d, 'state.json');
    fs.writeFileSync(src, '{"bi_mat":1}');
    const f = backup(src, path.join(d, 'out'), 'khoa');
    expect(fs.readFileSync(f).includes('bi_mat')).toBe(false);
    restore(f, 'khoa', path.join(d, 'r.json'));
    expect(fs.readFileSync(path.join(d, 'r.json'), 'utf8')).toBe('{"bi_mat":1}');
    expect(() => restore(f, 'sai', path.join(d, 'r2.json'))).toThrow();
  });
});
