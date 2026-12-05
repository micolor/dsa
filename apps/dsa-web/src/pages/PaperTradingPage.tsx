import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { paperApi } from '../api/paper';
import { getParsedApiError, type ParsedApiError } from '../api/error';
import { Badge, Button, DatePicker, EmptyState, useToastSync } from '../components/common';
import { EquityCurveChart } from '../components/paper/EquityCurveChart';
import { PaperMetricsCards } from '../components/paper/PaperMetricsCards';
import { PaperRecordsList } from '../components/paper/PaperRecordsList';
import { useUiLanguage } from '../contexts/UiLanguageContext';
import { formatUiText } from '../i18n/uiText';
import { isStockCodeRedundantWithName } from '../utils/stockName';
import { pnlToneClass } from '../utils/pnlTone';
import { PAPER_TRADING_TEXT } from '../locales/featureText';
import type { PaperAccount, PaperPosition, PaperSignalRecord, PaperSnapshot, PaperTrade } from '../types/paper';

const PAGE_SIZE = 20;

export const PaperTradingPage: React.FC = () => {
  const { language, t } = useUiLanguage();
  const text = PAPER_TRADING_TEXT[language];

  const [snapshot, setSnapshot] = useState<PaperSnapshot | null>(null);
  const [account, setAccount] = useState<PaperAccount | null>(null);
  const [positions, setPositions] = useState<PaperPosition[]>([]);
  const [curve, setCurve] = useState<Array<{ tradeDate: string; netValue: number; returnPct: number | null }>>([]);
  const [signals, setSignals] = useState<PaperSignalRecord[]>([]);
  const [signalTotal, setSignalTotal] = useState(0);
  const [trades, setTrades] = useState<PaperTrade[]>([]);
  const [tradeTotal, setTradeTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [isLoading, setIsLoading] = useState(true);
  const [isActioning, setIsActioning] = useState(false);
  const [error, setError] = useState<ParsedApiError | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [backfillFrom, setBackfillFrom] = useState('');
  const [activeSection, setActiveSection] = useState<'positions' | 'signals' | 'trades'>('positions');

  useEffect(() => {
    document.title = text.documentTitle;
  }, [text.documentTitle]);

  // 静态数据（账户/持仓/净值曲线）：只在首次进入、手动刷新、回填后拉取一次。
  // account 响应内嵌 snapshot（types/paper.ts PaperAccount.snapshot），
  // 用它填充指标卡，省掉一次独立的 /snapshot 请求。
  const loadStatic = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const [pos, curveData, acct] = await Promise.all([
        paperApi.getPositions(),
        paperApi.getEquityCurve(),
        paperApi.getAccount(),
      ]);
      setPositions(pos);
      setCurve(curveData);
      setAccount(acct);
      setSnapshot(acct.snapshot);
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setIsLoading(false);
    }
  }, []);

  // 各 Tab 的列表：持仓来自静态 positions（无需额外请求），信号/成交按需拉取。
  // 切 Tab 或翻页只拉当前 Tab 对应的列表，避免整页 6 个请求重发。
  // 只有最后一次发出的请求可以写状态：快速翻页时旧页的响应可能后到，
  // 落地就会变成「分页器高亮第 N 页、行内容是第 M 页的」。
  const listSeqRef = useRef(0);

  const loadList = useCallback(async (section: 'positions' | 'signals' | 'trades', p: number) => {
    if (section === 'positions') {
      return;
    }
    listSeqRef.current += 1;
    const seq = listSeqRef.current;
    try {
      if (section === 'signals') {
        const data = await paperApi.getSignals(p, PAGE_SIZE);
        if (seq !== listSeqRef.current) {
          return;
        }
        setSignals(data.items);
        setSignalTotal(data.total);
      } else {
        const data = await paperApi.getTrades(p, PAGE_SIZE);
        if (seq !== listSeqRef.current) {
          return;
        }
        setTrades(data.items);
        setTradeTotal(data.total);
      }
    } catch (err) {
      if (seq !== listSeqRef.current) {
        return;
      }
      setError(getParsedApiError(err));
    }
  }, []);

  useEffect(() => {
    void loadStatic();
  }, [loadStatic]);

  const handleTabChange = useCallback((key: 'positions' | 'signals' | 'trades') => {
    setActiveSection(key);
    // Each top-level tab has its own list, so pagination resets when switching.
    setPage(1);
    void loadList(key, 1);
  }, [loadList]);

  const handlePageChange = useCallback((p: number) => {
    setPage(p);
    void loadList(activeSection, p);
  }, [activeSection, loadList]);

  const handleRefresh = useCallback(async () => {
    setIsActioning(true);
    setError(null);
    try {
      const result = await paperApi.refresh();
      setToast(result.status === 'data_unavailable' ? text.refreshPartial : text.refreshDone);
      await loadStatic();
      await loadList(activeSection, page);
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setIsActioning(false);
    }
  }, [loadStatic, loadList, activeSection, page, text.refreshDone, text.refreshPartial]);

  const handleBackfill = useCallback(async () => {
    if (!backfillFrom) return;
    setIsActioning(true);
    setError(null);
    try {
      const result = await paperApi.backfill(backfillFrom);
      let message = formatUiText(text.backfillDone, { count: result.signalsReplayed });
      if (result.signalsUnavailable) {
        message += formatUiText(text.backfillSkipped, { count: result.signalsUnavailable });
      }
      setToast(message);
      setBackfillFrom('');
      await loadStatic();
      await loadList(activeSection, page);
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setIsActioning(false);
    }
  }, [backfillFrom, loadStatic, loadList, activeSection, page, text.backfillDone, text.backfillSkipped]);

  const handleAutoTrade = useCallback(async () => {
    setIsActioning(true);
    setError(null);
    try {
      const result = await paperApi.autoTrade();
      const doneText = formatUiText(text.autoTradeDone, { count: result.processed });
      setToast(
        result.deferred > 0
          ? `${doneText}；${formatUiText(text.autoTradeDeferred, { count: result.deferred })}`
          : doneText,
      );
      await loadStatic();
      await loadList(activeSection, page);
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setIsActioning(false);
    }
  }, [loadStatic, loadList, activeSection, page, text.autoTradeDone, text.autoTradeDeferred]);

  const openPositions = positions.filter((p) => p.status === 'open');
  const closedPositions = positions.filter((p) => p.status === 'closed');
  const closedStats = (() => {
    const items = closedPositions.map((p) => {
      const cost = p.avgCost;
      const close = p.currentPrice;
      const qty = p.quantity;
      // 已实现盈亏以后端为准（含卖出佣金/印花税）。旧接口/老数据拿不到时退回估计值，
      // 但 `(close - cost) * qty` 只含买入费，会每笔多算一份卖出费。
      const pnl = p.realizedPnl ?? (cost != null && close != null ? (close - cost) * qty : null);
      const pnlPct = p.realizedPnlPct ?? (cost != null && close != null && cost !== 0
        ? ((close - cost) / cost) * 100
        : null);
      return { ...p, pnl, pnlPct };
    });
    const wins = items.filter((i) => i.pnl != null && i.pnl > 0).length;
    const totalRealized = items.reduce((sum, i) => sum + (i.pnl ?? 0), 0);
    return { items, wins, totalRealized, count: items.length };
  })();

  // 成功提示（回填 / 刷新）几秒后自动消失；鼠标悬停或键盘焦点停留在其上时暂停计时。
  useToastSync('paper-trading-toast', toast, (message) => ({
    variant: 'success',
    message,
    autoDismissMs: 3200,
    onDismiss: () => setToast(null),
  }));

  // 页面级错误是持续型提示：送右上角但不自动消失。
  useToastSync('paper-trading-error', error, (parsed) => ({
    error: parsed,
    onDismiss: () => setError(null),
  }));

  return (
    <div className="flex h-[calc(100vh-4rem)] w-full flex-col overflow-hidden px-3 pb-4 pt-4 sm:h-[calc(100vh-4.5rem)] md:px-4">
      <div className="flex-1 min-h-0 space-y-4 overflow-y-auto">
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1.5">
        <div className="min-w-0">
          <p className="text-xs leading-5 text-muted-text">{text.description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <DatePicker
            value={backfillFrom}
            onChange={setBackfillFrom}
            placeholder={text.backfill}
            /* 占位符与右侧按钮文案同字面，不单独给名字读屏会把两个控件念成同一个。 */
            ariaLabel={text.backfillAria}
            className="h-9 w-44"
          />
          <button
            type="button"
            onClick={handleBackfill}
            disabled={isActioning || !backfillFrom}
            className="home-surface-button h-9 rounded-lg px-3 text-xs text-secondary-text hover:text-foreground disabled:opacity-50"
          >
            {isActioning ? text.backfilling : text.backfill}
          </button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => window.location.assign('/research/signals')}
          >
            {t('layout.nav.decisionSignals')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void handleAutoTrade()}
            disabled={isActioning}
          >
            {isActioning ? text.autoTrading : text.autoTrade}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={handleRefresh}
            disabled={isActioning}
            className="gap-1.5"
          >
            <RefreshCw className={`h-4 w-4 ${isActioning ? 'animate-spin' : ''}`} />
            <span>{text.refresh}</span>
          </Button>
        </div>
      </div>

      {isLoading ? (
        <div className="flex h-64 items-center justify-center">
          <div className="home-spinner h-10 w-10 animate-spin border-[3px]" />
        </div>
      ) : error && !account ? (
        <EmptyState
          title={text.loadErrorTitle}
          description={error.message || text.loadErrorDescription}
          action={(
            <Button type="button" variant="secondary" onClick={() => void loadStatic()}>
              {t('common.retry')}
            </Button>
          )}
          className="bg-elevated border-border/70 border-none bg-transparent shadow-none"
        />
      ) : (
        <>
          {account ? (
            <div className="home-subpanel flex flex-wrap items-center gap-x-5 gap-y-1 px-4 py-2.5 text-xs text-secondary-text">
              <span>
                {text.account}：<span className="font-medium text-foreground">{account.name}</span>
              </span>
              <span>
                {text.initialCapital}：<span className="font-medium tabular-nums text-foreground">{account.initialCapital.toLocaleString('zh-CN')}</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                {text.accountStatus}：
                <Badge variant={account.status === 'active' ? 'success' : 'default'}>{account.status}</Badge>
              </span>
            </div>
          ) : null}

          <PaperMetricsCards snapshot={snapshot} language={language} />

          {/* 口径说明：模拟盘无币种维度，跨市场按 1:1 记账；不写明会让人把这里
              的收益当成跨市场真实收益，而实盘持仓页是分币种折算的。 */}
          <p className="text-xs text-secondary-text">{text.currencyNote}</p>

          <div className="home-subpanel p-4">
            <h2 className="mb-3 text-sm font-semibold text-foreground">{text.equityCurve}</h2>
            <EquityCurveChart points={curve} language={language} />
          </div>

          <div className="flex w-fit items-center gap-1 rounded-xl border border-subtle bg-base/40 p-1">
            {([['positions', text.positionsTitle], ['signals', text.signalTab], ['trades', text.tradeTab]] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => handleTabChange(key)}
                // 选中态只体现在配色上，读屏听不出当前是哪个 Tab；这里补上 aria-pressed。
                aria-pressed={activeSection === key}
                className={`rounded-lg px-3 py-1.5 text-xs transition-colors ${
                  activeSection === key
                    ? 'bg-[var(--nav-active-bg)] text-[hsl(var(--primary))]'
                    : 'text-secondary-text hover:text-foreground'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {activeSection === 'positions' ? (
          <>
          <div className="home-subpanel p-4">
            {openPositions.length === 0 ? (
              <EmptyState title={text.noPositionsTitle} description={text.noPositionsDescription} />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-secondary-text">
                      <th className="py-2 pr-3 font-medium">{text.stock}</th>
                      <th className="py-2 pr-3 font-medium">{text.quantity}</th>
                      <th className="py-2 pr-3 font-medium">{text.avgCost}</th>
                      <th className="py-2 pr-3 font-medium">{text.currentPrice}</th>
                      <th className="py-2 pr-3 font-medium">{text.marketValue}</th>
                      <th className="py-2 pr-3 font-medium">{text.unrealizedPnl}</th>
                      <th className="py-2 pr-3 font-medium">{text.pnlPct}</th>
                      <th className="py-2 pr-3 font-medium">{text.stopLoss}</th>
                      <th className="py-2 pr-3 font-medium">{text.toStopLoss}</th>
                      <th className="py-2 pr-3 font-medium">{text.targetPrice}</th>
                      <th className="py-2 pr-3 font-medium">{text.toTarget}</th>
                      <th className="py-2 pr-3 font-medium">{text.status}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {openPositions.map((p) => {
                      const cost = p.avgCost;
                      const price = p.currentPrice;
                      const qty = p.quantity;
                      const pnl = cost != null && price != null ? (price - cost) * qty : null;
                      const pnlPct = cost != null && price != null && cost !== 0
                        ? ((price - cost) / cost) * 100
                        : null;
                      const toStop = p.stopLoss != null && price != null && price !== 0
                        ? ((price - p.stopLoss) / price) * 100
                        : null;
                      const toTarget = p.targetPrice != null && price != null && price !== 0
                        ? ((p.targetPrice - price) / price) * 100
                        : null;
                      const pnlTone = pnl == null || pnl === 0
                        ? 'text-secondary-text'
                        : pnlToneClass(pnl);
                      const signedPnl = pnl != null
                        ? `${pnl > 0 ? '+' : ''}${pnl.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`
                        : '-';
                      const signedPct = pnlPct != null
                        ? `${pnlPct > 0 ? '+' : ''}${pnlPct.toFixed(2)}%`
                        : '-';
                      const stopText = toStop != null ? `${toStop.toFixed(1)}%` : '-';
                      const targetText = toTarget != null ? `${toTarget.toFixed(1)}%` : '-';
                      return (
                        <tr key={p.stockCode} className="border-t border-border/60">
                          <td className="py-2 pr-3 font-medium text-foreground">
                            {p.stockName || p.stockCode}
                            {isStockCodeRedundantWithName(p.stockName, p.stockCode) ? null : (
                              <span className="ml-1.5 font-mono text-xs text-secondary-text">{p.stockCode}</span>
                            )}
                          </td>
                          <td className="py-2 pr-3 text-secondary-text">{qty}</td>
                          <td className="py-2 pr-3 text-secondary-text">{cost?.toFixed(2)}</td>
                          <td className="py-2 pr-3 text-secondary-text">{price?.toFixed(2)}</td>
                          <td className="py-2 pr-3 text-secondary-text">{p.marketValue?.toLocaleString('zh-CN')}</td>
                          <td className={`py-2 pr-3 tabular-nums ${pnlTone}`}>{signedPnl}</td>
                          <td className={`py-2 pr-3 tabular-nums ${pnlTone}`}>{signedPct}</td>
                          <td className="py-2 pr-3 text-secondary-text">{p.stopLoss?.toFixed(2)}</td>
                          <td className="py-2 pr-3 text-secondary-text">{stopText}</td>
                          <td className="py-2 pr-3 text-secondary-text">{p.targetPrice?.toFixed(2)}</td>
                          <td className="py-2 pr-3 text-secondary-text">{targetText}</td>
                          <td className="py-2 pr-3"><Badge variant="success">{text.open}</Badge></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {closedPositions.length > 0 ? (
            <div className="home-subpanel p-4">
              <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1">
                <h2 className="text-sm font-semibold text-foreground">{text.closedPositions} ({closedStats.count})</h2>
                <span className="text-xs text-secondary-text">
                  {text.winRate}：
                  <span className="font-medium text-foreground">
                    {closedStats.count > 0 ? `${((closedStats.wins / closedStats.count) * 100).toFixed(1)}%` : '-'}
                  </span>
                </span>
                <span className="text-xs text-secondary-text">
                  {text.totalRealized}：
                  <span className={`font-medium tabular-nums ${pnlToneClass(closedStats.totalRealized) || 'text-foreground'}`}>
                    {closedStats.totalRealized > 0 ? '+' : ''}{closedStats.totalRealized.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}
                  </span>
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-secondary-text">
                      <th className="py-2 pr-3 font-medium">{text.stock}</th>
                      <th className="py-2 pr-3 font-medium">{text.quantity}</th>
                      <th className="py-2 pr-3 font-medium">{text.avgCost}</th>
                      <th className="py-2 pr-3 font-medium">{text.closePrice}</th>
                      <th className="py-2 pr-3 font-medium">{text.realizedPnl}</th>
                      <th className="py-2 pr-3 font-medium">{text.pnlPct}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {closedStats.items.map((p) => {
                      const tone = p.pnl == null || p.pnl === 0
                        ? 'text-secondary-text'
                        : pnlToneClass(p.pnl);
                      const signedPnl = p.pnl != null
                        ? `${p.pnl > 0 ? '+' : ''}${p.pnl.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`
                        : '-';
                      const signedPct = p.pnlPct != null
                        ? `${p.pnlPct > 0 ? '+' : ''}${p.pnlPct.toFixed(2)}%`
                        : '-';
                      return (
                        <tr key={p.stockCode} className="border-t border-border/60">
                          <td className="py-2 pr-3 font-medium text-foreground">
                            {p.stockName || p.stockCode}
                            {isStockCodeRedundantWithName(p.stockName, p.stockCode) ? null : (
                              <span className="ml-1.5 font-mono text-xs text-secondary-text">{p.stockCode}</span>
                            )}
                          </td>
                          <td className="py-2 pr-3 text-secondary-text">{p.quantity}</td>
                          <td className="py-2 pr-3 text-secondary-text">{p.avgCost?.toFixed(2)}</td>
                          <td className="py-2 pr-3 text-secondary-text">{p.currentPrice?.toFixed(2)}</td>
                          <td className={`py-2 pr-3 tabular-nums ${tone}`}>{signedPnl}</td>
                          <td className={`py-2 pr-3 tabular-nums ${tone}`}>{signedPct}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
          </>
          ) : (
          <div className="home-subpanel p-4">
            <PaperRecordsList
              mode={activeSection}
              signals={signals}
              trades={trades}
              signalTotal={signalTotal}
              tradeTotal={tradeTotal}
              page={page}
              pageSize={PAGE_SIZE}
              onPageChange={handlePageChange}
              language={language}
            />
          </div>
          )}
        </>
      )}
      </div>
    </div>
  );
};

export default PaperTradingPage;
