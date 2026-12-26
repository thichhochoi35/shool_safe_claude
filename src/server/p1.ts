/** P1: REP-02, 04, 05, 06, 09, 10; CASE-10, 11; VER-11. Luôn loại diễn tập. */
import type { Express, Request, Response, RequestHandler } from 'express';
import type { AppStore } from './store.ts';

const spread = (xs: number[]) => {
  const s = xs.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const at = (q: number) => (s.length ? s[Math.max(0, Math.ceil(q * s.length) - 1)] : null);
  return { samples: s.length, median_sec: at(0.5), p95_sec: at(0.95) };
};
const countBy = <T>(xs: T[], key: (x: T) => string) =>
  xs.reduce<Record<string, number>>((m, x) => ({ ...m, [key(x)]: (m[key(x)] ?? 0) + 1 }), {});
const sec = (a?: string | null, b?: string | null) => (a && b ? (Date.parse(b) - Date.parse(a)) / 1000 : NaN);

export function extendedStats(store: AppStore, from: number, to: number) {
  const inRange = (iso: string) => Date.parse(iso) >= from && Date.parse(iso) <= to;
  const alerts = store.alerts.filter((a) => a.kind === 'SAFETY' && !a.is_drill && inRange(a.created_at));
  const cases = store.cases.filter((c) => inRange(c.created_at));
  return {
    by_day: countBy(alerts, (a) => a.created_at.slice(0, 10)),
    verification: countBy(alerts, (a) => a.verify_result ?? 'CHUA_XAC_MINH'),
    case_states: countBy(cases, (c) => c.state),
    time_to_ack: spread(alerts.map((a) => sec(a.created_at, a.acknowledged_at))),
    time_to_verify: spread(alerts.map((a) => sec(a.acknowledged_at, a.verifications?.[0]?.created_at))),
    time_to_close_case: spread(cases.filter((c) => c.state === 'CLOSED').map((c) => sec(c.created_at, c.updated_at))),
    operations: store.incidents
      .filter((i) => inRange(i.detected_at))
      .map((i) => ({ component: i.component_id, title: i.title, from: i.detected_at, to: i.resolved_at })),
  };
}

/** Chặn chèn công thức khi mở bằng Excel */
export const csvCell = (v: unknown) => {
  const s = String(v ?? '');
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
};

function sendCsv(res: Response, name: string, rows: unknown[][]) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '_')}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send('\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n'));
}

type Guards = { auth: RequestHandler; permit: (p: any) => RequestHandler; feature: (c: any) => RequestHandler };

export function registerP1(app: Express, store: AppStore, g: Guards) {
  app.get('/api/v1/exports/report.csv', g.auth, g.permit('reports:read'), g.feature('REP-10'), (req: Request, res: Response) => {
    const from = req.query.from ? Date.parse(String(req.query.from)) : Date.now() - 7 * 86400_000;
    const to = req.query.to ? Date.parse(String(req.query.to)) : Date.now();
    if (!(from <= to)) return void res.status(400).json({ code: 'INVALID_TIME_RANGE', message: 'Khoảng thời gian không hợp lệ.' });
    const s = extendedStats(store, from, to);
    const rows: unknown[][] = [['Từ', new Date(from).toISOString()], ['Đến', new Date(to).toISOString()], ['Phạm vi', 'Không gồm diễn tập'], [], ['Mục', 'Khóa', 'Giá trị']];
    for (const [section, value] of Object.entries(s)) {
      if (Array.isArray(value)) value.forEach((o) => rows.push([section, o.title, `${o.from} → ${o.to ?? 'chưa khắc phục'}`]));
      else for (const [k, v] of Object.entries(value)) rows.push([section, k, v]);
    }
    sendCsv(res, 'bao-cao', rows);
  });

  app.get('/api/v1/exports/cases/:id.csv', g.auth, g.permit('cases:read'), g.feature('CASE-10'), (req: Request, res: Response) => {
    const c = store.cases.find((x) => x.id === req.params.id);
    if (!c) return void res.status(404).json({ code: 'NOT_FOUND', message: 'Không tìm thấy vụ việc.' });
    sendCsv(res, c.id, [['Mã', c.id], ['Tiêu đề', c.title], ['Trạng thái', c.state], ['Kết quả', c.final_outcome], [], ['Diễn biến'],
      ...c.entries.map((e) => Object.values(e))]);
  });

  app.get('/api/v1/exports/verifications/:id.csv', g.auth, g.permit('cases:read'), g.feature('VER-11'), (req: Request, res: Response) => {
    const a = store.alerts.find((x) => x.id === req.params.id);
    if (!a) return void res.status(404).json({ code: 'NOT_FOUND', message: 'Không tìm thấy cảnh báo.' });
    sendCsv(res, `bien-ban-${a.id}`, [['Cảnh báo', a.id], ['Mức', a.level], ['Giải thích', a.explanation_vi], [],
      ['Thời điểm', 'Người xác minh', 'Kết quả', 'Mã lý do', 'Ghi chú'],
      ...(a.verifications ?? []).map((v) => [v.created_at, v.verifier_name, v.verify_result, v.reason_code, v.note])]);
  });
}
