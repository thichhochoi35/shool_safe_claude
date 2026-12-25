import { describe, it, expect } from 'vitest';
import { Outbound } from '../src/server/outbound.ts';

const make = () => ({
  users: [{ id: 'u1', full_name: 'An' }, { id: 'u2', full_name: 'Bình' }],
  alerts: [{ id: 'a1', level: 2, zone_id: 'z1' }],
  pushSubscriptions: ['u1', 'u2'].map((u) => ({ id: u, user_id: u, endpoint: `https://p/${u}`, keys: { p256dh: 'k', auth: 'a' } })),
  notificationAttempts: [] as any[],
}) as any;
const attempt = { id: 'n1', alert_id: 'a1', channel: 'WEB_PUSH', recipient: 'An', status: 'SENT', note: '', created_at: 't' };

describe('Web Push', () => {
  it('chỉ gửi người được nêu tên, nội dung không có tên', async () => {
    const store = make(), sent: string[] = [];
    const out = new Outbound(store, { push: async (s, p) => void sent.push(s.endpoint + p) });
    store.notificationAttempts.push({ ...attempt });
    await out.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('https://p/u1');
    expect(sent[0]).not.toContain('"An"');
    expect(store.notificationAttempts[0].status).toBe('SENT');
  });
  it('đăng ký hết hạn bị xóa và không ghi SENT', async () => {
    const store = make();
    const out = new Outbound(store, { push: async () => { throw { statusCode: 410 }; } });
    store.notificationAttempts.push({ ...attempt });
    await out.flush();
    expect(store.pushSubscriptions.map((s: any) => s.id)).toEqual(['u2']);
    expect(store.notificationAttempts[0].status).toBe('QUEUED');
  });
});
