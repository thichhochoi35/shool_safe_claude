/**
 * Lưu trạng thái ra đĩa (JSON, ghi nguyên tử) để khởi động lại không mất người dùng, cảnh báo, vụ việc, nhật ký.
 * LƯU Ý: đây là lớp bền vững tối thiểu cho demo/pilot nhỏ, KHÔNG thay thế PostgreSQL theo Đặc tả 3.3 (C16).
 * Phiên đăng nhập, bộ đếm khóa tài khoản và khóa ký liên kết tải KHÔNG được lưu (buộc đăng nhập lại sau khởi động).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AppStore } from './store.ts';

const FIELDS = [
  'users', 'zones', 'cameras', 'components', 'rules', 'keywords', 'signalModes', 'signalModeSince', 'riskParams', 'ruleSetPatch',
  'escalationPolicy', 'retentionPolicy', 'alerts', 'events', 'evidence', 'cases', 'approvals', 'dutyShifts', 'handovers', 'drills',
  'labelingQueue', 'missedReports', 'incidents', 'notificationAttempts', 'outbox', 'evidenceAccessLogs', 'auditLog',
  'pushSubscriptions', 'cameraHistory',
] as const;

export class Persistence {
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;
  readonly file: string;
  constructor(public dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'state.json');
  }

  /** @returns true nếu đã nạp được trạng thái cũ */
  load(store: AppStore): boolean {
    for (const f of [this.file, `${this.file}.bak`]) {
      try {
        if (!fs.existsSync(f)) continue;
        const data = JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>;
        const target = store as unknown as Record<string, unknown>;
        for (const k of FIELDS) if (data[k] !== undefined) target[k] = data[k];
        return true;
      } catch (e) {
        console.error(`Không đọc được ${f}:`, (e as Error).message);
      }
    }
    return false;
  }

  save(store: AppStore): void {
    const out: Record<string, unknown> = { saved_at: new Date().toISOString(), version: 1 };
    const src = store as unknown as Record<string, unknown>;
    for (const k of FIELDS) out[k] = src[k];
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    if (fs.existsSync(this.file)) fs.copyFileSync(this.file, `${this.file}.bak`);
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }

  markDirty(): void { this.dirty = true; }

  start(store: AppStore, intervalMs = 5000): void {
    this.timer = setInterval(() => {
      try { this.save(store); } catch (e) { console.error('Lưu trạng thái thất bại:', (e as Error).message); }
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(store: AppStore): void {
    if (this.timer) clearInterval(this.timer);
    try { this.save(store); } catch { /* bỏ qua khi tắt */ }
  }
}
