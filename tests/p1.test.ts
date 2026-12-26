import { describe, it, expect } from 'vitest';
import { extendedStats, csvCell } from '../src/server/p1.ts';

describe('Báo cáo P1', () => {
  it('loại diễn tập và tính thời gian tiếp nhận', () => {
    const base = { kind: 'SAFETY', created_at: '2026-12-01T08:00:00+07:00', acknowledged_at: '2026-12-01T08:00:10+07:00', verify_result: null };
    const s = extendedStats({ alerts: [base, { ...base, is_drill: true }], cases: [], incidents: [] } as any, 0, Date.parse('2027-01-01'));
    expect(s.by_day).toEqual({ '2026-12-01': 1 });
    expect(s.time_to_ack).toEqual({ samples: 1, median_sec: 10, p95_sec: 10 });
  });
  it('chặn chèn công thức CSV', () => expect(csvCell('=1+1')).toBe(`"'=1+1"`));
});
