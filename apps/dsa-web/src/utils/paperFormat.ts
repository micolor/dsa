/** Paper-trading number formatting shared by the ledger rows and the detail dialog. */

import type { PaperPosition } from '../types/paper';

/** 带正负号的金额；空值显示 `-`，0 不显示 `+`。 */
export function signedNumber(value: number | null | undefined): string {
  if (value == null) return '-';
  return `${value > 0 ? '+' : ''}${value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
}

/** 带正负号的百分比；空值显示 `-`。 */
export function signedPct(value: number | null | undefined, digits = 2): string {
  if (value == null) return '-';
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)}%`;
}

export type OpenPositionRow = PaperPosition & {
  pnl: number | null;
  pnlPct: number | null;
  weightPct: number | null;
};

export type ClosedPositionRow = PaperPosition & {
  pnl: number | null;
  pnlPct: number | null;
};

/**
 * 当前持仓行与汇总共用这一份口径：浮盈亏 = (现价 - 含买入费均价) * 数量，
 * 仓位占比 = 市值 / 账户总资产。页面标题汇总与行内数字不能各算各的。
 */
export function buildOpenPositionRows(
  positions: PaperPosition[],
  netValue?: number | null,
): OpenPositionRow[] {
  return positions
    .filter((position) => position.status === 'open')
    .map((position) => {
      const { avgCost: cost, currentPrice: price, quantity } = position;
      const pnl = cost != null && price != null ? (price - cost) * quantity : null;
      const pnlPct = cost != null && price != null && cost !== 0
        ? ((price - cost) / cost) * 100
        : null;
      // 总资产缺失或为 0 时不显示，避免出现 Infinity / NaN。
      const weightPct = netValue != null && netValue > 0 && position.marketValue != null
        ? (position.marketValue / netValue) * 100
        : null;
      return { ...position, pnl, pnlPct, weightPct };
    });
}

export function summarizeOpenPositions(rows: OpenPositionRow[]): {
  count: number;
  totalPnl: number;
  totalPct: number | null;
} {
  const totalPnl = rows.reduce((sum, row) => sum + (row.pnl ?? 0), 0);
  const totalCost = rows.reduce((sum, row) => sum + (row.avgCost ?? 0) * row.quantity, 0);
  return {
    count: rows.length,
    totalPnl,
    totalPct: totalCost > 0 ? (totalPnl / totalCost) * 100 : null,
  };
}

/**
 * 已平仓行口径：已实现盈亏以后端为准（含卖出佣金/印花税）。旧接口/老数据拿不到时
 * 退回估计值，但 `(close - cost) * qty` 只含买入费，会每笔多算一份卖出费。
 */
export function buildClosedPositionRows(positions: PaperPosition[]): ClosedPositionRow[] {
  return positions
    .filter((position) => position.status === 'closed')
    .map((position) => {
      const { avgCost: cost, currentPrice: close, quantity } = position;
      const pnl = position.realizedPnl ?? (cost != null && close != null ? (close - cost) * quantity : null);
      const pnlPct = position.realizedPnlPct ?? (cost != null && close != null && cost !== 0
        ? ((close - cost) / cost) * 100
        : null);
      return { ...position, pnl, pnlPct };
    });
}

export function summarizeClosedPositions(rows: ClosedPositionRow[]): {
  count: number;
  wins: number;
  losses: number;
  totalRealized: number;
  winRatePct: number | null;
} {
  const wins = rows.filter((row) => row.pnl != null && row.pnl > 0).length;
  const losses = rows.filter((row) => row.pnl != null && row.pnl < 0).length;
  const totalRealized = rows.reduce((sum, row) => sum + (row.pnl ?? 0), 0);
  return {
    count: rows.length,
    wins,
    losses,
    totalRealized,
    winRatePct: rows.length > 0 ? (wins / rows.length) * 100 : null,
  };
}
