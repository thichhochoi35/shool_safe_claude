import React from 'react';
import { Lock, ShieldAlert, WifiOff } from 'lucide-react';
import type { FeatureStatus, PrivacyMaskRect } from '../../shared/types.ts';
import { getFeatureStatusBadgeText } from '../utils.ts';

interface BannerProps {
  screenId: string;
  featureCodes: string[];
  hasShadowSignals?: boolean;
  sseDisconnected: boolean;
  getFeatureState: (code: string) => { status: FeatureStatus; phase: string; usable: boolean; useMock: boolean; note: string };
}

export const FeatureScreenBanner: React.FC<BannerProps> = ({
  screenId,
  featureCodes,
  sseDisconnected,
  getFeatureState,
}) => {
  const states = featureCodes
    .filter((c) => c !== 'feature-status')
    .map((c) => ({ code: c, ...getFeatureState(c) }));

  const hasLocked = states.some((s) => s.status === 'LOCKED');
  const isSafetyScreen = ['SCR-02', 'SCR-03', 'SCR-04', 'SCR-05', 'SCR-14', 'SCR-15', 'SCR-17', 'SCR-18'].includes(screenId);
  const alertNotLive = isSafetyScreen && states.some((s) => (s.code.startsWith('ALT-') || s.code.startsWith('DASH-')) && s.status !== 'LIVE');

  if (!sseDisconnected && !alertNotLive && !hasLocked) {
    return null;
  }

  return (
    <div className="space-y-2 mb-4">
      {sseDisconnected && (
        <div role="alert" className="flex items-center gap-3 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/60 px-4 py-2.5 text-sm text-red-800 dark:text-red-200">
          <WifiOff className="w-4 h-4 shrink-0" />
          <span className="font-medium">Mất kết nối thời gian thực. Hệ thống đang tự động kết nối lại.</span>
        </div>
      )}

      {alertNotLive && (
        <div role="alert" className="flex items-center gap-3 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 px-4 py-2.5 text-sm text-amber-900 dark:text-amber-200">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span className="font-medium">Chức năng cảnh báo tại khu vực này hiện đang tạm ngừng.</span>
        </div>
      )}

      {hasLocked && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/50 px-4 py-2 text-xs text-rose-800 dark:text-rose-200">
          <Lock className="w-3.5 h-3.5 shrink-0" />
          <span className="font-semibold">Một số tác vụ trên trang này hiện đang tạm khóa.</span>
        </div>
      )}
    </div>
  );
};

export const FeatureActionGuard: React.FC<{
  featureCode: string;
  getFeatureState: (code: string) => { status: FeatureStatus; phase: string; usable: boolean; useMock: boolean; note: string };
  children: (opts: { disabled: boolean; statusText: string | null }) => React.ReactNode;
}> = ({ featureCode, getFeatureState, children }) => {
  const st = getFeatureState(featureCode);
  const disabled = !st.usable;
  const statusText = st.status === 'LIVE' || st.status === 'ACCEPTED' ? null : getFeatureStatusBadgeText(st.status, st.phase);
  return <>{children({ disabled, statusText })}</>;
};

export const DynamicWatermarkFrame: React.FC<{
  imageSrc: string;
  alt: string;
  watermarkText: string;
  privacyMasks?: PrivacyMaskRect[];
  isMock?: boolean;
}> = ({ imageSrc, alt, watermarkText, privacyMasks = [] }) => {
  return (
    <div className="relative overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-900 aspect-video">
      <img
        src={imageSrc}
        alt={alt}
        referrerPolicy="no-referrer"
        className="w-full h-full object-cover"
      />
      {privacyMasks.map((mask) => (
        <div
          key={mask.id}
          style={{
            left: `${mask.x}%`,
            top: `${mask.y}%`,
            width: `${mask.w}%`,
            height: `${mask.h}%`,
          }}
          className="absolute bg-slate-950/90 border border-slate-600/60 flex items-center justify-center text-[10px] font-mono text-slate-300 select-none"
        >
          <span>{mask.label}</span>
        </div>
      ))}
      <div className="absolute inset-0 pointer-events-none bg-gradient-to-t from-black/75 via-transparent to-black/35 flex flex-col justify-between p-3">
        <div className="flex items-center justify-between text-[11px] font-mono text-white/90">
          <span>ĐÃ CHE VÙNG RIÊNG TƯ</span>
          <span className="tabular-nums">{watermarkText}</span>
        </div>
        <div className="flex items-center justify-end text-[11px] font-mono text-white/80">
          <span>{watermarkText}</span>
        </div>
      </div>
    </div>
  );
};
