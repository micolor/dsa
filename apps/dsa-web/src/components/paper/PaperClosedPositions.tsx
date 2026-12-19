import type React from 'react';
import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Badge, Button } from '../common';
import type { PaperPosition } from '../../types/paper';
import type { UiLanguage } from '../../i18n/uiText';
import { formatUiText } from '../../i18n/uiText';
import { PAPER_TRADING_TEXT } from '../../locales/featureText';
import { pnlToneClass } from '../../utils/pnlTone';
import { isStockCodeRedundantWithName } from '../../utils/stockName';

type Props = {
  positions: PaperPosition[];
  language: UiLanguage;
  /** 点击/回车打开持仓详情；不传时整行保持只读。 */
  onSelect?: (position: PaperPosition) => void;
};

type ClosedRow = PaperPosition & {
  pnl: number | null;
  pnlPct: number | null;
};

function buildRows(positions: PaperPosition[]): ClosedRow[] {
  return positions
    .filter((position) => position.status === 'closed')
    .map((position) => {
      const { avgCost: cost, currentPrice: close, quantity } = position;
      // 已实现盈亏以后端为准（含卖出佣金/印花税）。旧接口/老数据拿不到时退回
      // 估计值，但 `(close - cost) * qty` 只含买入费，会每笔多算一份卖出费。
      const pnl = position.realizedPnl ?? (cost != null && close != null ? (close - cost) * quantity : null);
      const pnlPct = position.realizedPnlPct ?? (cost != null && close != null && cost !== 0
        ? ((close - cost) / cost) * 100
        : null);
      return { ...position, pnl, pnlPct };
    });
}

/** 已平仓账本默认展示的条数；更多的行用「查看全部」展开，避免整块表格被限高后出现内层滚动。 */
const CLOSED_PREVIEW = 8;

/**
 * Closed-position ledger shown below the open positions inside the same tab.
 *
 * 以前这里是一个限高内滚的表格：几十笔已平仓会挤在 320px 里，滚动条套在页面
 * 滚动条里很难操作。现在默认展示最近 8 笔，其余按需展开，页面高度只由用户
 * 自己的选择决定。
 */
export const PaperClosedPositions: React.FC<Props> = ({ positions, language, onSelect }) => {
  const [expanded, setExpanded] = useState(false);
  // 复盘时最常问的是「哪些亏了」：给账本加一个客户端筛选，不用靠翻页找。
  const [outcome, setOutcome] = useState<'all' | 'win' | 'loss'>('all');
  const text = PAPER_TRADING_TEXT[language];
  const rows = buildRows(positions);
  if (rows.length === 0) return null;

  const wins = rows.filter((row) => row.pnl != null && row.pnl > 0).length;
  const losses = rows.filter((row) => row.pnl != null && row.pnl < 0).length;
  const filteredRows = outcome === 'all'
    ? rows
    : rows.filter((row) => (outcome === 'win' ? (row.pnl ?? 0) > 0 : (row.pnl ?? 0) < 0));
  const visibleRows = expanded ? filteredRows : filteredRows.slice(0, CLOSED_PREVIEW);
  const totalRealized = rows.reduce((sum, row) => sum + (row.pnl ?? 0), 0);
  const winRate = `${((wins / rows.length) * 100).toFixed(1)}%`;

  const outcomeFilters = [
    { key: 'all', label: text.filterAll, count: rows.length },
    { key: 'win', label: text.filterWins, count: wins },
    { key: 'loss', label: text.filterLosses, count: losses },
  ] as const;

  return (
    <div className="mt-5 border-t border-border/60 pt-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h3 className="text-sm font-semibold text-foreground">
          {text.closedPositions}
          <span className="ml-1.5 text-xs font-normal text-secondary-text">({rows.length})</span>
        </h3>
        <span className="text-xs text-secondary-text">
          {text.winRate} <span className="font-medium text-foreground">{winRate}</span>
        </span>
        <span className="text-xs text-secondary-text">
          {text.totalRealized}{' '}
          <span className={`font-medium tabular-nums ${pnlToneClass(totalRealized) || 'text-foreground'}`}>
            {totalRealized > 0 ? '+' : ''}
            {totalRealized.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}
          </span>
        </span>
        <div className="ml-auto inline-flex items-center gap-0.5 rounded-lg border border-border/60 bg-base/40 p-0.5">
          {outcomeFilters.map(({ key, label, count }) => (
            <button
              key={key}
              type="button"
              aria-pressed={outcome === key}
              onClick={() => setOutcome(key)}
              className={`rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                outcome === key
                  ? 'bg-[var(--nav-active-bg)] text-[hsl(var(--primary))]'
                  : 'text-secondary-text hover:text-foreground'
              }`}
            >
              {label}
              <span className="ml-1 tabular-nums opacity-60">{count}</span>
            </button>
          ))}
        </div>
      </div>

      {filteredRows.length === 0 ? (
        <div className="mt-3 rounded-xl border border-dashed border-border/60 px-3 py-6 text-center text-xs text-secondary-text">
          {text.noMatchingClosed}
        </div>
      ) : (
        <div className="mt-3 overflow-x-auto rounded-xl border border-border/60">
          {/* 手机上只保留「标的 / 成本 → 平仓 / 已实现盈亏 / 盈亏率」：数量在窄屏会把
              表格撑到横向滚动，而结果才是复盘时先要看的。sm 以上补回数量列。 */}
          <table className="w-full text-sm sm:min-w-[36rem]">
            <thead className="bg-base/40 text-left text-[11px] font-medium text-secondary-text">
              <tr>
                <th className="px-2 py-2 font-medium sm:px-3">{text.stock}</th>
                <th className="hidden px-2 py-2 text-right font-medium sm:table-cell sm:px-3">{text.quantity}</th>
                <th className="px-2 py-2 text-right font-medium sm:px-3">{text.avgCost} → {text.closePrice}</th>
                <th className="px-2 py-2 text-right font-medium sm:px-3">{text.realizedPnl}</th>
                <th className="px-2 py-2 text-right font-medium sm:px-3">{text.pnlPct}</th>
                <th className="w-8 px-1 py-2 sm:px-2">
                  <span className="sr-only">{text.viewDetail}</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {visibleRows.map((row, index) => {
                const tone = row.pnl == null || row.pnl === 0
                  ? 'text-secondary-text'
                  : pnlToneClass(row.pnl);
                return (
                  <tr
                    // 同一代码可能有多轮平仓记录，stockCode 不再唯一。
                    key={`${row.stockCode}-${row.entryDate ?? ''}-${index}`}
                    onClick={onSelect ? () => onSelect(row) : undefined}
                    className={`transition-colors hover:bg-hover/40 ${onSelect ? 'cursor-pointer' : ''}`}
                  >
                    <td className="px-2 py-2.5 sm:px-3">
                      <div className="flex flex-wrap items-center gap-x-2">
                        <span className="font-medium text-foreground">{row.stockName || row.stockCode}</span>
                        {isStockCodeRedundantWithName(row.stockName, row.stockCode) ? null : (
                          <span className="font-mono text-[11px] text-secondary-text">{row.stockCode}</span>
                        )}
                        <Badge variant="default" className="hidden sm:inline-flex">{text.closed}</Badge>
                      </div>
                      {row.entryDate ? (
                        /* 手机端列宽有限，建仓日先在桌面展示；窄屏优先保证「标的 / 结果」两行可扫。 */
                        <div className="mt-0.5 hidden text-[11px] text-secondary-text sm:block">
                          {text.entryDate} {row.entryDate}
                        </div>
                      ) : null}
                    </td>
                    <td className="hidden px-2 py-2.5 text-right tabular-nums text-secondary-text sm:table-cell sm:px-3">{row.quantity}</td>
                    <td className="px-2 py-2.5 text-right tabular-nums text-secondary-text sm:px-3">
                      {row.avgCost?.toFixed(2) ?? '-'}
                      <span className="mx-1 text-secondary-text/60">→</span>
                      {row.currentPrice?.toFixed(2) ?? '-'}
                    </td>
                    <td className={`px-2 py-2.5 text-right tabular-nums sm:px-3 ${tone}`}>
                      {row.pnl == null
                        ? '-'
                        : `${row.pnl > 0 ? '+' : ''}${row.pnl.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`}
                    </td>
                    <td className={`px-2 py-2.5 text-right tabular-nums sm:px-3 ${tone}`}>
                      {row.pnlPct == null ? '-' : `${row.pnlPct > 0 ? '+' : ''}${row.pnlPct.toFixed(2)}%`}
                    </td>
                    <td className="px-1 py-2.5 text-right sm:px-2">
                      {onSelect ? (
                        <button
                          type="button"
                          aria-label={`${text.viewDetail} ${row.stockName || row.stockCode}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onSelect(row);
                          }}
                          className="rounded-md p-1 text-secondary-text transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan/20"
                        >
                          <ChevronRight className="h-4 w-4" aria-hidden="true" />
                        </button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {filteredRows.length > CLOSED_PREVIEW ? (
        <div className="mt-2 flex justify-center">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? text.collapse : formatUiText(text.showAllClosed, { count: filteredRows.length })}
          </Button>
        </div>
      ) : null}
    </div>
  );
};
