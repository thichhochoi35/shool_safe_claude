/** Gửi thật ra ngoài: còi & kênh thứ hai (webhook), heartbeat ngoài trường (SYS-04), sao lưu mã hóa (SYS-06). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pushTo, type PushSend } from './push.ts';
import type { AppStore } from './store.ts';
import type { NotificationAttempt } from '../shared/types.ts';

export interface OutboundConfig {
  sirenUrl?: string; secondUrl?: string; heartbeatUrl?: string; token?: string; schoolCode?: string; push?: PushSend;
}

async function post(url: string, body: unknown, cfg: OutboundConfig, key?: string): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export class Outbound {
  private seen = new Set<string>();
  private tries = new Map<string, number>();
  private busy = new Set<string>();

  constructor(private store: AppStore, private cfg: OutboundConfig) {
    // Bản ghi cũ không gửi lại; bản còn QUEUED (tắt máy giữa chừng) thì gửi tiếp.
    for (const a of store.notificationAttempts) if (a.status !== 'QUEUED') this.seen.add(a.id);
  }

  async flush(): Promise<void> {
    await Promise.all(this.store.notificationAttempts.filter((a) => !this.seen.has(a.id)).map((a) => this.deliver(a)));
  }

  private async deliver(a: NotificationAttempt): Promise<void> {
    if (this.busy.has(a.id)) return;
    if (a.channel === 'IN_APP' || a.channel === 'DASHBOARD_ONLY') { this.seen.add(a.id); return; }
    const url = a.channel === 'LOCAL_SIREN' ? this.cfg.sirenUrl : a.channel === 'SECOND_CHANNEL' ? this.cfg.secondUrl : undefined;
    const isPush = a.channel === 'WEB_PUSH' && !!this.cfg.push;
    if (!url && !isPush) return this.finish(a, 'FAILED', 'CHƯA GỬI: kênh chưa được cấu hình');
    this.busy.add(a.id);
    a.status = 'QUEUED';
    const alert = this.store.alerts.find((x) => x.id === a.alert_id);
    try {
      // Không gửi tên, hình, âm thanh ra ngoài (TC-PRV-06)
      if (isPush) {
        // Người nhận ghi theo tên; không khớp tên nào thì gửi mọi thiết bị đã đăng ký (thà báo thừa còn hơn sót)
        const ids = this.store.users.filter((u) => a.recipient.includes(u.full_name)).map((u) => u.id);
        const n = await pushTo(this.store, this.cfg.push!, ids.length ? ids : null, {
          title: `SchoolWatch: cảnh báo Mức ${alert?.level}${alert?.is_drill ? ' (DIỄN TẬP)' : ''}`,
          body: `Mã ${a.alert_id} · ${this.store.zones?.find((z) => z.id === alert?.zone_id)?.name ?? alert?.zone_id} · ${a.created_at}. Đăng nhập để xem.`,
          tag: a.alert_id, level: alert?.level, silent: alert?.level === 3,
        });
        return this.finish(a, 'SENT', `dịch vụ push nhận cho ${n} thiết bị (chưa chắc đã hiển thị)`);
      }
      await post(url!, { alert_id: a.alert_id, channel: a.channel, level: alert?.level, is_drill: alert?.is_drill, at: a.created_at }, this.cfg, a.id);
      this.finish(a, 'SENT', 'đã gửi, đầu nhận xác nhận');
    } catch (e) {
      const n = (this.tries.get(a.id) ?? 0) + 1;
      this.tries.set(a.id, n);
      if (n >= 5) this.finish(a, 'FAILED', `GỬI THẤT BẠI sau ${n} lần: ${(e as Error).message}`);
    } finally {
      this.busy.delete(a.id);
    }
  }

  private finish(a: NotificationAttempt, status: 'SENT' | 'FAILED', note: string): void {
    a.status = status;
    a.note = `${a.note} | ${note}`;
    this.seen.add(a.id);
    if (status === 'FAILED') console.error(`[outbound] ${a.channel} ${a.alert_id}: ${note}`);
  }

  async heartbeat(): Promise<void> {
    if (!this.cfg.heartbeatUrl) return;
    const degraded = this.store.cameras.some((c) => c.state !== 'ONLINE') || this.store.components.some((c) => c.status !== 'MONITORED');
    await post(this.cfg.heartbeatUrl, { school_code: this.cfg.schoolCode, status: degraded ? 'DEGRADED' : 'MONITORED', at: new Date().toISOString() }, this.cfg);
  }

  start(): void {
    const run = (f: () => Promise<void>, ms: number) =>
      setInterval(() => void f().catch((e) => console.error('[outbound]', (e as Error).message)), ms).unref();
    run(() => this.flush(), 1000);
    run(() => this.heartbeat(), 60_000);
  }
}

const keyOf = (secret: string, salt: Buffer) => crypto.scryptSync(secret, salt, 32);

/** AES-256-GCM. Định dạng: salt(16) | iv(12) | tag(16) | dữ liệu. Không gồm tệp clip bằng chứng. */
export function backup(stateFile: string, dir: string, secret: string, keep = 14): string {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(secret, salt), iv);
  const data = Buffer.concat([c.update(fs.readFileSync(stateFile)), c.final()]);
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `state-${new Date().toISOString().replace(/[:.]/g, '-')}.enc`);
  fs.writeFileSync(out, Buffer.concat([salt, iv, c.getAuthTag(), data]), { mode: 0o600 });
  for (const f of fs.readdirSync(dir).filter((n) => /^state-.*\.enc$/.test(n)).sort().slice(0, -keep)) fs.rmSync(path.join(dir, f));
  return out;
}

export function restore(file: string, secret: string, target: string): void {
  const b = fs.readFileSync(file);
  const d = crypto.createDecipheriv('aes-256-gcm', keyOf(secret, b.subarray(0, 16)), b.subarray(16, 28));
  d.setAuthTag(b.subarray(28, 44));
  fs.writeFileSync(target, Buffer.concat([d.update(b.subarray(44)), d.final()]), { mode: 0o600, flag: 'wx' });
}
