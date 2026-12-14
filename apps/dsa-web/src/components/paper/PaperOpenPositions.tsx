import type React from 'react';
import { Wallet } from 'lucide-react';
import { Badge, EmptyState } from '../common';
import type { PaperPosition } from '../../types/paper';
import type { UiLanguage } from '../../i18n/uiText';
import { PAPER_TRADING_TEXT } from '../../locales/featureText';
import { pnlToneClass } from '../../utils/pnlTone';
import { isStockCodeRedundantWithName } from '../../utils/stockName';

type Props = {
  positions: PaperPosition[];
  language: UiLanguage;
  /** 账户总资产，用来算单只持仓的净值占比；缺失时不显示占比。 */
  netValue?: number | null;
  /** 是否有已平仓记录：有时空仓只给一行提示，不再占一整块空态。 */
  hasClosed?: boolean;
};

type PositionRow = PaperPosition & {
  pnl: number | null;
  pnlPct: number | null;
  toStop: number | null;
  toTarget: number | null;
  weightPct: number | null;
};

function signedNumber(value: number | null): string {
  if (value == null) return '-';
  return `${value > 0 ? '+' : ''}${value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
}

function signedPct(value: number | null): string {
  if (value == null) return '-';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function buildRows(positions: PaperPosition[], netValue?: number | null): PositionRow[] {
  return positions
    .filter((position) => position.status === 'open')
    .map((position) => {
      const { avgCost: cost, currentPrice: price, quantity } = position;
      const pnl = cost != null && price != null ? (price - cost) * quantity : null;
      const pnlPct = cost != null && price != null && cost !== 0
        ? ((price - cost) / cost) * 100
        : null;
      const toStop = position.stopLoss != null && price != null && price !== 0
        ? ((price - position.stopLoss) / price) * 100
        : null;
      const toTarget = position.targetPrice != null && price != null && price !== 0
        ? ((position.targetPrice - price) / price) * 100
        : null;
      // 仓位占比帮用户判断集中度：单只占净值多少，比只看市值更直观。
      // 总资产缺失或为 0 时不显示，避免出现 Infinity / NaN。
      const weightPct = netValue != null && netValue > 0 && position.marketValue != null
        ? (position.marketValue / netValue) * 100
        : null;
      return { ...position, pnl, pnlPct, toStop, toTarget, weightPct };
    });
}

// 桌面端列模板；移动端整行退化为「标题 + 两列指标 + 风控轨迹」，同一份 DOM，
// 不再同时渲染「桌面表格 + 移动卡片」两套节点。
const ROW_GRID = 'md:grid md:grid-cols-[minmax(0,1.4fr)_minmax(0,0.65fr)_minmax(0,0.95fr)_minmax(0,0.95fr)_minmax(0,0.95fr)_minmax(0,1.9fr)] md:items-start md:gap-4';

type PaperText = (typeof PAPER_TRADING_TEXT)[UiLanguage];

/**
 * 风险区间轨迹：把「止损 — 现价 — 目标价」画成一条尺子。
 *
 * 原来的风控列只有四组数字（止损/距离/目标/距离），要心算才知道现价离哪边更近。
 * 轨迹把现价的位置直接画出来：圆点靠右说明离目标近，靠左说明离止损近；
 * 越界（跌破止损 / 涨过目标）时圆点变色，不再只是两行文字。
 */
const RiskTrack: React.FC<{ row: PositionRow; text: PaperText }> = ({ row, text }) => {
  const { stopLoss: stop, targetPrice: target, currentPrice: price } = row;
  const marker = price != null && stop != null && target != null && target > stop
    ? Math.min(100, Math.max(0, ((price - stop) / (target - stop)) * 100))
    : null;

  if (marker == null || price == null || stop == null || target == null) {
    return <div className="pt-1 text-[11px] text-secondary-text">{text.riskNotSet}</div>;
  }

  const markerTone = price <= stop ? 'bg-danger' : price >= target ? 'bg-success' : 'bg-primary';
  // 从现价到止损的幅度（负数）与到目标价的幅度（正数），与「红涨绿跌」配色一致。
  const downside = row.toStop == null ? null : -row.toStop;

  return (
    <div className="pt-0.5">
      <div className="flex items-center justify-between gap-2 text-[11px] text-secondary-text">
        <span>
          {text.stopLoss}{' '}
          <span className="tabular-nums text-foreground">{stop.toFixed(2)}</span>
        </span>
        <span>
          {text.targetPrice}{' '}
          <span className="tabular-nums text-foreground">{target.toFixed(2)}</span>
        </span>
      </div>
      <div
        className="relative mt-1.5 h-1.5 rounded-full bg-base"
        role="img"
        aria-label={`${text.stopLoss} ${stop.toFixed(2)}, ${text.currentPrice} ${price.toFixed(2)}, ${text.targetPrice} ${target.toFixed(2)}`}
      >
        <div className="absolute inset-y-0 left-0 rounded-full bg-primary/25" style={{ width: `${marker}%` }} />
        <span
          className={`absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card shadow-sm ${markerTone}`}
          style={{ left: `${marker}%` }}
        />
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-[10px] tabular-nums text-secondary-text/80">
        <span className={downside == null ? '' : pnlToneClass(downside)}>{signedPct(downside)}</span>
        <span>
          {text.currentPrice} {price.toFixed(2)}
        </span>
        <span className={pnlToneClass(row.toTarget)}>{signedPct(row.toTarget)}</span>
      </div>
    </div>
  );
};

/* 指标单元格：移动端是「标签 + 值」两端对齐，桌面端只留值并右对齐（表头已给列名）。 */
const Metric: React.FC<{
  label: string;
  children: React.ReactNode;
  toneClass?: string;
  hint?: React.ReactNode;
}> = ({ label, children, toneClass = 'text-foreground', hint }) => (
  <div className="flex items-center justify-between gap-2 md:block md:text-right">
    <span className="text-secondary-text md:hidden">{label}</span>
    <span className={`tabular-nums ${toneClass}`}>
      {children}
      {hint ? <span className="block text-[10px] font-normal text-secondary-text/80">{hint}</span> : null}
    </span>
  </div>
);

/**
 * Open positions as a table on desktop and stacked rows on mobile.
 *
 * The old table had twelve columns (cost, price, P&L, stop, stop distance,
 * target, target distance, …) which forced horizontal scrolling and made the
 * risk levels the least readable part. Cost/price and stop/target now share one
 * cell each, so the risk plan reads as a single line instead of two far-apart
 * numbers. The same nodes reflow instead of duplicating a mobile copy.
 */
export const PaperOpenPositions: React.FC<Props> = ({ positions, language, netValue, hasClosed = false }) => {
  const text = PAPER_TRADING_TEXT[language];
  const rows = buildRows(positions, netValue);

  if (rows.length === 0) {
    // 有已平仓记录时空仓只是「当前没仓位」，一行提示即可；再叠一个整块空态会把
    // 下方的已平仓账本推得太远，也让人误以为本页没有内容。
    if (hasClosed) {
      return (
        <div className="flex items-center gap-2 rounded-xl border border-dashed border-border/60 px-3 py-3 text-xs text-secondary-text">
          <Wallet className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{text.noOpenPositionsHint}</span>
        </div>
      );
    }
    return (
      <EmptyState
        icon={<Wallet className="h-8 w-8" />}
        title={text.noPositionsTitle}
        description={text.noPositionsDescription}
        className="border-0 bg-transparent px-2 py-8 shadow-none"
      />
    );
  }

  const totalPnl = rows.reduce((sum, row) => sum + (row.pnl ?? 0), 0);
  const totalCost = rows.reduce((sum, row) => sum + (row.avgCost ?? 0) * row.quantity, 0);
  const totalPct = totalCost > 0 ? (totalPnl / totalCost) * 100 : null;
  const totalTone = totalPnl === 0 ? 'text-secondary-text' : pnlToneClass(totalPnl);

  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 pb-2">
        <h3 className="text-sm font-semibold text-foreground">
          {text.currentPositions}
          <span className="ml-1.5 text-xs font-normal text-secondary-text">({rows.length})</span>
        </h3>
        <span className="text-xs text-secondary-text">
          {text.unrealizedPnl}{' '}
          <span className={`font-medium tabular-nums ${totalTone}`}>{signedNumber(totalPnl)}</span>
          {totalPct == null ? null : (
            <span className={`ml-1 tabular-nums ${totalTone}`}>({signedPct(totalPct)})</span>
          )}
        </span>
      </div>

      <div className={`hidden border-b border-border/60 pb-2 text-left text-[11px] font-medium text-secondary-text md:grid ${ROW_GRID}`}>
        <span>{text.stock}</span>
        <span className="text-right">{text.quantity}</span>
        <span className="text-right">{text.avgCost} / {text.currentPrice}</span>
        <span className="text-right">{text.marketValue}</span>
        <span className="text-right">{text.unrealizedPnl}</span>
        <span>{text.riskLevels}</span>
      </div>

      <div className="divide-y divide-border/50">
        {rows.map((row) => {
          const tone = row.pnl == null || row.pnl === 0
            ? 'text-secondary-text'
            : pnlToneClass(row.pnl);
          return (
            <div key={row.stockCode} className={`py-3 ${ROW_GRID}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-medium text-foreground">{row.stockName || row.stockCode}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-secondary-text">
                    {isStockCodeRedundantWithName(row.stockName, row.stockCode) ? null : (
                      <span className="font-mono">{row.stockCode}</span>
                    )}
                    {row.entryDate ? <span>{text.entryDate} {row.entryDate}</span> : null}
                  </div>
                </div>
                {/* 整个列表都是持仓，「Open」只是状态确认，放回标的旁边即可，不再单占一列。 */}
                <Badge variant="success" className="shrink-0">{text.open}</Badge>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs md:contents">
                {/* 顺序必须与桌面端表头一致：数量 → 均价/现价 → 市值 → 浮盈亏 → 风控。 */}
                <Metric label={text.quantity} toneClass="text-secondary-text">
                  {row.quantity}
                </Metric>
                <Metric label={`${text.avgCost} / ${text.currentPrice}`} toneClass="text-secondary-text">
                  {row.avgCost?.toFixed(2) ?? '-'} / {row.currentPrice?.toFixed(2) ?? '-'}
                </Metric>
                <Metric
                  label={text.marketValue}
                  toneClass="text-secondary-text"
                  hint={row.weightPct == null ? undefined : `${text.positionWeight} ${row.weightPct.toFixed(1)}%`}
                >
                  {row.marketValue?.toLocaleString('zh-CN') ?? '-'}
                </Metric>
                <Metric label={text.unrealizedPnl} toneClass={tone}>
                  {signedNumber(row.pnl)} · {signedPct(row.pnlPct)}
                </Metric>

                <div className="col-span-2 mt-1 rounded-lg bg-base/50 px-3 py-2 md:col-span-1 md:mt-0 md:bg-transparent md:px-0 md:py-0">
                  <RiskTrack row={row} text={text} />
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
