import React, { useEffect, useState } from 'react';
import { Camera, Clock, Eye, Layers, Lock, Shield, Video, VolumeX } from 'lucide-react';
import type {
  CameraRecord,
  EventRecord,
  R1LiveGrant,
  UserAccount,
  ZoneRecord,
} from '../../shared/types.ts';
import { apiClient } from '../apiClient.ts';
import { DynamicWatermarkFrame } from '../components/ScreenShell.tsx';
import { formatDateTimeVN, getCameraStateLabel, getZoneStateLabel } from '../utils.ts';

interface SurvProps {
  currentUser: UserAccount;
  sseDisconnected: boolean;
  selectedId?: string;
  onNavigate: (screenId: string, contextId?: string) => void;
  onToast: (msg: string, isError?: boolean) => void;
  refreshTrigger: number;
}

export const CameraListScreen: React.FC<SurvProps> = ({ sseDisconnected, onNavigate, refreshTrigger }) => {
  const [cameras, setCameras] = useState<CameraRecord[]>([]);

  useEffect(() => {
    apiClient.callForFeature<{ items: CameraRecord[] }>('CAM-01', 'GET', '/cameras').then((r) => setCameras(r.items || [])).catch(() => {});
  }, [refreshTrigger]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold">Danh sách Camera & Trạng thái</h2>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('SCR-13')}
          className="min-h-[44px] px-4 py-2 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold"
        >
          + Thêm / Kiểm định camera
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {cameras.map((cam) => (
          <div key={cam.id} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="aspect-video bg-slate-950 relative">
              <img src={cam.preview_image} alt={cam.name} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
              <div className="absolute bottom-2 left-2 bg-black/75 text-white text-[11px] font-mono px-2 py-0.5 rounded">
                {sseDisconnected ? 'Không rõ' : getCameraStateLabel(cam.state)}
              </div>
            </div>
            <div className="p-4 space-y-2">
              <div className="font-bold text-sm">{cam.name}</div>
              <div className="text-xs text-slate-500 font-mono">
                Kết nối: {cam.active_connections}/{cam.max_connections}
              </div>
              <div className="text-xs text-slate-500 tabular-nums">
                FPS: {cam.fps} · NTP lệch: {cam.ntp_offset_ms} ms {cam.ntp_offset_ms > 200 ? '(Cảnh báo >200ms)' : ''}
              </div>
              {cam.health_layers && (
                <div className="text-[11px] font-mono text-slate-600 dark:text-slate-300 flex flex-wrap gap-1.5">
                  <span>Kết nối:{cam.health_layers.reachable ? 'Đạt' : 'Mất'}</span>
                  <span>Khung hình:{cam.health_layers.has_frame ? 'Đạt' : 'Thiếu'}</span>
                  <span>Chất lượng:{cam.health_layers.observable_quality ? 'Đạt' : 'Thấp'}</span>
                  <span>AI:{cam.health_layers.ai_analyzable ? 'Chạy' : 'Dừng'}</span>
                </div>
              )}
              {cam.audio_stripped && (
                <div className="text-[11px] text-slate-500 flex items-center gap-1">
                  <VolumeX className="w-3.5 h-3.5" />
                  <span>Âm thanh đã tắt</span>
                </div>
              )}
              <div className="pt-2 flex gap-2">
                <button
                  type="button"
                  onClick={() => onNavigate('SCR-14', cam.id)}
                  className="flex-1 min-h-[38px] rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-xs font-semibold"
                >
                  Xem trực tiếp
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('SCR-13', cam.id)}
                  className="min-h-[38px] px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold"
                >
                  Cấu hình
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

export const CameraDetailFormScreen: React.FC<SurvProps> = ({ selectedId, onToast, refreshTrigger }) => {
  const [cameras, setCameras] = useState<CameraRecord[]>([]);
  const [selected, setSelected] = useState<CameraRecord | null>(null);
  const [newName, setNewName] = useState('');
  const [newZone, setNewZone] = useState('zone-courtyard');
  const [newRtsp, setNewRtsp] = useState('rtsp://vlan10-cam.local/stream/cam-04');

  const load = () => {
    apiClient.callForFeature<{ items: CameraRecord[] }>('CAM-01', 'GET', '/cameras').then((r) => {
      setCameras(r.items || []);
      const found = r.items.find((c) => c.id === selectedId) || r.items[0];
      setSelected(found || null);
    }).catch(() => {});
  };

  useEffect(() => {
    load();
  }, [selectedId, refreshTrigger]);

  const handleTest = async () => {
    if (!selected) return;
    try {
      const res = await apiClient.callForFeature<{ reachable: boolean; latency_ms: number }>('CAM-05', 'POST', `/cameras/${selected.id}/test`, {});
      onToast(`Kiểm tra kết nối ${selected.name}: ${res.reachable ? 'Kết nối đạt' : 'Mất kết nối'} (${res.latency_ms} ms)`);
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleQualify = async () => {
    if (!selected) return;
    try {
      await apiClient.callForFeature('CAM-10', 'POST', `/cameras/${selected.id}/qualification`, {
        passed: true,
        notes: 'Đạt kiểm định thiết bị: cách ly mạng nội bộ, bảo mật tài khoản',
      });
      onToast(`Đã lưu kết quả kiểm định cho ${selected.name}`);
      load();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleMaintenance = async () => {
    if (!selected) return;
    try {
      await apiClient.callForFeature('CAM-09', 'POST', `/cameras/${selected.id}/maintenance`, { duration_minutes: 30 });
      onToast(`Đã chuyển ${selected.name} sang Đang bảo trì 30 phút`);
      load();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleAddCamera = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiClient.callForFeature('CAM-02', 'POST', '/cameras', { name: newName, zone_id: newZone, rtsp_ref: newRtsp });
      setNewName('');
      onToast('Đã thêm camera mới');
      load();
    } catch (err) {
      onToast((err as Error).message, true);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-bold flex items-center gap-2">
            <Camera className="w-5 h-5" />
            Chi tiết, Kiểm định & Bảo trì
          </h2>
          <select
            value={selected?.id || ''}
            onChange={(e) => setSelected(cameras.find((c) => c.id === e.target.value) || null)}
            className="min-h-[38px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 text-xs"
          >
            {cameras.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>

        {selected && (
          <div className="space-y-3 text-sm">
            <div>Trạng thái: <strong>{getCameraStateLabel(selected.state)}</strong> · Nguồn luồng: <span className="font-mono text-xs">{selected.rtsp_ref}</span></div>
            <div>Kiểm định thiết bị: <strong>{selected.qualification_passed ? 'Đạt' : 'Chưa đạt'}</strong> — {selected.qualification_notes}</div>
            <div className="flex flex-wrap gap-2 pt-2">
              <button type="button" onClick={handleTest} className="min-h-[40px] px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold">
                Kiểm tra kết nối
              </button>
              <button type="button" onClick={handleQualify} className="min-h-[40px] px-3 py-2 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-xs font-semibold">
                Xác nhận kiểm định
              </button>
              <button type="button" onClick={handleMaintenance} className="min-h-[40px] px-3 py-2 rounded-lg border border-amber-400 text-amber-700 dark:text-amber-300 text-xs font-semibold">
                Đặt bảo trì 30 phút
              </button>
            </div>
          </div>
        )}
      </div>

      <form onSubmit={handleAddCamera} className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
        <h3 className="text-base font-bold">Thêm Camera mới</h3>
        <input required value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Tên camera (VD: CAM-04 · Cầu thang B)" className="w-full min-h-[42px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm" />
        <select value={newZone} onChange={(e) => setNewZone(e.target.value)} className="w-full min-h-[42px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm">
          <option value="zone-courtyard">Sân trường trung tâm</option>
          <option value="zone-corridor-a">Hành lang khu A - Tầng 2</option>
          <option value="zone-gate">Cổng chính & Nhà xe</option>
        </select>
        <input required value={newRtsp} onChange={(e) => setNewRtsp(e.target.value)} placeholder="RTSP Ref (VLAN nội bộ)" className="w-full min-h-[42px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-xs font-mono" />
        <button type="submit" className="w-full min-h-[44px] rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold">
          Thêm camera vào hệ thống
        </button>
      </form>
    </div>
  );
};

export const LiveStreamScreen: React.FC<SurvProps> = ({ currentUser, selectedId, onToast, refreshTrigger }) => {
  const [cameras, setCameras] = useState<CameraRecord[]>([]);
  const [activeCamId, setActiveCamId] = useState<string>(selectedId || 'cam-01');
  const [sessionData, setSessionData] = useState<{ watermark_text: string; preview_image: string; privacy_masks: CameraRecord['privacy_masks']; audio_stripped?: boolean; is_mock?: boolean } | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [grants, setGrants] = useState<R1LiveGrant[]>([]);
  const [grantReason, setGrantReason] = useState('Hỗ trợ căn chỉnh góc nhìn và vùng che riêng tư');
  const [grantMinutes, setGrantMinutes] = useState(15);

  const loadGrants = () => {
    if (currentUser.role !== 'R1' && currentUser.role !== 'R2') return;
    apiClient.http.request<{ items: R1LiveGrant[] }>('GET', '/r1-live-grants').then((r) => setGrants(r.items || [])).catch(() => {});
  };

  useEffect(() => {
    apiClient.callForFeature<{ items: CameraRecord[] }>('CAM-01', 'GET', '/cameras').then((r) => {
      setCameras(r.items || []);
      if (r.items.length > 0 && !r.items.some((c) => c.id === activeCamId)) {
        setActiveCamId(r.items[0].id);
      }
    }).catch(() => {});
    loadGrants();
  }, [refreshTrigger]);

  useEffect(() => {
    if (!activeCamId) return;
    setLiveError(null);
    apiClient.callForFeature<{ watermark_text: string; preview_image: string; privacy_masks: CameraRecord['privacy_masks']; audio_stripped?: boolean; is_mock?: boolean }>(
      'CAM-06',
      'GET',
      `/cameras/${activeCamId}/live-session`
    ).then((res) => {
      setSessionData(res);
    }).catch((err: Error) => {
      setSessionData(null);
      setLiveError(err.message);
    });
  }, [activeCamId, cameras.length, refreshTrigger]);

  const handleGrantR1 = async () => {
    try {
      await apiClient.http.request('POST', '/r1-live-grants', {
        camera_id: activeCamId,
        duration_minutes: grantMinutes,
        reason: grantReason,
      });
      onToast(`Đã cấp quyền xem trực tiếp ${grantMinutes} phút cho Kỹ thuật`);
      loadGrants();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const activeGrant = grants.find((g) => g.camera_id === activeCamId && !g.revoked && new Date(g.expires_at).getTime() > Date.now());

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold flex items-center gap-2">
            <Video className="w-5 h-5" />
            Xem trực tiếp
          </h2>
        </div>
        <select
          value={activeCamId}
          onChange={(e) => setActiveCamId(e.target.value)}
          className="min-h-[42px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm"
        >
          {cameras.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>

      {currentUser.role === 'R1' && activeGrant && (
        <div className="rounded-lg border border-sky-300 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/40 p-3 text-xs">
          Đang có quyền hỗ trợ kỹ thuật do {activeGrant.granted_by_name} cấp · Hết hạn lúc {formatDateTimeVN(activeGrant.expires_at)}.
        </div>
      )}

      {currentUser.role === 'R2' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
          <div className="text-xs font-bold">Cấp quyền xem trực tiếp tạm thời cho Kỹ thuật</div>
          <div className="flex flex-wrap gap-2">
            <input value={grantReason} onChange={(e) => setGrantReason(e.target.value)} className="flex-1 min-w-[200px] min-h-[38px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-xs" placeholder="Lý do hỗ trợ cài đặt / sửa lỗi..." />
            <select value={grantMinutes} onChange={(e) => setGrantMinutes(Number(e.target.value))} className="min-h-[38px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 text-xs">
              <option value={15}>15 phút</option>
              <option value={30}>30 phút</option>
              <option value={60}>60 phút</option>
            </select>
            <button type="button" onClick={handleGrantR1} className="min-h-[38px] px-4 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-xs font-semibold">
              Cấp quyền tạm thời
            </button>
          </div>
        </div>
      )}

      {liveError ? (
        <div className="rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-6 space-y-2 text-sm text-rose-800 dark:text-rose-200">
          <div className="font-bold flex items-center gap-2"><Lock className="w-4 h-4" /> Không thể mở luồng xem trực tiếp</div>
          <p>{liveError}</p>
        </div>
      ) : sessionData ? (
        <div className="space-y-2">
          <DynamicWatermarkFrame
            imageSrc={sessionData.preview_image}
            alt="Luồng trực tiếp đã che riêng tư"
            watermarkText={sessionData.watermark_text || `${currentUser.full_name} · ${formatDateTimeVN(new Date())}`}
            privacyMasks={sessionData.privacy_masks}
            isMock={sessionData.is_mock}
          />
          {sessionData.audio_stripped && (
            <div className="text-xs text-slate-500 flex items-center gap-1.5">
              <VolumeX className="w-4 h-4" />
              <span>Âm thanh đã tắt tại khu vực này.</span>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
};

export const ZonesAndPrivacyMaskScreen: React.FC<SurvProps> = ({ onToast, refreshTrigger }) => {
  const [zones, setZones] = useState<ZoneRecord[]>([]);
  const [maskLabel, setMaskLabel] = useState('Cửa sổ phòng học tầng 1');

  useEffect(() => {
    apiClient.callForFeature<{ items: ZoneRecord[] }>('ZONE-01', 'GET', '/zones').then((r) => setZones(r.items || [])).catch(() => {});
  }, [refreshTrigger]);

  const handleProposePrivacyMask = async () => {
    try {
      await apiClient.callForFeature('ZONE-05', 'PUT', '/cameras/cam-01/privacy-masks', {
        privacy_masks: [
          { id: 'pm-1', label: 'Cửa sổ phòng giáo viên', x: 6, y: 8, w: 20, h: 16 },
          { id: `pm-${Date.now()}`, label: maskLabel, x: 55, y: 12, w: 18, h: 16 },
        ],
      });
      onToast('Đã gửi đề xuất vùng che riêng tư chờ phê duyệt');
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold flex items-center gap-2">
          <Layers className="w-5 h-5" />
          Khu vực & Vùng quan sát
        </h2>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {zones.map((z) => (
          <div key={z.id} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
            <div className="font-bold text-sm">{z.name}</div>
            <div className="text-xs text-slate-500">{z.location_type}</div>
            <div className="text-xs">Trạng thái: <strong>{getZoneStateLabel(z.state)}</strong></div>
            <div className="text-xs">Thu âm: <strong>{z.audio_approved ? 'Có thu âm' : 'Đã tắt'}</strong></div>
            <div className="text-xs font-mono text-slate-500">Vùng quan sát: {z.roi_polygons.length} · Camera: {z.camera_ids.join(', ')}</div>
          </div>
        ))}
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3 max-w-xl">
        <h3 className="text-base font-bold flex items-center gap-2">
          <Shield className="w-4 h-4 text-sky-600" />
          Đề xuất thay đổi Vùng che riêng tư
        </h3>
        <div className="flex gap-2">
          <input value={maskLabel} onChange={(e) => setMaskLabel(e.target.value)} className="flex-1 min-h-[42px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm" />
          <button type="button" onClick={handleProposePrivacyMask} className="min-h-[42px] px-4 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-xs font-semibold whitespace-nowrap">
            Gửi đề xuất phê duyệt
          </button>
        </div>
      </div>
    </div>
  );
};

export const QualityMonitorScreen: React.FC<SurvProps> = ({ refreshTrigger }) => {
  const [cameras, setCameras] = useState<CameraRecord[]>([]);

  useEffect(() => {
    apiClient.callForFeature<{ items: CameraRecord[] }>('CAM-01', 'GET', '/cameras').then((r) => setCameras(r.items || [])).catch(() => {});
  }, [refreshTrigger]);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-bold flex items-center gap-2">
          <Clock className="w-5 h-5" />
          Chất lượng hình ảnh & Đồng bộ giờ NTP
        </h2>
      </div>

      <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <table className="w-full text-sm text-left">
          <thead className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500">
            <tr>
              <th className="p-3.5">Camera</th>
              <th className="p-3.5">Độ sáng</th>
              <th className="p-3.5">Độ rõ</th>
              <th className="p-3.5">Hình đứng</th>
              <th className="p-3.5">Bị che</th>
              <th className="p-3.5">Lệch NTP</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
            {cameras.map((cam) => (
              <tr key={cam.id}>
                <td className="p-3.5 font-medium">{cam.name}</td>
                <td className="p-3.5">{cam.brightness}%</td>
                <td className="p-3.5">{cam.sharpness}%</td>
                <td className="p-3.5">{cam.frozen ? 'Có (Cảnh báo)' : 'Không'}</td>
                <td className="p-3.5">{cam.occluded ? 'Có (Cảnh báo)' : 'Không'}</td>
                <td className={`p-3.5 font-mono font-semibold ${cam.ntp_offset_ms > 200 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                  {cam.ntp_offset_ms} ms {cam.ntp_offset_ms > 200 ? '· Vượt ngưỡng >200ms' : '· Đạt'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export const EventsListAndDetailScreen: React.FC<SurvProps> = ({ selectedId, onNavigate, refreshTrigger }) => {
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [selected, setSelected] = useState<EventRecord | null>(null);

  const load = () => {
    apiClient.callForFeature<{ items: EventRecord[] }>('EVT-01', 'GET', '/events').then((r) => {
      setEvents(r.items || []);
      const found = r.items.find((e) => e.id === selectedId) || r.items[0];
      setSelected(found || null);
    }).catch(() => {});
  };

  useEffect(() => {
    load();
  }, [selectedId, refreshTrigger]);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold">Sự kiện & Dòng thời gian</h2>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-6 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800">
          {events.map((ev) => (
            <button
              key={ev.id}
              type="button"
              onClick={() => {
                setSelected(ev);
                onNavigate('SCR-18', ev.id);
              }}
              className={`w-full text-left p-4 hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors ${
                selected?.id === ev.id ? 'bg-slate-50 dark:bg-slate-800/80' : ''
              }`}
            >
              <div className="flex items-center justify-between text-xs font-mono text-slate-500">
                <span>{ev.id} · Mức {ev.level} · {ev.escalation_stage}</span>
                <span>{ev.signal_mode}</span>
              </div>
              <div className="mt-1 text-sm font-medium">{ev.explanation_vi}</div>
              <div className="mt-1 text-xs text-slate-500 tabular-nums">{formatDateTimeVN(ev.occurred_at)}</div>
            </button>
          ))}
        </div>

        <div className="lg:col-span-6 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
          {selected ? (
            <>
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold">Chi tiết Sự kiện {selected.id}</h3>
                <span className="font-mono text-xs">{selected.state}</span>
              </div>
              <p className="text-sm text-slate-700 dark:text-slate-200">{selected.explanation_vi}</p>
              <div className="space-y-1.5 text-xs font-mono text-slate-500 border-t border-slate-100 dark:border-slate-800 pt-3">
                <div>Tín hiệu: {selected.signal_types.join(', ')}</div>
                <div>Quy tắc: {selected.rule_id} ({selected.rule_version})</div>
                <div>Mô hình: {selected.model_version}</div>
                <div>Chế độ tín hiệu: {selected.signal_mode}</div>
                <div>Dòng leo thang: {selected.escalation_stage}</div>
              </div>
            </>
          ) : (
            <div className="text-sm text-slate-500">Chọn một sự kiện để xem chi tiết.</div>
          )}
        </div>
      </div>
    </div>
  );
};
