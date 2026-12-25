import React, { useEffect, useState } from 'react';
import { Bell, KeyRound, LogIn, ShieldCheck, UserCheck } from 'lucide-react';
import type { DutyShift, UserAccount } from '../../shared/types.ts';
import { ROLE_LABELS } from '../../shared/types.ts';
import { apiClient } from '../apiClient.ts';
import { formatDateTimeVN, playAlertTone } from '../utils.ts';

export const LoginAuthScreen: React.FC<{
  initialized: boolean;
  currentUser: UserAccount | null;
  onAuthSuccess: (user: UserAccount) => void;
  onToast: (msg: string, isError?: boolean) => void;
}> = ({ initialized, currentUser, onAuthSuccess, onToast }) => {
  const [email, setEmail] = useState('quanly@truonghoc.vn');
  const [password, setPassword] = useState('');
  const [bootPasscode, setBootPasscode] = useState('');
  const [oldPass, setOldPass] = useState('');
  const [newPass, setNewPass] = useState('');

  const handleBootstrap = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiClient.http.request<{ user: UserAccount }>('POST', '/auth/bootstrap', { passcode: bootPasscode });
      onToast('Đã khởi tạo hệ thống và đăng nhập thành công');
      onAuthSuccess(res.user);
    } catch (err) {
      onToast((err as Error).message, true);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiClient.http.request<{ user: UserAccount }>('POST', '/auth/login', { email, password });
      onToast(`Đăng nhập thành công: ${res.user.full_name}`);
      onAuthSuccess(res.user);
    } catch (err) {
      onToast((err as Error).message, true);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiClient.http.request('POST', '/auth/password', { current_password: oldPass, new_password: newPass });
      setOldPass('');
      setNewPass('');
      onToast('Đã đổi mật khẩu thành công');
    } catch (err) {
      onToast((err as Error).message, true);
    }
  };

  if (!initialized) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
        <form onSubmit={handleBootstrap} className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 space-y-5">
          <div className="flex items-center gap-3">
            <ShieldCheck className="w-7 h-7 text-sky-600" />
            <div>
              <h1 className="text-lg font-bold">Khởi tạo Hệ thống SchoolWatch VN</h1>
              <p className="text-xs text-slate-500">Thiết lập mật khẩu quản trị lần đầu</p>
            </div>
          </div>
          <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
            Khởi tạo hệ thống và các tài khoản quản trị cho nhà trường.
          </p>
          <div>
            <label className="block text-xs font-semibold mb-1.5">Đặt mật khẩu khởi tạo (tối thiểu 6 ký tự)</label>
            <input
              type="password"
              required
              minLength={6}
              value={bootPasscode}
              onChange={(e) => setBootPasscode(e.target.value)}
              placeholder="Nhập mật khẩu phiên làm việc..."
              className="w-full min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm"
            />
          </div>
          <button type="submit" className="w-full min-h-[44px] rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold hover:bg-slate-800">
            Khởi tạo & Vào hệ thống
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto space-y-6 py-4">
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
        <div className="flex items-center gap-2">
          <LogIn className="w-5 h-5 text-sky-600" />
          <h2 className="text-lg font-bold">Đăng nhập Hệ thống</h2>
        </div>
        <form onSubmit={handleLogin} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold mb-1">Tài khoản</label>
              <select
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm"
              >
                <option value="kythuat@truonghoc.vn">Quản trị kỹ thuật (kythuat@truonghoc.vn)</option>
                <option value="dulieu@truonghoc.vn">Quản trị dữ liệu (dulieu@truonghoc.vn)</option>
                <option value="danhgia@truonghoc.vn">Người đánh giá AI (danhgia@truonghoc.vn)</option>
                <option value="baove@truonghoc.vn">Người trực / Bảo vệ (baove@truonghoc.vn)</option>
                <option value="quanly@truonghoc.vn">Quản lý nhà trường (quanly@truonghoc.vn)</option>
                <option value="hieutruong@truonghoc.vn">Lãnh đạo trường (hieutruong@truonghoc.vn)</option>
                <option value="kiemtoan@truonghoc.vn">Kiểm toán / Thanh tra (kiemtoan@truonghoc.vn)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Mật khẩu</label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Nhập mật khẩu..."
                className="w-full min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm"
              />
            </div>
          </div>
          <button type="submit" className="min-h-[44px] px-5 py-2 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold">
            Đăng nhập
          </button>
        </form>
      </div>

      {currentUser && (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold flex items-center gap-2">
              <KeyRound className="w-4 h-4" />
              Đổi mật khẩu & Xác thực hai bước
            </h3>
            <span className="text-xs text-slate-500">
              {ROLE_LABELS[currentUser.role]} · Xác thực hai bước: {currentUser.mfa_enabled ? 'Đã bật' : 'Chưa bật'}
            </span>
          </div>
          <form onSubmit={handleChangePassword} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <input type="password" required value={oldPass} onChange={(e) => setOldPass(e.target.value)} placeholder="Mật khẩu hiện tại" className="min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm" />
            <input type="password" required minLength={6} value={newPass} onChange={(e) => setNewPass(e.target.value)} placeholder="Mật khẩu mới (>=6 ký tự)" className="min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm" />
            <button type="submit" className="min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-semibold hover:bg-slate-50 dark:hover:bg-slate-800">
              Cập nhật mật khẩu
            </button>
          </form>
        </div>
      )}
    </div>
  );
};

export const DutyCheckinScreen: React.FC<{ onToast: (msg: string, isError?: boolean) => void }> = ({ onToast }) => {
  const [audioOk, setAudioOk] = useState(false);
  const [pushOk, setPushOk] = useState(false);
  const [readinessMsg, setReadinessMsg] = useState<string | null>(null);

  const testAudio = () => {
    playAlertTone(2);
    setAudioOk(true);
    onToast('Đã cấp quyền âm thanh & kiểm tra âm báo trong ứng dụng');
  };

  const testPush = async () => {
    try {
      const res = await apiClient.callForFeature<{ latency_ms: number }>('NOT-05', 'POST', '/push/test', {});
      setPushOk(true);
      onToast(`Thông báo thử đã đến trong ${res.latency_ms} ms`);
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const checkReadiness = async () => {
    try {
      const res = await apiClient.callForFeature<{ ready: boolean; alert: { explanation_vi?: string } | null }>('NOT-05', 'POST', '/duty/readiness-check', {});
      setReadinessMsg(res.ready ? 'Đạt: có người trực sẵn sàng (âm thanh + Web Push hoạt động)' : (res.alert?.explanation_vi || 'Không có người trực sẵn sàng'));
      onToast(res.ready ? 'Kiểm tra sẵn sàng đạt' : 'Không có người trực sẵn sàng — đã phát cảnh báo dự phòng', !res.ready);
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleCheckIn = async () => {
    try {
      await apiClient.callForFeature('DUTY-06', 'POST', '/duty/check-in', { audio_ok: audioOk, push_ok: pushOk });
      onToast('Nhận ca & kiểm tra sẵn sàng thành công');
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  return (
    <div className="max-w-xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
      <h2 className="text-xl font-bold flex items-center gap-2">
        <UserCheck className="w-5 h-5" />
        Nhận ca & Kiểm tra sẵn sàng
      </h2>
      <div className="space-y-3">
        <button type="button" onClick={testAudio} className="w-full min-h-[44px] px-4 rounded-lg border border-slate-300 dark:border-slate-700 flex items-center justify-between text-sm font-medium">
          <span>1. Kiểm tra âm báo trong ứng dụng</span>
          <span>{audioOk ? 'Đạt' : 'Kiểm tra'}</span>
        </button>
        <button type="button" onClick={testPush} className="w-full min-h-[44px] px-4 rounded-lg border border-slate-300 dark:border-slate-700 flex items-center justify-between text-sm font-medium">
          <span>2. Gửi thử thông báo đẩy & còi</span>
          <span>{pushOk ? 'Đạt' : 'Gửi thử'}</span>
        </button>
        <button type="button" onClick={checkReadiness} className="w-full min-h-[44px] px-4 rounded-lg border border-slate-300 dark:border-slate-700 flex items-center justify-between text-sm font-medium">
          <span>3. Kiểm tra sẵn sàng trực toàn ca</span>
          <span>Kiểm tra</span>
        </button>
      </div>
      {readinessMsg && (
        <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-3 text-xs font-medium">{readinessMsg}</div>
      )}
      <button type="button" onClick={handleCheckIn} className="w-full min-h-[48px] rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-bold">
        Xác nhận Nhận ca trực
      </button>
    </div>
  );
};

interface HandoverItem {
  id: string;
  outgoing_user_name: string;
  incoming_user_name: string;
  note: string;
  open_alert_ids: string[];
  open_case_ids: string[];
  open_incident_ids: string[];
  pending_approval_ids: string[];
  status: 'PENDING_CONFIRMATION' | 'CONFIRMED';
  created_at: string;
  confirmed_at: string | null;
}

export const DutyHandoverScreen: React.FC<{ onToast: (msg: string, isError?: boolean) => void }> = ({ onToast }) => {
  const [note, setNote] = useState('Đã bàn giao toàn bộ cảnh báo đang mở, sự cố kỹ thuật và tình trạng camera.');
  const [incomingUserId, setIncomingUserId] = useState('u-r5');
  const [handovers, setHandovers] = useState<HandoverItem[]>([]);

  const load = () => {
    apiClient.callForFeature<{ items: HandoverItem[] }>('DUTY-03', 'GET', '/duty/handovers')
      .then((r) => setHandovers(r.items || []))
      .catch(() => {});
  };

  useEffect(() => {
    load();
  }, []);

  const handleHandover = async () => {
    try {
      await apiClient.callForFeature('DUTY-03', 'POST', '/duty/handover', { note, incoming_user_id: incomingUserId });
      onToast('Đã lập biên bản bàn giao ca — chờ người nhận ca xác nhận tiếp nhận');
      load();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  const handleConfirm = async (id: string) => {
    try {
      await apiClient.callForFeature('DUTY-03', 'POST', `/duty/handover/${id}/confirm`, {});
      onToast('Đã xác nhận nhận bàn giao ca thành công');
      load();
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
        <h2 className="text-xl font-bold">Bàn giao ca</h2>
        <div>
          <label className="block text-xs font-semibold mb-1">Người nhận ca kế tiếp</label>
          <select value={incomingUserId} onChange={(e) => setIncomingUserId(e.target.value)} className="w-full min-h-[42px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm">
            <option value="u-r5">Quản lý nhà trường</option>
            <option value="u-r4">Người trực / Bảo vệ</option>
          </select>
        </div>
        <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 p-3 text-sm" />
        <button type="button" onClick={handleHandover} className="min-h-[44px] px-5 py-2.5 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold">
          Tạo biên bản bàn giao ca
        </button>
      </div>

      <div className="space-y-3">
        {handovers.map((h) => (
          <div key={h.id} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2 text-xs">
            <div className="flex items-center justify-between font-bold text-sm">
              <span>{h.outgoing_user_name} → {h.incoming_user_name}</span>
              <span className="text-xs font-semibold">{h.status === 'CONFIRMED' ? 'Đã xác nhận' : 'Chờ xác nhận'}</span>
            </div>
            <p className="text-sm text-slate-700 dark:text-slate-200">{h.note}</p>
            <div className="text-slate-500 font-mono">
              Cảnh báo mở: {h.open_alert_ids.length} · Vụ việc mở: {h.open_case_ids.length} · Sự cố kỹ thuật: {h.open_incident_ids.length} · Chờ duyệt: {h.pending_approval_ids.length}
            </div>
            <div className="text-slate-500">Lập lúc: {formatDateTimeVN(h.created_at)}{h.confirmed_at ? ` · Xác nhận: ${formatDateTimeVN(h.confirmed_at)}` : ''}</div>
            {h.status === 'PENDING_CONFIRMATION' && (
              <button type="button" onClick={() => handleConfirm(h.id)} className="min-h-[38px] px-4 py-1.5 rounded-lg bg-slate-900 dark:bg-emerald-600 text-white text-xs font-semibold">
                Xác nhận nhận bàn giao ca
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

export const DutyScheduleScreen: React.FC<{ refreshTrigger: number }> = ({ refreshTrigger }) => {
  const [shifts, setShifts] = useState<DutyShift[]>([]);
  const [policy, setPolicy] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    apiClient.callForFeature<{ items: DutyShift[] }>('DUTY-01', 'GET', '/duty-schedule').then((r) => setShifts(r.items || [])).catch(() => {});
    apiClient.callForFeature<{ policy: Record<string, unknown> }>('NOT-06', 'GET', '/escalation-policy').then((r) => setPolicy(r.policy)).catch(() => {});
  }, [refreshTrigger]);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold">Lịch trực & Thứ tự leo thang</h2>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
          <h3 className="text-base font-bold">Ca trực & Người dự phòng</h3>
          {shifts.map((s) => (
            <div key={s.id} className="border-b border-slate-100 dark:border-slate-800 pb-3 text-sm">
              <div className="font-semibold">{s.user_name} · {s.shift_label}</div>
              <div className="text-xs text-slate-500">
                {s.is_backup ? 'Dự phòng leo thang' : 'Trực chính'} · {s.checked_in ? `Đã nhận ca lúc ${formatDateTimeVN(s.checked_in_at)}` : 'Chưa nhận ca'}
              </div>
            </div>
          ))}
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-2 text-sm">
          <h3 className="text-base font-bold">Chính sách leo thang</h3>
          <div>Hạn tiếp nhận Mức 1: <strong className="tabular-nums">{String(policy?.level1_ack_sla_sec ?? 45)} giây</strong></div>
          <div>Hạn tiếp nhận Mức 2: <strong className="tabular-nums">{String(policy?.level2_ack_sla_sec ?? 120)} giây</strong></div>
          <div>Lặp nhắc khi chưa có người tiếp nhận: <strong className="tabular-nums">Mỗi {String(policy?.repeat_exhausted_sec ?? 60)} giây</strong></div>
          <div>Nhắc khi chưa xác minh: <strong className="tabular-nums">Sau {String(policy?.unverified_reminder_sec ?? 120)} giây</strong></div>
        </div>
      </div>
    </div>
  );
};

export const DeviceNotificationSettingsScreen: React.FC<{ onToast: (msg: string, isError?: boolean) => void }> = ({ onToast }) => {
  const [permState, setPermState] = useState(typeof Notification !== 'undefined' ? Notification.permission : 'default');
  const [secondChannel, setSecondChannel] = useState('SMS / Cuộc gọi dự phòng');

  const requestPush = async () => {
    try {
      if (typeof Notification !== 'undefined') {
        const res = await Notification.requestPermission();
        setPermState(res);
      }
      const cfg = await apiClient.callForFeature<{ vapid_public_key: string | null }>('NOT-01', 'GET', '/push/config');
      if (cfg.vapid_public_key && 'serviceWorker' in navigator && 'PushManager' in window) {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: cfg.vapid_public_key });
        await apiClient.callForFeature('NOT-01', 'POST', '/push/subscriptions', sub.toJSON());
        onToast('Đã đăng ký Web Push trên thiết bị này');
      } else {
        await apiClient.callForFeature('NOT-01', 'POST', '/push/subscriptions', { endpoint: `webpush://${window.location.host}/sub` });
        onToast('CHỈ mô phỏng trong ứng dụng: chưa cấu hình VAPID hoặc trình duyệt không hỗ trợ', true);
      }
    } catch (e) {
      onToast((e as Error).message, true);
    }
  };

  return (
    <div className="max-w-xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
      <h2 className="text-xl font-bold flex items-center gap-2">
        <Bell className="w-5 h-5" />
        Cài đặt Thiết bị & Thông báo
      </h2>
      <div className="text-sm text-slate-600 dark:text-slate-300">
        Trạng thái quyền trình duyệt: <strong className="font-mono">{permState}</strong>
        {permState === 'denied' && ' (Đã từ chối — hệ thống tự động chuyển sang còi cục bộ và kênh dự phòng)'}
      </div>
      <div className="flex flex-wrap gap-3">
        <button type="button" onClick={requestPush} className="min-h-[44px] px-4 rounded-lg bg-slate-900 dark:bg-sky-600 text-white text-sm font-semibold">
          Đăng ký thông báo đẩy
        </button>
        <button
          type="button"
          onClick={() => apiClient.callForFeature('NOT-05', 'POST', '/push/test', {}).then((r) => onToast((r as { message?: string }).message ?? 'Đã xếp hàng thông báo thử')).catch((e) => onToast(e.message, true))}
          className="min-h-[44px] px-4 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-semibold"
        >
          Gửi thử thông báo
        </button>
      </div>
      <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
        <label className="block text-xs font-semibold">Kênh thông báo dự phòng</label>
        <select value={secondChannel} onChange={(e) => setSecondChannel(e.target.value)} className="w-full min-h-[44px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-sm">
          <option>SMS / Cuộc gọi dự phòng</option>
          <option>Email nội bộ nhà trường</option>
        </select>
      </div>
    </div>
  );
};
