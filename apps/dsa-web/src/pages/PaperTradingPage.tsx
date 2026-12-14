import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, ListChecks, Play, RefreshCw, Sparkles, Wallet } from 'lucide-react';
import { paperApi } from '../api/paper';
import { getParsedApiError, type ParsedApiError } from '../api/error';
import { AppPage, Badge, Button, Card, DatePicker, EmptyState, useToastSync } from '../components/common';
import { EquityCurveChart } from '../components/paper/EquityCurveChart';
import { PaperClosedPositions } from '../components/paper/PaperClosedPositions';
import { PaperMetricsCards } from '../components/paper/PaperMetricsCards';
import { PaperOpenPositions } from '../components/paper/PaperOpenPositions';
import { PaperRecordsList } from '../components/paper/PaperRecordsList';
import { useUiLanguage } from '../contexts/UiLanguageContext';
import { formatUiText } from '../i18n/uiText';
import { PAPER_TRADING_TEXT } from '../locales/featureText';
import type { PaperAccount, PaperPosition, PaperSignalRecord, PaperSnapshot, PaperTrade } from '../types/paper';

const PAGE_SIZE = 20;

const TAB_ITEMS = [
  { key: 'positions', labelKey: 'positionsTitle', icon: Wallet },
  { key: 'signals', labelKey: 'signalTab', icon: ListChecks },
  { key: 'trades', labelKey: 'tradeTab', icon: ArrowLeftRight },
] as const;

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
  const latestPoint = curve.length > 0 ? curve[curve.length - 1] : null;
  const statusLabel = account?.status === 'active'
    ? text.statusActive
    : account?.status === 'archived'
      ? text.statusArchived
      : account?.status;
  const summary = activeSection === 'positions'
    ? formatUiText(text.positionsSummary, { open: openPositions.length, closed: closedPositions.length })
    : formatUiText(text.totalCount, { total: activeSection === 'signals' ? signalTotal : tradeTotal });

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

  if (isLoading) {
    return (
      <AppPage className="flex min-h-[60vh] items-center justify-center">
        <div className="home-spinner h-10 w-10 animate-spin border-[3px]" />
      </AppPage>
    );
  }

  if (error && !account) {
    return (
      <AppPage className="flex min-h-[60vh] items-center justify-center">
        <EmptyState
          title={text.loadErrorTitle}
          description={error.message || text.loadErrorDescription}
          action={(
            <Button type="button" variant="secondary" onClick={() => void loadStatic()}>
              {t('common.retry')}
            </Button>
          )}
          className="w-full max-w-lg border-0 bg-transparent shadow-none"
        />
      </AppPage>
    );
  }

  return (
    <AppPage className="space-y-4 pb-12">
      <Card padding="none" className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-border/60 px-4 py-3.5 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <h2 className="text-sm font-semibold text-foreground">{account?.name || text.account}</h2>
            {account ? (
              <Badge variant={account.status === 'active' ? 'success' : 'default'}>{statusLabel}</Badge>
            ) : null}
            {account ? (
              <span className="text-[11px] text-secondary-text">
                {text.initialCapital}{' '}
                <span className="font-medium tabular-nums text-foreground">
                  {account.initialCapital.toLocaleString('zh-CN')}
                </span>
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="gap-1.5"
              onClick={() => window.location.assign('/research/signals')}
            >
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              <span>{t('layout.nav.decisionSignals')}</span>
            </Button>
            <DatePicker
              value={backfillFrom}
              onChange={setBackfillFrom}
              placeholder={text.backfillDatePlaceholder}
              /* 占位符与右侧按钮文案不同，但仍给日期框独立名字，避免读屏把相邻控件念成同一个。 */
              ariaLabel={text.backfillAria}
              disabled={isActioning}
              className="h-9 w-40"
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleBackfill}
              disabled={isActioning || !backfillFrom}
            >
              {isActioning ? text.backfilling : text.backfill}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleRefresh}
              disabled={isActioning}
              className="gap-1.5"
            >
              <RefreshCw className={`h-4 w-4 ${isActioning ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>{text.refresh}</span>
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => void handleAutoTrade()}
              disabled={isActioning}
              className="gap-1.5"
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              <span>{isActioning ? text.autoTrading : text.autoTrade}</span>
            </Button>
          </div>
        </div>

        <PaperMetricsCards snapshot={snapshot} language={language} />
      </Card>

      <Card padding="md">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">{text.equityCurve}</h2>
          {latestPoint ? (
            <span className="text-[11px] text-secondary-text">
              {text.totalAssets}{' '}
              <span className="font-medium tabular-nums text-foreground">
                {latestPoint.netValue.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}
              </span>
            </span>
          ) : null}
        </div>
        <div className="mt-3">
          <EquityCurveChart points={curve} language={language} />
        </div>
        {/* 口径说明：模拟盘无币种维度，跨市场按 1:1 记账；不写明会让人把这里
            的收益当成跨市场真实收益，而实盘持仓页是分币种折算的。 */}
        <p className="mt-3 text-[11px] leading-5 text-secondary-text/80">{text.currencyNote}</p>
      </Card>

      <Card padding="none" className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border/60 px-4 py-3 sm:px-5">
          {/* 手机上三个 Tab 平分整行，避免分组宽度超过卡片后被右侧计数挤出边界。 */}
          <div className="grid w-full grid-cols-3 items-center gap-1 rounded-xl border border-border/60 bg-base/40 p-1 sm:inline-flex sm:w-auto">
            {TAB_ITEMS.map(({ key, labelKey, icon: Icon }) => (
              <button
                key={key}
                type="button"
                onClick={() => handleTabChange(key)}
                // 选中态只体现在配色上，读屏听不出当前是哪个 Tab；这里补上 aria-pressed。
                aria-pressed={activeSection === key}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs transition-colors ${
                  activeSection === key
                    ? 'bg-[var(--nav-active-bg)] text-[hsl(var(--primary))]'
                    : 'text-secondary-text hover:text-foreground'
                }`}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{text[labelKey]}</span>
              </button>
            ))}
          </div>
          <span className="text-[11px] text-secondary-text">{summary}</span>
        </div>

        <div className="p-4 sm:p-5">
          {activeSection === 'positions' ? (
            <>
              <PaperOpenPositions
                positions={openPositions}
                language={language}
                netValue={snapshot?.netValue ?? null}
                hasClosed={closedPositions.length > 0}
              />
              <PaperClosedPositions positions={closedPositions} language={language} />
            </>
          ) : (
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
          )}
        </div>
      </Card>
    </AppPage>
  );
};

export default PaperTradingPage;
