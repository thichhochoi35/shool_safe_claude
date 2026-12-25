/** Web Push thật (NOT-01). Nội dung không chứa tên, hình, âm thanh. */
import webpush from 'web-push';
import type { AppStore } from './store.ts';

export type PushSend = (sub: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string) => Promise<unknown>;

export function vapidSender(env = process.env): PushSend | undefined {
  const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: subject } = env;
  if (!publicKey || !privateKey || !subject) return undefined;
  return (sub, payload) =>
    webpush.sendNotification(sub, payload, { vapidDetails: { subject, publicKey, privateKey }, TTL: 300, urgency: 'high', timeout: 4000 });
}

/** Gửi tới các thiết bị của người nhận; trả số thiết bị mà dịch vụ push đã nhận. Ném lỗi nếu không gửi được cái nào. */
export async function pushTo(store: AppStore, send: PushSend, userIds: string[] | null, payload: object): Promise<number> {
  const subs = store.pushSubscriptions.filter((s) => s.keys && (!userIds || userIds.includes(s.user_id)));
  if (!subs.length) throw new Error('không có thiết bị đăng ký Web Push');
  const results = await Promise.allSettled(subs.map((s) => send({ endpoint: s.endpoint, keys: s.keys! }, JSON.stringify(payload))));
  // Đăng ký hết hạn (404/410) thì xóa (TC-NOT-05)
  const gone = new Set(subs.filter((_, i) => {
    const r = results[i];
    return r.status === 'rejected' && [404, 410].includes(r.reason?.statusCode);
  }).map((s) => s.id));
  if (gone.size) store.pushSubscriptions = store.pushSubscriptions.filter((s) => !gone.has(s.id));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  if (!ok) throw new Error('dịch vụ push từ chối mọi thiết bị');
  return ok;
}
