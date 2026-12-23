import type React from 'react';
import { Badge, EmptyState, Pagination } from '../common';
import type { PaperSignalRecord, PaperTrade } from '../../types/paper';
import type { DecisionAction } from '../../types/analysis';
import type { UiLanguage } from '../../i18n/uiText';
import { formatUiText } from '../../i18n/uiText';
import { useUiLanguage } from '../../contexts/UiLanguageContext';
import { PAPER_TRADING_TEXT } from '../../locales/featureText';
import {
  buildDecisionActionLabelMap,
  getDecisionActionLabel,
  getDecisionActionTone,
} from '../../utils/decisionAction';
import { isStockCodeRedundantWithName } from '../../utils/stockName';

type Props = {
  /** Which list to render; the page owns the top-level tab state. */
  mode: 'signals' | 'trades';
  signals: PaperSignalRecord[];
  trades: PaperTrade[];
  signalTotal: number;
  tradeTotal: number;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  language: UiLanguage;
};

type MetaBadgeVariant = 'success' | 'danger' | 'warning' | 'info' | 'default';

// 桌面端的列模板；手机上整行折成「标题行 + 徽章/数值行」，不再是一张张独立卡片。
const SIGNAL_GRID = 'sm:grid sm:grid-cols-[4rem_minmax(0,1.6fr)_minmax(0,0.8fr)_minmax(0,1.1fr)] sm:items-center sm:gap-3';
// 成交时间跨日时会显示成「12-12 21:05」，首列留够宽度，避免在窄列里折成两行。
const TRADE_GRID = 'sm:grid sm:grid-cols-[5.5rem_minmax(0,1.4fr)_3.5rem_minmax(0,1.2fr)_minmax(0,1.1fr)_minmax(0,1.1fr)] sm:items-center sm:gap-3';

function parseDate(value?: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad2(value: number): string {
  return `${value}`.padStart(2, '0');
}

/** 行内时间：只到分钟，日期已由分组标题承担。 */
function formatClock(value?: string | null): string {
  const date = parseDate(value);
  return date ? `${pad2(date.getHours())}:${pad2(date.getMinutes())}` : '—';
}

/** 本地自然日键（YYYY-MM-DD），用于给带时区的时间戳归组。 */
function localDayKey(value?: string | null): string {
  const date = parseDate(value);
  if (!date) return 'unknown';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * 把「YYYY-MM-DD」按本地日历解析。
 * 不能直接 `new Date('2026-12-11')`：那会被当成 UTC 零点，在西半球时区会掉到前一天。
 */
function parseDayKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(key);
  if (!match) return parseDate(key);
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

/**
 * 分组标题：同年只显示「月-日 周X」，跨年时补上年份。
 */
function formatDayLabel(key: string, language: UiLanguage): string {
  const date = parseDayKey(key);
  if (!date) return '—';
  const locale = language === 'zh' ? 'zh-CN' : 'en-US';
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date);
  const monthDay = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return `${sameYear ? monthDay : `${date.getFullYear()}-${monthDay}`} ${weekday}`;
}

type DayGroup<T> = {
  key: string;
  label: string;
  items: T[];
};

/** 按自然日分组，保持接口返回的倒序；同一日期只在组头出现一次。 */
function groupByDay<T>(
  items: T[],
  getDayKey: (item: T) => string,
  language: UiLanguage,
): DayGroup<T>[] {
  const groups: DayGroup<T>[] = [];
  let current: DayGroup<T> | null = null;
  for (const item of items) {
    const key = getDayKey(item);
    if (!current || current.key !== key) {
      current = { key, label: formatDayLabel(key, language), items: [] };
      groups.push(current);
    }
    current.items.push(item);
  }
  return groups;
}

/**
 * 成交时间是记录落库的本地时刻，成交日则是模拟账本的交易会话。
 * 两者跨日时（例如盘后手动平仓、历史回放）补上日期，避免「12-11 组里出现 21:05」
 * 被理解成当天 21:05 成交。
 */
function formatTradeTime(trade: PaperTrade): string {
  const createdAt = parseDate(trade.createdAt);
  if (!createdAt) return '—';
  const dateKey = `${createdAt.getFullYear()}-${pad2(createdAt.getMonth() + 1)}-${pad2(createdAt.getDate())}`;
  const clock = `${pad2(createdAt.getHours())}:${pad2(createdAt.getMinutes())}`;
  return dateKey === trade.tradeDate ? clock : `${dateKey.slice(5)} ${clock}`;
}

const StockLabel: React.FC<{ name?: string | null; code?: string | null }> = ({ name, code }) => (
  <span className="min-w-0 truncate text-sm font-medium text-foreground">
    {name || code || '—'}
    {code && !isStockCodeRedundantWithName(name ?? null, code) ? (
      <span className="ml-1.5 font-mono text-xs font-normal text-secondary-text">{code}</span>
    ) : null}
  </span>
);

export const PaperRecordsList: React.FC<Props> = ({
  mode,
  signals,
  trades,
  signalTotal,
  tradeTotal,
  page,
  pageSize,
  onPageChange,
  language,
}) => {
  const text = PAPER_TRADING_TEXT[language];
  const { t } = useUiLanguage();
  const actionLabels = buildDecisionActionLabelMap(t);
  const dispositionMeta: Record<string, { label: string; variant: MetaBadgeVariant }> = {
    opened: { label: text.dispOpened, variant: 'success' },
    added: { label: text.dispAdded, variant: 'success' },
    closed: { label: text.dispClosed, variant: 'danger' },
    reduced: { label: text.dispReduced, variant: 'warning' },
    hold: { label: text.dispHold, variant: 'default' },
    ignored: { label: text.dispIgnored, variant: 'default' },
    // 限价单当日区间没碰到计划买点 -> 不成交（区别于数据缺失，信号已消费）。
    no_fill: { label: text.dispNoFill, variant: 'warning' },
    // 想做但没做成：这三种此前分别混在「忽略」和「维持」里，用户看到「维持」会以为
    // 系统判定无需动作，实际是买入/加仓被现金或交易单位挡住了。用 warning 而非
    // default，因为它们是「账户有约束」而不是「无需动作」。
    no_cash: { label: text.dispNoCash, variant: 'warning' },
    lot_too_small: { label: text.dispLotTooSmall, variant: 'warning' },
    no_position: { label: text.dispNoPosition, variant: 'default' },
    // 成交价已打到/贴近计划止损：计划在信号生成后失效，未开仓（信号已消费）。
    plan_invalidated: { label: text.dispPlanInvalidated, variant: 'warning' },
    // A 股 T+1：当日买入的股份当日不可卖，卖出信号被拒（信号已消费，不再重试）。
    t_plus_one: { label: text.dispTPlusOne, variant: 'warning' },
    // 组合层买入约束：持仓数已达上限 / 该标的刚止损处于冷却期。
    max_positions: { label: text.dispMaxPositions, variant: 'warning' },
    stop_loss_cooldown: { label: text.dispStopLossCooldown, variant: 'warning' },
  };
  // 成交流水 reason：区分「主动跟单」与「被动风控退出」，用徽章+颜色一眼可辨。
  // 未知值回退为原样文本，避免丢信息。
  const reasonMeta: Record<string, { label: string; variant: MetaBadgeVariant }> = {
    signal_action: { label: text.reasonSignal, variant: 'default' },
    stop_loss: { label: text.reasonStopLoss, variant: 'danger' },
    take_profit: { label: text.reasonTakeProfit, variant: 'success' },
    ambiguous_stop_loss: { label: text.reasonAmbiguous, variant: 'danger' },
  };
  const renderReason = (reason: string | null) => {
    if (!reason) return null;
    const meta = reasonMeta[reason];
    if (meta) return <Badge variant={meta.variant}>{meta.label}</Badge>;
    return <span className="text-xs text-secondary-text">{reason}</span>;
  };

  const totalPages = Math.max(1, Math.ceil((mode === 'signals' ? signalTotal : tradeTotal) / pageSize));
  const empty = mode === 'signals' ? signals.length === 0 : trades.length === 0;

  const signalGroups = mode === 'signals'
    ? groupByDay(signals, (record) => localDayKey(record.processedAt), language)
    : [];
  // 成交流水按 tradeDate（交易会话）归组，不按 createdAt：盘后手动操作与历史回放
  // 的落库时间可能晚于成交日，按落库时间分组会把这些流水挪到下一天。
  const tradeGroups = mode === 'trades'
    ? groupByDay(trades, (trade) => trade.tradeDate || localDayKey(trade.createdAt), language)
    : [];

  return (
    <div>
      {empty ? (
        <EmptyState title={text.noRecordsTitle} description={text.noRecordsDescription} />
      ) : (
        <div>
          <div className={`hidden border-b border-border/60 pb-2 text-left text-[11px] font-medium text-secondary-text sm:grid ${mode === 'signals' ? SIGNAL_GRID : TRADE_GRID}`}>
            {mode === 'signals' ? (
              <>
                <span>{text.time}</span>
                <span>{text.stock}</span>
                <span>{text.action}</span>
                <span>{text.disposition}</span>
              </>
            ) : (
              <>
                <span>{text.time}</span>
                <span>{text.stock}</span>
                <span>{text.side}</span>
                <span className="text-right">{text.quantityPrice}</span>
                <span className="text-right">{text.amount}</span>
                <span>{text.reason}</span>
              </>
            )}
          </div>

          {mode === 'signals'
            ? signalGroups.map((group) => (
              <section key={group.key}>
                <div className="flex items-baseline justify-between border-b border-border/50 pb-1.5 pt-4">
                  <h3 className="text-[11px] font-medium text-secondary-text">{group.label}</h3>
                  <span className="text-[11px] text-secondary-text/70">
                    {formatUiText(text.groupCount, { count: group.items.length })}
                  </span>
                </div>
                {group.items.map((record) => {
                  const signalAction = record.action as DecisionAction;
                  const actionLabel = getDecisionActionLabel(signalAction, null, null, record.action, actionLabels)
                    ?? record.action;
                  const actionVariant = getDecisionActionTone(signalAction) as MetaBadgeVariant;
                  const disposition = dispositionMeta[record.disposition];
                  return (
                    <div
                      key={record.signalId}
                      className={`border-b border-border/40 py-2.5 transition-colors last:border-b-0 hover:bg-hover/40 sm:py-2 ${SIGNAL_GRID}`}
                    >
                      <span className="hidden text-[11px] tabular-nums text-secondary-text sm:block">
                        {formatClock(record.processedAt)}
                      </span>
                      <div className="flex items-center justify-between gap-2 sm:block">
                        <StockLabel name={record.stockName} code={record.stockCode} />
                        <span className="shrink-0 text-[11px] tabular-nums text-secondary-text sm:hidden">
                          {formatClock(record.processedAt)}
                        </span>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 sm:contents">
                        <Badge variant={actionVariant} className="justify-self-start">{actionLabel}</Badge>
                        <Badge variant={disposition?.variant ?? 'default'} className="justify-self-start">
                          {disposition?.label ?? record.disposition}
                        </Badge>
                      </div>
                    </div>
                  );
                })}
              </section>
            ))
            : tradeGroups.map((group) => (
              <section key={group.key}>
                <div className="flex items-baseline justify-between border-b border-border/50 pb-1.5 pt-4">
                  <h3 className="text-[11px] font-medium text-secondary-text">{group.label}</h3>
                  <span className="text-[11px] text-secondary-text/70">
                    {formatUiText(text.groupCount, { count: group.items.length })}
                  </span>
                </div>
                {group.items.map((trade, index) => {
                  const isBuy = trade.side === 'buy';
                  const amount = trade.amount ?? (trade.price != null ? trade.price * trade.quantity : null);
                  return (
                    <div
                      key={`${trade.tradeDate}-${trade.stockCode}-${index}`}
                      className={`border-b border-border/40 py-2.5 transition-colors last:border-b-0 hover:bg-hover/40 sm:py-2 ${TRADE_GRID}`}
                    >
                      <span className="hidden text-[11px] tabular-nums text-secondary-text sm:block">
                        {formatTradeTime(trade)}
                      </span>
                      <div className="flex items-center justify-between gap-2 sm:block">
                        <StockLabel name={trade.stockName} code={trade.stockCode} />
                        <span className="shrink-0 text-[11px] tabular-nums text-secondary-text sm:hidden">
                          {formatTradeTime(trade)}
                        </span>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 sm:contents">
                        <Badge variant={isBuy ? 'success' : 'danger'} className="justify-self-start">
                          {isBuy ? text.buy : text.sell}
                        </Badge>
                        <span className="text-xs tabular-nums text-secondary-text sm:text-right">
                          {trade.quantity} × {trade.price ?? '—'}
                        </span>
                        <span className="text-xs tabular-nums text-foreground sm:text-right">
                          {amount == null
                            ? '—'
                            : `${isBuy ? '-' : '+'}${amount.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`}
                          {/* 费用只在真的收了才显示，避免旧记录（fee=0）挂一堆 0 值噪声。 */}
                          {trade.fee > 0 ? (
                            <span className="ml-1 text-[11px] text-secondary-text">
                              {text.fee} {trade.fee.toFixed(2)}
                            </span>
                          ) : null}
                        </span>
                        <span className="flex items-center">
                          {renderReason(trade.reason)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </section>
            ))}
        </div>
      )}

      {!empty && totalPages > 1 && (
        <div className="mt-4 flex justify-end">
          <Pagination
            currentPage={page}
            totalPages={totalPages}
            onPageChange={onPageChange}
          />
        </div>
      )}
    </div>
  );
};
