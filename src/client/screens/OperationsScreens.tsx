import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Clock,
  Download,
  Eye,
  FilePlus2,
  FolderOpen,
  Link2,
  PauseCircle,
  Send,
  Siren,
  Volume2,
} from 'lucide-react';
import { APPENDIX_A_REASON_CODES } from '../../shared/registry.ts';
import type {
  AlertRecord,
  CaseRecord,
  CaseState,
  DutyShift,
  EventRecord,
  EvidenceRecord,
  FeatureStatus,
  NotificationAttempt,
  OutboxItem,
  SignalMode,
  UserAccount,
  VerifyResult,
} from '../../shared/types.ts';
import { apiClient } from '../apiClient.ts';
import { DynamicWatermarkFrame, FeatureActionGuard } from '../components/ScreenShell.tsx';
import {
  formatCountdownSec,
  formatDateTimeVN,
  getAlertLevelMeta,
  getAlertStateLabel,
  getCaseStateLabel,
  getSignalModeLabel,
  getZoneStateLabel,
  playAlertTone,
} from '../utils.ts';

interface OpsProps {
  currentUser: UserAccount;
  sseDisconnected: boolean;
  dutyRoomMode: boolean;
  onToggleDutyRoom: () => void;
  onNavigate: (screenId: string, contextId?: string) => void;
  selectedId?: string;
  getFeatureState: (code: string) => { status: FeatureStatus; phase: string; usable: boolean; useMock: boolean; note: string };
  onToast: (msg: string, isError?: boolean) => void;
  refreshTrigger: number;
}

export const DashboardScreen: React.FC<OpsProps> = ({
  sseDisconnected,
  dutyRoomMode,
  onToggleDutyRoom,
  onNavigate,
  getFeatureState,
  refreshTrigger,
}) => {
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null);
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);

  useEffect(() => {
    apiClient.callForFeature<Record<string, unknown>>('DASH-01', 'GET', '/dashboard/summary').then(setSummary).catch(() => {});
    apiClient.callForFeature<{ items: AlertRecord[] }>('ALT-01', 'GET', '/alerts').then((r) => setAlerts(r.items || [])).catch(() => {});
  }, [refreshTrigger]);

  const rawStatus = sseDisconnected ? 'UNKNOWN' : String(summary?.monitoring_status ?? 'UNKNOWN');
  const statusLabel = sseDisconnected ? 'Chưa có dữ liệu' : getZoneStateLabel(rawStatus);
  const openAlerts = alerts.filter((a) => a.state !== 'CLOSED');
  const safetyAlerts = openAlerts.filter((a) => a.kind === 'SAFETY');
  const snoozedAlerts = (summary?.snoozed_alerts as AlertRecord[] | undefined) || openAlerts.filter((a) => a.state === 'SNOOZED');
  const currentDuty = (summary?.current_duty as DutyShift[] | undefined) || [];
  const backupDuty = (summary?.backup_duty as DutyShift[] | undefined) || [];
  const recentEvents = (summary?.recent_events as EventRecord[] | undefined) || [];
  const aiStatus = summary?.ai_status as { tier1_fps?: number; tier2_fps?: number; gpu_cpu_pct?: number; status?: string } | undefined;
  const signalModes = (summary?.signal_modes as Record<string, SignalMode> | undefined) || {};

  return (
    <div className={`space-y-6 ${dutyRoomMode ? 'text-lg' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div>
          <h2 className={dutyRoomMode ? 'text-3xl font-bold' : 'text-xl font-bold'}>
            Tổng quan Giám sát Trường học
          </h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Trạng thái hệ thống: <strong className="text-slate-900 dark:text-slate-100">{statusLabel}</strong> · Cập nhật {formatDateTimeVN(new Date())}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onToggleDutyRoom}
            className="min-h-[44px] px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-medium hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            {dutyRoomMode ? 'Thoát chế độ Phòng trực' : 'Chế độ Phòng trực'}
          </button>
          <button
            type="button"
            onClick={() => onNavigate('SCR-03')}
            className="min-h-[44px] px-4 py-2 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold hover:bg-slate-800 whitespace-nowrap"
          >
            Trung tâm cảnh báo ({safetyAlerts.length})
          </button>
        </div>
      </div>

      {snoozedAlerts.length > 0 && (
        <div role="status" className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-3.5 flex flex-wrap items-center justify-between gap-2 text-sm">
          <div className="font-medium text-amber-900 dark:text-amber-200">
            Đang có {snoozedAlerts.length} cảnh báo tạm hoãn.
          </div>
          <button type="button" onClick={() => onNavigate('SCR-03')} className="text-xs font-bold text-amber-800 dark:text-amber-300 underline">
            Kiểm tra danh sách →
          </button>
        </div>
      )}

      {/* KPI Strip — Tabular numerals */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Trạng thái giám sát</div>
          <div className={`mt-1 font-bold ${dutyRoomMode ? 'text-2xl' : 'text-lg'}`}>{statusLabel}</div>
          <div className="mt-1 text-xs text-slate-500 tabular-nums">
            Camera trực tuyến: {sseDisconnected ? 'Không rõ' : `${summary?.cameras_online ?? 0} / ${summary?.cameras_total ?? 0}`}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Cảnh báo cần xử lý</div>
          <div className={`mt-1 font-bold tabular-nums text-red-600 dark:text-red-400 ${dutyRoomMode ? 'text-3xl' : 'text-2xl'}`}>
            {safetyAlerts.length}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Vụ việc đang xử lý</div>
          <div className={`mt-1 font-bold tabular-nums ${dutyRoomMode ? 'text-3xl' : 'text-2xl'}`}>
            {Number(summary?.open_cases ?? 0)}
          </div>
          <button type="button" onClick={() => onNavigate('SCR-07')} className="mt-1 text-xs text-sky-600 dark:text-sky-400 hover:underline">
            Mở danh sách vụ việc →
          </button>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Trạng thái AI</div>
          <div className="mt-1 font-bold text-base tabular-nums">
            {sseDisconnected ? 'Không rõ' : `${aiStatus?.tier1_fps ?? 0} / ${aiStatus?.tier2_fps ?? 0} FPS`}
          </div>
          <div className="mt-1 text-xs text-slate-500 tabular-nums">
            Tải hệ thống: {aiStatus?.gpu_cpu_pct ?? 0}% · {aiStatus?.status === 'DEGRADED' ? 'Giám sát suy giảm' : 'Đang giám sát'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Sự cố kỹ thuật</div>
          <div className={`mt-1 font-bold tabular-nums text-amber-600 dark:text-amber-400 ${dutyRoomMode ? 'text-3xl' : 'text-2xl'}`}>
            {Number(summary?.active_technical_incidents ?? 0)}
          </div>
          <button type="button" onClick={() => onNavigate('SCR-29')} className="mt-1 text-xs text-sky-600 dark:text-sky-400 hover:underline">
            Xem chi tiết kỹ thuật →
          </button>
        </div>
      </div>

      {/* Zones Monitoring Grid (DASH-07) + Active Alerts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold">Tình trạng khu vực</h3>
            <button type="button" onClick={() => onNavigate('SCR-15')} className="text-xs text-sky-600 dark:text-sky-400 hover:underline">
              Quản lý khu vực
            </button>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {((summary?.zones as Array<{ id: string; name: string; state: string; audio_approved: boolean }>) || []).map((z) => (
              <div key={z.id} className="py-3 flex items-center justify-between gap-4">
                <div>
                  <div className="font-semibold text-sm">{z.name}</div>
                  <div className="text-xs text-slate-500">
                    {z.audio_approved ? 'Có thu âm' : 'Không thu âm'}
                  </div>
                </div>
                <span className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                  {sseDisconnected ? 'Chưa có dữ liệu' : getZoneStateLabel(z.state)}
                </span>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold">Cảnh báo ưu tiên hiện tại</h3>
            <FeatureActionGuard featureCode="ALT-01" getFeatureState={getFeatureState}>
              {({ disabled }) => (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onNavigate('SCR-03')}
                  className="text-xs text-sky-600 dark:text-sky-400 hover:underline disabled:opacity-50"
                >
                  Mở Trung tâm cảnh báo
                </button>
              )}
            </FeatureActionGuard>
          </div>
          {openAlerts.length === 0 ? (
            <div className="py-8 text-center text-sm text-slate-500">
              Hiện chưa có cảnh báo mở. Hệ thống đang theo dõi theo lịch trực.
            </div>
          ) : (
            <div className="space-y-3">
              {openAlerts.slice(0, 4).map((alt) => {
                const meta = getAlertLevelMeta(alt.level);
                return (
                  <div key={alt.id} className={`rounded-lg border p-3.5 ${meta.surfaceClass}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className={`text-xs font-bold ${meta.colorClass}`}>
                        {meta.label} · {alt.escalation_state} · {alt.kind === 'TECHNICAL' ? 'Kỹ thuật' : 'Sự cố'}
                      </span>
                      <span className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
                        {getAlertStateLabel(alt.state)}
                      </span>
                    </div>
                    <p className="mt-1.5 text-sm text-slate-800 dark:text-slate-100">{alt.explanation_vi}</p>
                    <div className="mt-2 flex items-center justify-between text-xs text-slate-500">
                      <span className="tabular-nums">{formatDateTimeVN(alt.created_at)}</span>
                      <button
                        type="button"
                        onClick={() => onNavigate('SCR-04', alt.id)}
                        className="font-semibold text-sky-700 dark:text-sky-300 hover:underline min-h-[36px]"
                      >
                        Mở xác minh →
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* DASH-06 Recent Events + DASH-08 Current Duty + DASH-09 Signal Modes */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold">Hoạt động gần đây</h3>
            <button type="button" onClick={() => onNavigate('SCR-17')} className="text-xs text-sky-600 dark:text-sky-400 hover:underline">
              Sự kiện →
            </button>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            {recentEvents.slice(0, 4).map((ev) => (
              <div key={ev.id} className="py-2.5 space-y-0.5">
                <div className="font-mono font-semibold text-slate-600 dark:text-slate-300">
                  Mức {ev.level} · {getSignalModeLabel(ev.signal_mode)}
                </div>
                <div className="text-slate-800 dark:text-slate-100">{ev.explanation_vi}</div>
                <div className="text-slate-500 tabular-nums">{formatDateTimeVN(ev.occurred_at)}</div>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold">Người trực hiện tại</h3>
            <button type="button" onClick={() => onNavigate('SCR-06')} className="text-xs text-sky-600 dark:text-sky-400 hover:underline">
              Nhận ca →
            </button>
          </div>
          {currentDuty.length === 0 ? (
            <div className="rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-800 p-3 text-xs font-semibold text-red-700 dark:text-red-300">
              Không có người trực sẵn sàng — kích hoạt cảnh báo trực dự phòng.
            </div>
          ) : (
            <div className="space-y-2 text-xs">
              {currentDuty.map((d) => (
                <div key={d.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                  <div className="font-bold text-sm">{d.user_name}</div>
                  <div className="text-slate-500">{d.shift_label} · Sẵn sàng: {d.readiness_passed ? 'Đạt' : 'Chưa kiểm tra'}</div>
                </div>
              ))}
            </div>
          )}
          <div className="pt-2 border-t border-slate-100 dark:border-slate-800 text-xs text-slate-500">
            Dự phòng leo thang: {backupDuty.map((b) => b.user_name).join(', ') || 'Chưa phân công'}
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold">Chế độ tín hiệu hiện hành</h3>
            <button type="button" onClick={() => onNavigate('SCR-23')} className="text-xs text-sky-600 dark:text-sky-400 hover:underline">
              Cấu hình AI →
            </button>
          </div>
          <div className="grid grid-cols-2 gap-1.5 text-xs">
            {Object.entries(signalModes).slice(0, 8).map(([sig, m]) => (
              <div key={sig} className="rounded border border-slate-200 dark:border-slate-800 px-2.5 py-1.5 flex items-center justify-between">
                <span className="font-mono font-bold">{sig}</span>
                <span className="text-[11px] text-slate-500" title={getSignalModeLabel(m)}>{m}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
};

export const AlertCenterScreen: React.FC<OpsProps> = ({
  onNavigate,
  getFeatureState,
  onToast,
  refreshTrigger,
}) => {
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);
  const [filterKind, setFilterKind] = useState<'ALL' | 'SAFETY' | 'TECHNICAL'>('ALL');
  const [nowMs, setNowMs] = useState(Date.now());
  const [snoozeTargetId, setSnoozeTargetId] = useState<string | null>(null);
  const [snoozeMinutes, setSnoozeMinutes] = useState<number>(15);
  const [snoozeReason, setSnoozeReason] = useState<string>('');

  const loadAlerts = () => {
    apiClient.callForFeature<{ items: AlertRecord[] }>('ALT-01', 'GET', '/alerts').then((r) => setAlerts(r.items || [])).catch(() => {});
  };

  useEffect(() => {
    loadAlerts();
  }, [refreshTrigger]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const handleQuickAck = async (alert: AlertRecord) => {
    try {
      await apiClient.callForFeature('ALT-04', 'POST', `/alerts/${alert.id}/ack`, {}, true);
      onToast(`Đã tiếp nhận cảnh báo ${alert.id}`);
      loadAlerts();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleSnoozeSubmit = async (alert: AlertRecord) => {
    if (snoozeReason.trim().length < 3) {
      onToast('Tạm hoãn cảnh báo bắt buộc phải ghi lý do rõ ràng (ít nhất 3 ký tự).', true);
      return;
    }
    try {
      await apiClient.callForFeature(
        'ALT-09',
        'POST',
        `/alerts/${alert.id}/snooze`,
        { minutes: snoozeMinutes, reason: snoozeReason.trim() },
        true
      );
      onToast(`Đã tạm hoãn cảnh báo ${alert.id} trong ${snoozeMinutes} phút`);
      setSnoozeTargetId(null);
      setSnoozeReason('');
      loadAlerts();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleEscalate = async (alert: AlertRecord) => {
    try {
      const res = await apiClient.callForFeature<{ item: AlertRecord }>('ALT-06', 'POST', `/alerts/${alert.id}/escalate`, {});
      onToast(`Cảnh báo ${alert.id} chuyển trạng thái ${getAlertStateLabel(res.item.state)}`);
      loadAlerts();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const visible = alerts.filter((a) => (filterKind === 'ALL' ? true : a.kind === filterKind));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold">Trung tâm Cảnh báo</h2>
        </div>
        <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
          {(['ALL', 'SAFETY', 'TECHNICAL'] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setFilterKind(k)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md min-h-[36px] ${
                filterKind === k ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm' : 'text-slate-600 dark:text-slate-300'
              }`}
            >
              {k === 'ALL' ? 'Tất cả' : k === 'SAFETY' ? 'Cảnh báo sự cố' : 'Sự cố kỹ thuật'}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-3">
        {visible.map((alert) => {
          const meta = getAlertLevelMeta(alert.level);
          const isTerminal = alert.state === 'ACKNOWLEDGED' || alert.state === 'VERIFIED' || alert.state === 'CASE_LINKED' || alert.state === 'CLOSED';
          return (
            <div key={alert.id} className={`rounded-xl border p-4 space-y-3 ${meta.surfaceClass}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-bold text-sm">
                  {alert.level === 1 ? <Siren className="w-4 h-4 text-red-600" /> : <AlertTriangle className="w-4 h-4 text-amber-600" />}
                  <span className={meta.colorClass}>{meta.label}</span>
                  <span>·</span>
                  <span>{alert.escalation_state}</span>
                  <span>·</span>
                  <span className="font-mono text-xs">{alert.rule_id}</span>
                  {alert.is_drill && <span className="text-xs underline">DIỄN TẬP</span>}
                </div>
                <div className="flex items-center gap-3 text-xs font-mono tabular-nums">
                  <span className="flex items-center gap-1">
                    <Clock className="w-3.5 h-3.5" />
                    {formatCountdownSec(alert.ack_deadline_at, nowMs)}
                  </span>
                  <span>{getAlertStateLabel(alert.state)}</span>
                </div>
              </div>

              <p className="text-sm text-slate-800 dark:text-slate-100">{alert.explanation_vi}</p>
              {alert.state === 'SNOOZED' && alert.snooze_reason && (
                <div className="text-xs text-amber-800 dark:text-amber-300">
                  Lý do tạm hoãn: {alert.snooze_reason} (đến {formatDateTimeVN(alert.snoozed_until)})
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {!isTerminal && (
                  <FeatureActionGuard featureCode="ALT-04" getFeatureState={getFeatureState}>
                    {({ disabled }) => (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => handleQuickAck(alert)}
                        className="min-h-[44px] px-4 py-2 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold hover:bg-slate-800 disabled:opacity-50"
                      >
                        Tiếp nhận ngay
                      </button>
                    )}
                  </FeatureActionGuard>
                )}

                <button
                  type="button"
                  onClick={() => onNavigate('SCR-04', alert.id)}
                  className="min-h-[44px] px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Chi tiết & Xác minh
                </button>

                {!isTerminal && (
                  <button
                    type="button"
                    onClick={() => handleEscalate(alert)}
                    className="min-h-[44px] px-3 py-2 rounded-lg border border-amber-400 text-amber-800 dark:text-amber-300 text-xs font-semibold"
                  >
                    Chuyển leo thang
                  </button>
                )}

                {alert.level !== 1 && alert.state !== 'CLOSED' && (
                  <FeatureActionGuard featureCode="ALT-09" getFeatureState={getFeatureState}>
                    {({ disabled }) => (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => setSnoozeTargetId((cur) => (cur === alert.id ? null : alert.id))}
                        className="min-h-[44px] px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <PauseCircle className="w-4 h-4" />
                        Tạm hoãn
                      </button>
                    )}
                  </FeatureActionGuard>
                )}

                {alert.level === 1 && (
                  <button
                    type="button"
                    onClick={() => onNavigate('SCR-05', alert.id)}
                    className="min-h-[44px] px-3 py-2 rounded-lg border border-red-400 text-red-700 dark:text-red-300 text-xs font-semibold"
                  >
                    Màn hình báo động
                  </button>
                )}
              </div>

              {snoozeTargetId === alert.id && (
                <div className="mt-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 flex flex-wrap items-center gap-2">
                  <select
                    value={snoozeMinutes}
                    onChange={(e) => setSnoozeMinutes(Number(e.target.value))}
                    className="min-h-[40px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 text-xs"
                  >
                    <option value={5}>5 phút</option>
                    <option value={15}>15 phút</option>
                    <option value={30}>30 phút</option>
                    <option value={60}>60 phút</option>
                  </select>
                  <input
                    type="text"
                    value={snoozeReason}
                    onChange={(e) => setSnoozeReason(e.target.value)}
                    placeholder="Bắt buộc nhập lý do tạm hoãn..."
                    className="flex-1 min-w-[200px] min-h-[40px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => handleSnoozeSubmit(alert)}
                    className="min-h-[40px] px-4 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-xs font-semibold"
                  >
                    Xác nhận tạm hoãn
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

export const AlertDetailVerifyScreen: React.FC<OpsProps> = ({
  currentUser,
  selectedId,
  onNavigate,
  getFeatureState,
  onToast,
  refreshTrigger,
}) => {
  const [alert, setAlert] = useState<AlertRecord | null>(null);
  const [event, setEvent] = useState<EventRecord | null>(null);
  const [evidence, setEvidence] = useState<EvidenceRecord | null>(null);
  const [watermark, setWatermark] = useState<string>('');
  const [evidenceViewMode, setEvidenceViewMode] = useState<'CLIP' | 'SNAPSHOT'>('CLIP');
  const [verifyResult, setVerifyResult] = useState<VerifyResult>('CONFIRMED');
  const [reasonCode, setReasonCode] = useState('CF-01');
  const [actionNote, setActionNote] = useState('');
  const [evidenceUnavailable, setEvidenceUnavailable] = useState(false);
  const [unavailableReason, setUnavailableReason] = useState('');
  const [followUpAction, setFollowUpAction] = useState<'CREATE_CASE' | 'CLOSE_WITH_NOTE'>('CREATE_CASE');
  const [quickFieldAction, setQuickFieldAction] = useState('CHECK_ONSITE');
  const [transferTo, setTransferTo] = useState('Quản lý nhà trường');
  const [notifData, setNotifData] = useState<{ attempts: NotificationAttempt[]; outbox: OutboxItem[] }>({ attempts: [], outbox: [] });

  const reasonOptions = useMemo(() => APPENDIX_A_REASON_CODES[verifyResult] || APPENDIX_A_REASON_CODES.CONFIRMED, [verifyResult]);

  useEffect(() => {
    if (reasonOptions.length > 0 && !reasonOptions.some((o) => o.code === reasonCode)) {
      setReasonCode(reasonOptions[0].code);
    }
  }, [reasonOptions, reasonCode]);

  const loadData = async () => {
    try {
      const list = await apiClient.callForFeature<{ items: AlertRecord[] }>('ALT-01', 'GET', '/alerts');
      const target = list.items?.find((a) => a.id === selectedId) || list.items?.[0];
      if (!target) return;
      setAlert(target);
      if (target.event_id) {
        const evRes = await apiClient.callForFeature<{ item: EventRecord }>('EVT-02', 'GET', `/events/${target.event_id}`).catch(() => null);
        if (evRes?.item) setEvent(evRes.item);
      }
      const nRes = await apiClient.callForFeature<{ attempts?: NotificationAttempt[]; outbox?: OutboxItem[] }>('ALT-10', 'GET', `/alerts/${target.id}/notifications`).catch(() => null);
      if (nRes) {
        setNotifData({ attempts: nRes.attempts || [], outbox: nRes.outbox || [] });
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    loadData();
  }, [selectedId, refreshTrigger]);

  const handleOpenEvidence = async () => {
    if (!event?.evidence_id || !alert) return;
    try {
      // Transition to VERIFYING state (VER-01) when opening evidence for verification
      if (['NEW', 'NOTIFIED', 'ESCALATED', 'ESCALATION_EXHAUSTED', 'ACKNOWLEDGED', 'SNOOZED'].includes(alert.state)) {
        await apiClient.callForFeature('VER-01', 'POST', `/alerts/${alert.id}/verifying`, {}).catch(() => {});
      }
      const res = await apiClient.callForFeature<{ item: EvidenceRecord; watermark_text: string }>(
        'VER-02',
        'GET',
        `/evidence/${event.evidence_id}/stream`
      );
      setEvidence(res.item);
      setWatermark(res.watermark_text || `${currentUser.full_name} · ${formatDateTimeVN(new Date())}`);
      loadData();
      onToast('Đã mở bằng chứng & ghi nhật ký truy cập');
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleVerify = async () => {
    if (!alert) return;
    if (reasonCode === 'FP-15' && actionNote.trim().length < 3) {
      onToast('Mã lý do FP-15 bắt buộc phải nhập ghi chú chi tiết (tối thiểu 3 ký tự).', true);
      return;
    }
    try {
      await apiClient.callForFeature(
        'VER-05',
        'POST',
        `/alerts/${alert.id}/verify`,
        {
          verify_result: verifyResult,
          reason_code: reasonCode,
          note: actionNote,
          evidence_unavailable: evidenceUnavailable,
          evidence_unavailable_reason: evidenceUnavailable ? unavailableReason : undefined,
          follow_up_action: verifyResult === 'INCONCLUSIVE' ? followUpAction : undefined,
        },
        true
      );
      onToast('Đã lưu kết quả xác minh');
      loadData();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleQuickAction = async (action: string, assigned_to?: string, noteText?: string) => {
    if (!alert) return;
    try {
      await apiClient.callForFeature(
        'VER-07',
        'POST',
        `/alerts/${alert.id}/actions`,
        { action, assigned_to, note: noteText || actionNote || `Thực hiện hành động ${action}` },
        true
      );
      onToast(`Đã ghi nhận hành động ${action}`);
      loadData();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleCreateCase = async () => {
    if (!alert) return;
    try {
      const res = await apiClient.callForFeature<{ item: CaseRecord }>(
        'CASE-01',
        'POST',
        '/cases',
        {
          title: `Vụ việc từ cảnh báo ${alert.id} (${alert.rule_id})`,
          zone_id: alert.zone_id,
          alert_id: alert.id,
          event_id: alert.event_id,
        }
      );
      onToast(`Đã tạo hồ sơ vụ việc ${res.item.id}`);
      onNavigate('SCR-08', res.item.id);
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleRequestDownload = async () => {
    if (!evidence) return;
    try {
      await apiClient.callForFeature('EVD-05', 'POST', `/evidence/${evidence.id}/download-requests`, {
        reason: 'Lưu hồ sơ xác minh vụ việc',
      });
      onToast('Đã gửi yêu cầu tải clip chờ phê duyệt');
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  if (!alert) {
    return <div className="p-8 text-sm text-slate-500">Đang tải chi tiết cảnh báo...</div>;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div>
          <h2 className="text-xl font-bold">Chi tiết Cảnh báo & Xác minh</h2>
          <p className="text-xs text-slate-500 font-mono">
            {alert.id} · {getAlertLevelMeta(alert.level).label} · {getAlertStateLabel(alert.state)} · Phụ trách: {alert.assigned_to || 'Chưa giao'} · {formatDateTimeVN(alert.created_at)}
          </p>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('SCR-03')}
          className="min-h-[40px] px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium"
        >
          ← Quay lại Trung tâm cảnh báo
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Evidence clip/snapshot + timeline */}
        <div className="lg:col-span-7 space-y-4">
          {evidence ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs">
                  <button
                    type="button"
                    onClick={() => setEvidenceViewMode('CLIP')}
                    className={`px-3 py-1 rounded ${evidenceViewMode === 'CLIP' ? 'bg-white dark:bg-slate-900 font-bold' : 'text-slate-500'}`}
                  >
                    Clip 30s
                  </button>
                  <button
                    type="button"
                    onClick={() => setEvidenceViewMode('SNAPSHOT')}
                    className={`px-3 py-1 rounded ${evidenceViewMode === 'SNAPSHOT' ? 'bg-white dark:bg-slate-900 font-bold' : 'text-slate-500'}`}
                  >
                    Ảnh thời điểm
                  </button>
                </div>
                <span className="text-xs font-mono text-slate-500">
                  {evidence.pre_sec}s trước + {evidence.post_sec}s sau ({evidence.clip_duration_sec}s)
                </span>
              </div>
              <DynamicWatermarkFrame
                imageSrc={evidence.preview_image}
                alt={evidenceViewMode === 'CLIP' ? 'Bằng chứng clip 30 giây đã che riêng tư' : 'Ảnh chụp thời điểm sự kiện'}
                watermarkText={watermark}
                isMock={evidence.is_mock}
              />
            </div>
          ) : (
            <div className="aspect-video rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 flex flex-col items-center justify-center p-6 text-center space-y-3">
              <Eye className="w-8 h-8 text-slate-400" />
              <div className="text-sm font-medium">Mở xem bằng chứng trước khi xác minh</div>
              <button
                type="button"
                onClick={handleOpenEvidence}
                className="min-h-[44px] px-5 py-2.5 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold"
              >
                Mở clip bằng chứng
              </button>
            </div>
          )}

          {evidence && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-mono text-slate-600 dark:text-slate-300">
                  SHA-256: {evidence.sha256_hash.slice(0, 28)}…
                </div>
                <button
                  type="button"
                  onClick={handleRequestDownload}
                  className="min-h-[36px] px-3 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Yêu cầu tải clip
                </button>
              </div>
              <div className="text-slate-500 flex flex-wrap gap-3">
                <span>Che riêng tư: {evidence.masked_verified ? 'Đã áp dụng' : 'Chưa'}</span>
                <span>Âm thanh: {evidence.audio_stripped ? 'Đã tắt' : 'Có thu âm'}</span>
                <span>Hết hạn lưu: {formatDateTimeVN(evidence.expires_at)}</span>
              </div>
            </div>
          )}

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
            <h3 className="text-sm font-bold">Giải thích & Dòng thời gian</h3>
            <p className="text-sm text-slate-700 dark:text-slate-200">{alert.explanation_vi}</p>
            <div className="text-xs text-slate-500 font-mono">
              Quy tắc: {alert.rule_id} · Tín hiệu: {event?.signal_types.join(', ') || '—'} · Mô hình: {event?.model_version || '—'}
            </div>
            {alert.level_history && alert.level_history.length > 0 && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1 text-xs">
                <div className="font-semibold text-slate-500">Lịch sử thay đổi mức cảnh báo:</div>
                {alert.level_history.map((lh, i) => (
                  <div key={i} className="font-mono text-slate-600 dark:text-slate-300">
                    Mức {lh.level} ({lh.rule_id}) · {formatDateTimeVN(lh.changed_at)}
                  </div>
                ))}
              </div>
            )}
            {event?.signals_detail && event.signals_detail.length > 0 && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1 text-xs">
                <div className="font-semibold text-slate-500">Tín hiệu AI hợp nhất:</div>
                {event.signals_detail.map((sd, i) => (
                  <div key={i} className="font-mono text-slate-600 dark:text-slate-300">
                    {sd.type} · conf {(sd.confidence * 100).toFixed(0)}% · {sd.model_version} · {formatDateTimeVN(sd.timestamp)}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right: 3-tap verification, Appendix A codes, quick actions & ALT-10 */}
        <div className="lg:col-span-5 space-y-4">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
            <h3 className="text-base font-bold">Xác minh cảnh báo</h3>

            <div>
              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                1. Chọn kết quả xác minh
              </label>
              <select
                value={verifyResult}
                onChange={(e) => setVerifyResult(e.target.value as VerifyResult)}
                className="w-full min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm"
              >
                <option value="CONFIRMED">Xác nhận có sự việc cần xử lý</option>
                <option value="FALSE_POSITIVE">Báo nhầm</option>
                <option value="INCONCLUSIVE">Chưa đủ cơ sở kết luận</option>
                <option value="NEED_ONSITE_CHECK">Cần kiểm tra trực tiếp</option>
                <option value="DUPLICATE">Trùng lặp cảnh báo khác</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                2. Mã lý do
              </label>
              <select
                value={reasonCode}
                onChange={(e) => setReasonCode(e.target.value)}
                className="w-full min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm"
              >
                {reasonOptions.map((opt) => (
                  <option key={opt.code} value={opt.code}>{opt.label}</option>
                ))}
              </select>
            </div>

            {verifyResult === 'INCONCLUSIVE' && (
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                  Hướng xử lý tiếp theo
                </label>
                <select
                  value={followUpAction}
                  onChange={(e) => setFollowUpAction(e.target.value as 'CREATE_CASE' | 'CLOSE_WITH_NOTE')}
                  className="w-full min-h-[40px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-xs"
                >
                  <option value="CREATE_CASE">Giữ mở để lập hồ sơ vụ việc</option>
                  <option value="CLOSE_WITH_NOTE">Đóng cảnh báo kèm ghi chú</option>
                </select>
              </div>
            )}

            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 space-y-2 text-xs">
              <label className="flex items-center gap-2 font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={evidenceUnavailable}
                  onChange={(e) => setEvidenceUnavailable(e.target.checked)}
                />
                Clip bằng chứng không khả dụng
              </label>
              {evidenceUnavailable && (
                <input
                  type="text"
                  value={unavailableReason}
                  onChange={(e) => setUnavailableReason(e.target.value)}
                  placeholder="Ghi lý do clip không khả dụng..."
                  className="w-full min-h-[38px] rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 text-xs"
                />
              )}
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                Ghi chú xác minh / hành động
              </label>
              <textarea
                rows={2}
                value={actionNote}
                onChange={(e) => setActionNote(e.target.value)}
                placeholder="Nhập ghi chú xử lý..."
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 p-2.5 text-sm"
              />
            </div>

            <FeatureActionGuard featureCode="VER-05" getFeatureState={getFeatureState}>
              {({ disabled }) => (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={handleVerify}
                  className="w-full min-h-[48px] rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-bold hover:bg-slate-800 disabled:opacity-50"
                >
                  3. Xác nhận kết quả xác minh
                </button>
              )}
            </FeatureActionGuard>

            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
              <div className="text-xs font-bold text-slate-500">Hành động hiện trường & Chuyển người xử lý</div>
              <div className="flex gap-2">
                <select
                  value={quickFieldAction}
                  onChange={(e) => setQuickFieldAction(e.target.value)}
                  className="flex-1 min-h-[38px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 text-xs"
                >
                  <option value="CONTACT_TEACHER">Liên hệ giáo viên phụ trách</option>
                  <option value="CHECK_ONSITE">Kiểm tra trực tiếp hiện trường</option>
                  <option value="SUPPORT_STUDENT">Hỗ trợ học sinh tại chỗ</option>
                  <option value="MEDICAL_AID">Hỗ trợ y tế</option>
                  <option value="NOTIFY_LEADER">Báo lãnh đạo trường</option>
                  <option value="REQUEST_MORE_INFO">Yêu cầu bổ sung thông tin</option>
                </select>
                <button
                  type="button"
                  onClick={() => handleQuickAction(quickFieldAction)}
                  className="min-h-[38px] px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold inline-flex items-center gap-1"
                >
                  <Send className="w-3.5 h-3.5" />
                  Ghi nhận
                </button>
              </div>
              <div className="flex gap-2">
                <select
                  value={transferTo}
                  onChange={(e) => setTransferTo(e.target.value)}
                  className="flex-1 min-h-[38px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 text-xs"
                >
                  <option value="Quản lý nhà trường">Quản lý nhà trường</option>
                  <option value="Người trực / Bảo vệ">Người trực / Bảo vệ</option>
                  <option value="Lãnh đạo / Ban giám hiệu">Lãnh đạo / Ban giám hiệu</option>
                </select>
                <button
                  type="button"
                  onClick={() => handleQuickAction('TRANSFER_ASSIGNEE', transferTo, `Chuyển người xử lý sang ${transferTo}`)}
                  className="min-h-[38px] px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold inline-flex items-center gap-1"
                >
                  <ArrowRightLeft className="w-3.5 h-3.5" />
                  Chuyển xử lý
                </button>
              </div>
              <button
                type="button"
                onClick={handleCreateCase}
                className="w-full min-h-[44px] px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold inline-flex items-center justify-center gap-1.5"
              >
                <FilePlus2 className="w-4 h-4" />
                Lập hồ sơ vụ việc
              </button>
            </div>
          </div>

          {alert.verifications && alert.verifications.length > 0 && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
              <h4 className="text-xs font-bold text-slate-500">Lịch sử kết quả xác minh ({alert.verifications.length})</h4>
              <div className="space-y-2 max-h-40 overflow-y-auto text-xs">
                {alert.verifications.map((v) => (
                  <div key={v.id} className="border-b border-slate-100 dark:border-slate-800 pb-1.5">
                    <div className="font-semibold">{v.verify_result} ({v.reason_code}) · {v.verifier_name}</div>
                    <div className="text-slate-500">{v.note || '—'} · {formatDateTimeVN(v.created_at)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
            <h4 className="text-xs font-bold text-slate-500">Nhật ký gửi thông báo & xử lý</h4>
            {notifData.attempts.length > 0 && (
              <div className="space-y-1 text-xs border-b border-slate-100 dark:border-slate-800 pb-2">
                {notifData.attempts.map((n) => (
                  <div key={n.id} className="flex items-center justify-between font-mono text-[11px]">
                    <span>{n.channel} → {n.recipient}</span>
                    <span>{n.status} ({n.latency_ms}ms)</span>
                  </div>
                ))}
              </div>
            )}
            <div className="space-y-2 max-h-40 overflow-y-auto text-xs">
              {alert.actions.map((act) => (
                <div key={act.id} className="border-b border-slate-100 dark:border-slate-800 pb-1.5">
                  <div className="font-semibold">{act.actor_name} · {act.action}</div>
                  <div className="text-slate-500">{act.note} · {formatDateTimeVN(act.created_at)}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export const FullscreenAlarmScreen: React.FC<OpsProps> = ({ selectedId, onNavigate, onToast, refreshTrigger }) => {
  const [alert, setAlert] = useState<AlertRecord | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  useEffect(() => {
    apiClient.callForFeature<{ items: AlertRecord[] }>('ALT-01', 'GET', '/alerts').then((r) => {
      const found = r.items.find((a) => a.id === selectedId) || r.items.find((a) => a.level === 1 || a.state === 'ESCALATION_EXHAUSTED') || r.items[0];
      setAlert(found || null);
    }).catch(() => {});
  }, [selectedId, refreshTrigger]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!alert || alert.state === 'ACKNOWLEDGED' || alert.state === 'CLOSED') return;
    playAlertTone(1);
    const repeat = setInterval(() => playAlertTone(1), 5000);
    return () => clearInterval(repeat);
  }, [alert?.id, alert?.state]);

  const handleAck = async () => {
    if (!alert) return;
    try {
      await apiClient.callForFeature('ALT-04', 'POST', `/alerts/${alert.id}/ack`, {}, true);
      onToast('Đã tiếp nhận báo động khẩn cấp Mức 1');
      onNavigate('SCR-04', alert.id);
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  if (!alert) {
    return (
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 text-center space-y-3">
        <CheckCircle2 className="w-10 h-10 mx-auto text-slate-400" />
        <h2 className="text-lg font-bold">Không có báo động Mức 1 đang chờ tiếp nhận</h2>
        <button type="button" onClick={() => onNavigate('SCR-02')} className="min-h-[44px] px-4 py-2 rounded-lg bg-slate-900 text-white text-sm font-semibold">
          Về Tổng quan
        </button>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border-2 border-red-600 bg-red-950 text-white p-6 md:p-10 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Siren className="w-10 h-10 text-red-400" />
          <div>
            <div className="text-sm font-mono text-red-300">BÁO ĐỘNG TOÀN MÀN HÌNH</div>
            <h2 className="text-2xl md:text-4xl font-bold tracking-tight">
              {alert.state === 'ESCALATION_EXHAUSTED' ? 'HẾT DANH SÁCH TRỰC — CẦN TIẾP NHẬN NGAY' : 'CẢNH BÁO MỨC 1 · KHẨN CẤP'}
            </h2>
          </div>
        </div>
        <button
          type="button"
          onClick={() => playAlertTone(1)}
          className="min-h-[44px] px-4 py-2 rounded-lg bg-red-800 hover:bg-red-700 text-sm font-semibold inline-flex items-center gap-2"
        >
          <Volume2 className="w-4 h-4" />
          Phát lại âm báo
        </button>
      </div>

      <div className="rounded-xl bg-black/30 p-5 space-y-2">
        <div className="text-xl md:text-2xl font-semibold">{alert.explanation_vi}</div>
        <div className="text-sm font-mono text-red-200 tabular-nums">
          Mã: {alert.id} · Leo thang: {alert.escalation_state} · Hạn tiếp nhận: {formatCountdownSec(alert.ack_deadline_at, nowMs)}
        </div>
      </div>

      <div className="flex flex-wrap gap-4">
        <button
          type="button"
          onClick={handleAck}
          className="flex-1 min-h-[56px] px-6 py-3 rounded-xl bg-white text-red-900 text-lg font-bold hover:bg-red-50"
        >
          TIẾP NHẬN NGAY
        </button>
        <button
          type="button"
          onClick={() => onNavigate('SCR-04', alert.id)}
          className="min-h-[56px] px-6 py-3 rounded-xl border border-red-400 text-white text-base font-semibold hover:bg-red-900"
        >
          Mở chi tiết & Bằng chứng
        </button>
      </div>
    </div>
  );
};

export const CasesListScreen: React.FC<OpsProps> = ({ onNavigate, refreshTrigger }) => {
  const [cases, setCases] = useState<CaseRecord[]>([]);

  useEffect(() => {
    apiClient.callForFeature<{ items: CaseRecord[] }>('CASE-02', 'GET', '/cases').then((r) => setCases(r.items || [])).catch(() => {});
  }, [refreshTrigger]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold">Danh sách Vụ việc</h2>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('SCR-09')}
          className="min-h-[44px] px-4 py-2 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold"
        >
          + Báo sự việc thủ công
        </button>
      </div>

      <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <table className="w-full text-sm text-left">
          <thead className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500">
            <tr>
              <th className="p-3.5">Mã</th>
              <th className="p-3.5">Tiêu đề vụ việc</th>
              <th className="p-3.5">Trạng thái</th>
              <th className="p-3.5">Người phụ trách</th>
              <th className="p-3.5">Cập nhật</th>
              <th className="p-3.5 text-right">Thao tác</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {cases.map((c) => (
              <tr key={c.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                <td className="p-3.5 font-mono text-xs">{c.id}</td>
                <td className="p-3.5 font-medium">{c.title}</td>
                <td className="p-3.5">{getCaseStateLabel(c.state)}</td>
                <td className="p-3.5 text-slate-600 dark:text-slate-300">{c.assignee_name || 'Chưa phân công'}</td>
                <td className="p-3.5 font-mono text-xs tabular-nums text-slate-500">{formatDateTimeVN(c.updated_at)}</td>
                <td className="p-3.5 text-right">
                  <button
                    type="button"
                    onClick={() => onNavigate('SCR-08', c.id)}
                    className="text-sky-600 dark:text-sky-400 font-semibold hover:underline"
                  >
                    Chi tiết →
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export const CaseDetailScreen: React.FC<OpsProps> = ({ currentUser, selectedId, onNavigate, onToast, refreshTrigger }) => {
  const [item, setItem] = useState<CaseRecord | null>(null);
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [entryText, setEntryText] = useState('');
  const [finalOutcome, setFinalOutcome] = useState('');
  const [transitionReason, setTransitionReason] = useState('');
  const [linkEventId, setLinkEventId] = useState('');
  const [assigneeId, setAssigneeId] = useState('u-r5');

  const loadCase = () => {
    apiClient.callForFeature<{ items: CaseRecord[] }>('CASE-02', 'GET', '/cases').then((r) => {
      const found = r.items.find((x) => x.id === selectedId) || r.items[0];
      setItem(found || null);
      if (found?.assignee_id) setAssigneeId(found.assignee_id);
    }).catch(() => {});
    apiClient.callForFeature<{ items: EventRecord[] }>('EVT-01', 'GET', '/events').then((r) => {
      setEvents(r.items || []);
      if (r.items?.[0]) setLinkEventId(r.items[0].id);
    }).catch(() => {});
  };

  useEffect(() => {
    loadCase();
  }, [selectedId, refreshTrigger]);

  const handleAddEntry = async () => {
    if (!item || !entryText.trim()) return;
    try {
      await apiClient.callForFeature('CASE-05', 'POST', `/cases/${item.id}/entries`, { content: entryText });
      setEntryText('');
      onToast('Đã thêm diễn biến mới');
      loadCase();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleLinkEvent = async () => {
    if (!item || !linkEventId) return;
    try {
      await apiClient.callForFeature('CASE-04', 'POST', `/cases/${item.id}/events`, { event_id: linkEventId });
      onToast(`Đã liên kết sự kiện ${linkEventId} vào hồ sơ vụ việc`);
      loadCase();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleAssign = async () => {
    if (!item) return;
    try {
      await apiClient.callForFeature('CASE-06', 'PATCH', `/cases/${item.id}`, { assignee_id: assigneeId });
      onToast('Đã cập nhật người phụ trách vụ việc');
      loadCase();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleTransition = async (target_state: CaseState) => {
    if (!item) return;
    try {
      await apiClient.callForFeature(
        'CASE-08',
        'POST',
        `/cases/${item.id}/transition`,
        { target_state, final_outcome: finalOutcome, reason: transitionReason },
        true
      );
      onToast(`Đã chuyển trạng thái vụ việc sang ${getCaseStateLabel(target_state)}`);
      setTransitionReason('');
      loadCase();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleExportCase = () => {
    if (!item) return;
    const payload = JSON.stringify({ ...item, exported_at: formatDateTimeVN(new Date()), exported_by: currentUser.full_name }, null, 2);
    const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${item.id}-report.json`;
    a.click();
    URL.revokeObjectURL(url);
    onToast(`Đã xuất báo cáo hồ sơ vụ việc ${item.id}`);
  };

  if (!item) return <div className="p-6 text-sm text-slate-500">Chưa có hồ sơ vụ việc được chọn.</div>;

  const allowedTransitions: Record<CaseState, CaseState[]> = {
    OPEN: ['IN_PROGRESS', 'CANCELLED'],
    IN_PROGRESS: ['WAITING', 'CLOSED'],
    WAITING: ['IN_PROGRESS', 'CLOSED'],
    CLOSED: currentUser.role === 'R5' ? ['REOPENED'] : [],
    REOPENED: ['IN_PROGRESS'],
    CANCELLED: [],
  };
  const nextStates = allowedTransitions[item.state] || [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div>
          <h2 className="text-xl font-bold flex items-center gap-2">
            <FolderOpen className="w-5 h-5" />
            {item.title}
          </h2>
          <p className="text-xs font-mono text-slate-500">
            {item.id} · Trạng thái: {getCaseStateLabel(item.state)} · Phụ trách: {item.assignee_name || 'Chưa giao'} · Sự kiện liên kết: {item.linked_event_ids.length}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={handleExportCase} className="min-h-[40px] px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold inline-flex items-center gap-1.5">
            <Download className="w-3.5 h-3.5" />
            Xuất báo cáo
          </button>
          <button type="button" onClick={() => onNavigate('SCR-07')} className="min-h-[40px] px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium">
            ← Danh sách vụ việc
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 space-y-4">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
            <h3 className="text-base font-bold">Diễn biến xử lý</h3>
            <div className="space-y-3">
              {item.entries.map((ent) => (
                <div key={ent.id} className="rounded-lg border border-slate-100 dark:border-slate-800 p-3 text-sm">
                  <div className="text-xs text-slate-500 font-medium">{ent.author_name} · {formatDateTimeVN(ent.created_at)}</div>
                  <div className="mt-1">{ent.content}</div>
                </div>
              ))}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={entryText}
                onChange={(e) => setEntryText(e.target.value)}
                placeholder="Nhập diễn biến mới..."
                className="flex-1 min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm"
              />
              <button type="button" onClick={handleAddEntry} className="min-h-[44px] px-4 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold">
                Ghi nhận
              </button>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
            <h3 className="text-sm font-bold flex items-center gap-2"><Link2 className="w-4 h-4" /> Liên kết sự kiện vào vụ việc</h3>
            <div className="text-xs font-mono text-slate-500">
              Đã liên kết: {item.linked_event_ids.join(', ') || 'Chưa có'}
            </div>
            <div className="flex gap-2">
              <select
                value={linkEventId}
                onChange={(e) => setLinkEventId(e.target.value)}
                className="flex-1 min-h-[40px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-xs"
              >
                {events.map((ev) => (
                  <option key={ev.id} value={ev.id}>{ev.id} · {ev.rule_id} · Mức {ev.level}</option>
                ))}
              </select>
              <button type="button" onClick={handleLinkEvent} className="min-h-[40px] px-4 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold">
                Liên kết sự kiện
              </button>
            </div>
          </div>
        </div>

        <div className="lg:col-span-5 space-y-4">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
            <h3 className="text-base font-bold">Giao người phụ trách</h3>
            <div className="flex gap-2">
              <select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} className="flex-1 min-h-[40px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-xs">
                <option value="u-r4">Người trực / Bảo vệ</option>
                <option value="u-r5">Quản lý nhà trường</option>
                <option value="u-r6">Lãnh đạo trường</option>
              </select>
              <button type="button" onClick={handleAssign} className="min-h-[40px] px-4 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold">
                Phân công
              </button>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
            <h3 className="text-base font-bold">Tiến trình xử lý vụ việc</h3>
            <div className="text-xs text-slate-500">
              Trạng thái hiện tại: <strong className="text-slate-900 dark:text-slate-100">{getCaseStateLabel(item.state)}</strong>
            </div>
            {(nextStates.includes('CLOSED')) && (
              <textarea
                rows={2}
                value={finalOutcome}
                onChange={(e) => setFinalOutcome(e.target.value)}
                placeholder="Kết quả xử lý cuối cùng..."
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 p-2.5 text-sm"
              />
            )}
            {(nextStates.includes('CANCELLED') || nextStates.includes('REOPENED')) && (
              <input
                type="text"
                value={transitionReason}
                onChange={(e) => setTransitionReason(e.target.value)}
                placeholder="Lý do chuyển trạng thái..."
                className="w-full min-h-[40px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-xs"
              />
            )}
            <div className="flex flex-wrap gap-2">
              {nextStates.length === 0 ? (
                <span className="text-xs text-slate-500">Không có bước chuyển khả dụng cho trạng thái / vai trò hiện tại.</span>
              ) : (
                nextStates.map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => handleTransition(st)}
                    className={`min-h-[40px] px-3 py-2 rounded-lg text-xs font-semibold ${
                      st === 'CLOSED'
                        ? 'bg-slate-900 dark:bg-emerald-600 text-white'
                        : st === 'CANCELLED'
                        ? 'border border-rose-300 text-rose-700 dark:text-rose-300'
                        : st === 'REOPENED'
                        ? 'border border-amber-400 text-amber-700 dark:text-amber-300'
                        : 'border border-slate-300 dark:border-slate-700'
                    }`}
                  >
                    Chuyển sang: {getCaseStateLabel(st)}
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export const ManualReportScreen: React.FC<OpsProps> = ({ onNavigate, onToast }) => {
  const [title, setTitle] = useState('');
  const [zoneId, setZoneId] = useState('zone-courtyard');
  const [description, setDescription] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiClient.callForFeature<{ item: CaseRecord }>('CASE-12', 'POST', '/manual-reports', {
        title,
        zone_id: zoneId,
        description,
      });
      onToast(`Đã gửi báo cáo sự việc thủ công (${res.item.id})`);
      onNavigate('SCR-08', res.item.id);
    } catch (err) {
      onToast((err as Error).message, true);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="max-w-xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
      <h2 className="text-xl font-bold">Báo sự việc thủ công</h2>
      <div>
        <label className="block text-xs font-semibold mb-1">Tiêu đề sự việc</label>
        <input required value={title} onChange={(e) => setTitle(e.target.value)} className="w-full min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm" placeholder="Nhập tiêu đề sự việc..." />
      </div>
      <div>
        <label className="block text-xs font-semibold mb-1">Khu vực</label>
        <select value={zoneId} onChange={(e) => setZoneId(e.target.value)} className="w-full min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm">
          <option value="zone-courtyard">Sân trường trung tâm</option>
          <option value="zone-corridor-a">Hành lang khu A - Tầng 2</option>
          <option value="zone-gate">Cổng chính & Nhà xe</option>
        </select>
      </div>
      <div>
        <label className="block text-xs font-semibold mb-1">Mô tả sự việc</label>
        <textarea required rows={3} value={description} onChange={(e) => setDescription(e.target.value)} className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 p-3 text-sm" />
      </div>
      <button type="submit" className="min-h-[44px] px-5 py-2.5 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold">
        Gửi báo cáo & Lập hồ sơ
      </button>
    </form>
  );
};
