import type React from 'react';
import { pnlToneClass } from '../../utils/pnlTone';
import { signedPct } from '../../utils/paperFormat';

/** 只依赖文案子集，便于持仓行和详情弹窗共用同一套轨迹。 */
export type PaperRiskTrackText = {
  stopLoss: string;
  currentPrice: string;
  targetPrice: string;
  riskNotSet: string;
};

type Props = {
  stopLoss: number | null;
  targetPrice: number | null;
  currentPrice: number | null;
  text: PaperRiskTrackText;
};

/**
 * 风险区间轨迹：把「止损 — 现价 — 目标价」画成一条尺子。
 *
 * 圆点靠右说明离目标近，靠左说明离止损近；跌破止损或涨过目标时圆点变色。
 * 止损/目标价缺失或区间不合法时退回一行说明，不画假轨迹。
 */
export const PaperRiskTrack: React.FC<Props> = ({ stopLoss, targetPrice, currentPrice, text }) => {
  const marker = currentPrice != null && stopLoss != null && targetPrice != null && targetPrice > stopLoss
    ? Math.min(100, Math.max(0, ((currentPrice - stopLoss) / (targetPrice - stopLoss)) * 100))
    : null;

  if (marker == null || currentPrice == null || stopLoss == null || targetPrice == null) {
    return <div className="pt-1 text-[11px] text-secondary-text">{text.riskNotSet}</div>;
  }

  const markerTone = currentPrice <= stopLoss
    ? 'bg-danger'
    : currentPrice >= targetPrice
      ? 'bg-success'
      : 'bg-primary';
  // 从现价到止损的幅度（负数）与到目标价的幅度（正数），与「红涨绿跌」配色一致。
  const downside = ((stopLoss - currentPrice) / currentPrice) * 100;
  const upside = ((targetPrice - currentPrice) / currentPrice) * 100;

  return (
    <div className="pt-0.5">
      <div className="flex items-center justify-between gap-2 text-[11px] text-secondary-text">
        <span>
          {text.stopLoss}{' '}
          <span className="tabular-nums text-foreground">{stopLoss.toFixed(2)}</span>
        </span>
        <span>
          {text.targetPrice}{' '}
          <span className="tabular-nums text-foreground">{targetPrice.toFixed(2)}</span>
        </span>
      </div>
      <div
        className="relative mt-1.5 h-1.5 rounded-full bg-base"
        role="img"
        aria-label={`${text.stopLoss} ${stopLoss.toFixed(2)}, ${text.currentPrice} ${currentPrice.toFixed(2)}, ${text.targetPrice} ${targetPrice.toFixed(2)}`}
      >
        <div className="absolute inset-y-0 left-0 rounded-full bg-primary/25" style={{ width: `${marker}%` }} />
        <span
          className={`absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card shadow-sm ${markerTone}`}
          style={{ left: `${marker}%` }}
        />
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-[10px] tabular-nums text-secondary-text/80">
        <span className={pnlToneClass(downside)}>{signedPct(downside, 1)}</span>
        <span>
          {text.currentPrice} {currentPrice.toFixed(2)}
        </span>
        <span className={pnlToneClass(upside)}>{signedPct(upside, 1)}</span>
      </div>
    </div>
  );
};
