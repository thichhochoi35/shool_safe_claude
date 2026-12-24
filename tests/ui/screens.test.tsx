// @vitest-environment jsdom
/**
 * Kiểm thử render các màn hình giao diện đã chỉnh (jsdom, apiClient giả lập):
 * gán nhãn, chỉ số chất lượng "chưa đủ dữ liệu", UPS chưa kết nối, trạng thái quản trị không tự chứng nhận.
 * Đây KHÔNG thay thế kiểm thử trên trình duyệt/thiết bị thật.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ code: string; method: string; path: string; body?: unknown }> = [];
let responses: Record<string, unknown> = {};
vi.mock('../../src/client/apiClient.ts', () => ({
  apiClient: {
    callForFeature: vi.fn(async (code: string, method: string, path: string, body?: unknown) => {
      calls.push({ code, method, path, body });
      const key = `${method} ${path}`;
      if (!(key in responses)) throw new Error(`không có phản hồi giả cho ${key}`);
      return responses[key];
    }),
    getFeatureState: vi.fn(() => ({ usable: true, useMock: false, status: 'LIVE' })),
  },
}));

import { DatasetsAndReplayScreen, LabelingScreens, SystemOpsScreens } from '../../src/client/screens/AiAndAdminScreens.tsx';
import { FeatureRegistryAndGovernanceScreen } from '../../src/client/screens/ProjectGovernanceScreens.tsx';

afterEach(() => { cleanup(); calls.length = 0; responses = {}; });
const toast = vi.fn();

describe('UI: gán nhãn (LBL-02)', () => {
  const item = { id: 'lbl-1', event_id: 'evt-1', camera_id: 'cam-01', zone_id: 'z', dataset_split: 'DEV', predicted_signals: ['VID-05'], predicted_level: 3, label_a: null, label_b: null, created_at: 'x' };
  it('nhãn Sai bắt buộc chọn mã lý do; nhãn Đúng gửi loại tín hiệu đã dự đoán; không điền VID-08/12 giây', async () => {
    responses = { 'GET /labeling/queue': { items: [item] }, 'POST /labeling/events/lbl-1': { item } };
    render(<LabelingScreens mode="queue" onToast={toast} refreshTrigger={0} currentUser={{ id: "u", role: "R3", full_name: "Thử" } as never} onNavigate={() => undefined} />);
    await screen.findByText('Sai');
    fireEvent.click(screen.getByText('Sai'));
    expect(toast).toHaveBeenCalledWith('Chọn mã lý do (Phụ lục A) cho nhãn Sai', true);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    fireEvent.click(screen.getByText('Đúng'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({ label: 'CORRECT', signal: 'VID-05' });
    fireEvent.click(screen.getByText('Không rõ'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST').length).toBe(2));
    expect(calls.filter((c) => c.method === 'POST')[1].body).toEqual({ label: 'UNSURE' });
  });
});

describe('UI: chỉ số chất lượng AI (REP-08)', () => {
  it('chưa có dữ liệu đo thì hiển thị "CHƯA ĐỦ DỮ LIỆU", không hiển thị ĐẠT/KHÔNG ĐẠT', async () => {
    responses = {
      'GET /metrics/quality': {
        data_source: 'Tính từ nhãn thật', sample_size: 0, cohen_kappa: null, g0_decision: 'INSUFFICIENT_DATA',
        gonogo_13_indicators: [{ code: '5', name: 'Recall đánh nhau', value: null, target: '≥ 80%', passed: null, status: 'INSUFFICIENT_DATA' }],
      },
    };
    render(<DatasetsAndReplayScreen mode="metrics" onToast={toast} refreshTrigger={0} currentUser={{ id: "u", role: "R3", full_name: "Thử" } as never} onNavigate={() => undefined} />);
    expect(await screen.findByText('CHƯA ĐỦ DỮ LIỆU')).toBeTruthy();
    expect(screen.queryByText('ĐẠT')).toBeNull();
    expect(screen.queryByText('KHÔNG ĐẠT')).toBeNull();
    expect(screen.getByText(/CHƯA ĐỦ DỮ LIỆU để kết luận Go\/No-Go/)).toBeTruthy();
  });
});

describe('UI: sức khỏe hệ thống (SYS-08)', () => {
  it('UPS chưa kết nối thì không hiển thị 98%/42 phút giả', async () => {
    responses = {
      'GET /system/components': { items: [], ups: { battery_pct: null, runtime_min: null, on_ac: null }, ntp_offset_ms: 0 },
      'GET /system/incidents': { items: [] },
    };
    render(<SystemOpsScreens tab="health" onToast={toast} refreshTrigger={0} currentUser={{ id: "u", role: "R3", full_name: "Thử" } as never} onNavigate={() => undefined} />);
    await waitFor(() => expect(document.body.textContent).toContain('Chưa kết nối giám sát'));
    expect(document.body.textContent).not.toContain('98%');
    expect(document.body.textContent).not.toContain('42 phút');
  });
});

describe('UI: Sổ đăng ký & đầu ra các đội', () => {
  it('đầu ra mặc định hiển thị "ĐANG PHÁT TRIỂN/CHƯA CHẠY", không tự ghi HOÀN THÀNH/ĐẠT', async () => {
    render(<FeatureRegistryAndGovernanceScreen featureStatus={null} onReloadFeatureStatus={() => undefined} onNavigate={() => undefined} onToast={toast} />);
    fireEvent.click(screen.getByText(/Hồ sơ 4 Đội/));
    await waitFor(() => expect(document.body.textContent).toMatch(/ĐANG PHÁT TRIỂN/));
    expect(document.body.textContent).toMatch(/CHƯA CHẠY/);
    expect(document.body.textContent).not.toMatch(/HOÀN THÀNH/);
    fireEvent.click(screen.getByText(/Checklist Go-Live/));
    await waitFor(() => expect(document.body.textContent).toMatch(/0 \/ 12 đã kiểm chứng/));
    expect(document.body.textContent).toMatch(/CHƯA HOÀN TẤT/);
    expect(document.body.textContent).not.toContain('12 / 12 Đạt');
    expect(document.body.textContent).not.toMatch(/HOÀN THÀNH/);
  });
});
