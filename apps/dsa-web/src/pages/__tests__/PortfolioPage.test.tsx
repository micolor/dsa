import type React from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithToastHost as render } from '../../testUtils/renderWithToastHost';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decisionSignalsApi } from '../../api/decisionSignals';
import { createApiError, createParsedApiError } from '../../api/error';
import { UiLanguageProvider } from '../../contexts/UiLanguageContext';
import type { DecisionSignalItem } from '../../types/decisionSignals';
import { UI_LANGUAGE_STORAGE_KEY } from '../../utils/uiLanguage';
import PortfolioPage from '../PortfolioPage';

const {
  getAccounts,
  getSnapshot,
  getRisk,
  refreshFx,
  listImportBrokers,
  listTrades,
  listCashLedger,
  listCorporateActions,
  createTrade,
  deleteTrade,
  createCashLedger,
  deleteCashLedger,
  createCorporateAction,
  deleteCorporateAction,
  parseCsvImport,
  commitCsvImport,
  createAccount,
  deleteAccount,
  analyzePosition,
  listDecisionSignals,
  getLatestDecisionSignals,
  getLatestDecisionSignalsBatch,
  getQuote,
  listFundNavReviews,
  getFundNavReviewStats,
} = vi.hoisted(() => ({
  getAccounts: vi.fn(),
  getSnapshot: vi.fn(),
  getRisk: vi.fn(),
  refreshFx: vi.fn(),
  listImportBrokers: vi.fn(),
  listTrades: vi.fn(),
  listCashLedger: vi.fn(),
  listCorporateActions: vi.fn(),
  createTrade: vi.fn(),
  deleteTrade: vi.fn(),
  createCashLedger: vi.fn(),
  deleteCashLedger: vi.fn(),
  createCorporateAction: vi.fn(),
  deleteCorporateAction: vi.fn(),
  parseCsvImport: vi.fn(),
  commitCsvImport: vi.fn(),
  createAccount: vi.fn(),
  deleteAccount: vi.fn(),
  analyzePosition: vi.fn(),
  listDecisionSignals: vi.fn(),
  getLatestDecisionSignals: vi.fn(),
  getLatestDecisionSignalsBatch: vi.fn(),
  getQuote: vi.fn(),
  listFundNavReviews: vi.fn(),
  getFundNavReviewStats: vi.fn(),
}));

vi.mock('../../api/decisionSignals', () => ({
  decisionSignalsApi: {
    list: listDecisionSignals,
    getLatest: getLatestDecisionSignals,
    getLatestBatch: getLatestDecisionSignalsBatch,
  },
}));

vi.mock('../../api/fundNavReviews', () => ({
  fundNavReviewsApi: {
    list: listFundNavReviews,
    getStats: getFundNavReviewStats,
  },
}));

vi.mock('../../api/portfolio', () => ({
  portfolioApi: {
    getAccounts,
    getSnapshot,
    getRisk,
    refreshFx,
    listImportBrokers,
    listTrades,
    listCashLedger,
    listCorporateActions,
    createTrade,
    deleteTrade,
    createCashLedger,
    deleteCashLedger,
    createCorporateAction,
    deleteCorporateAction,
    parseCsvImport,
    commitCsvImport,
    createAccount,
    deleteAccount,
    analyzePosition,
  },
}));

vi.mock('../../api/stocks', () => ({
  stocksApi: { getQuote },
}));

// StockAutocomplete is unit-tested separately; mock it here as a controlled input
// that resolves a selected stock via onSubmit (canonical code) on Enter.
vi.mock('../../components/StockAutocomplete', () => ({
  StockAutocomplete: ({
    value,
    onChange,
    onSubmit,
    onEnterSubmit,
    ariaLabel,
    placeholder,
  }: {
    value: string;
    onChange: (v: string) => void;
    onSubmit: (code: string) => void;
    onEnterSubmit?: () => void;
    ariaLabel?: string;
    placeholder?: string;
  }) => (
    <input
      data-testid="trade-symbol"
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          // Mirror the real component: a canonical code (contains '.') means the
          // value is already resolved and no suggestion is highlighted, so Enter
          // submits the surrounding form (onEnterSubmit). Otherwise Enter selects
          // a highlighted suggestion (onSubmit with the canonical code).
          if (value.includes('.') && onEnterSubmit) onEnterSubmit();
          else onSubmit('600519.SH');
        }
      }}
    />
  ),
}));

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AreaChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  PieChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Pie: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Tooltip: () => null,
  Legend: () => null,
  Cell: () => null,
}));

type AccountItem = {
  id: number;
  name: string;
  market?: 'cn' | 'hk' | 'us' | 'jp' | 'kr' | 'tw';
  baseCurrency?: string;
};

function makeAccounts(items: AccountItem[] = [{ id: 1, name: 'Main' }]) {
  return {
    accounts: items.map((item) => ({
      id: item.id,
      name: item.name,
      broker: 'Demo',
      market: item.market ?? 'us',
      baseCurrency: item.baseCurrency ?? 'CNY',
      isActive: true,
      ownerId: null,
      createdAt: '2026-03-19T00:00:00Z',
      updatedAt: '2026-03-19T00:00:00Z',
    })),
  };
}

function makeSnapshot(options: {
  accountId?: number;
  fxStale?: boolean;
  accountCount?: number;
  dataQuality?: string;
  limitations?: string[];
  positions?: Array<Record<string, unknown>>;
} = {}) {
  const accountId = options.accountId ?? 1;
  return {
    asOf: '2026-03-19',
    costMethod: 'fifo' as const,
    currency: 'CNY',
    accountCount: options.accountCount ?? 1,
    totalCash: 1000,
    totalMarketValue: 2000,
    totalEquity: 3000,
    realizedPnl: 0,
    unrealizedPnl: 0,
    feeTotal: 0,
    taxTotal: 0,
    fxStale: options.fxStale ?? true,
    dataQuality: options.dataQuality ?? 'ok',
    limitations: options.limitations ?? [],
    accounts: [
      {
        accountId,
        accountName: `Account ${accountId}`,
        ownerId: null,
        broker: 'Demo',
        market: 'us',
        baseCurrency: 'CNY',
        asOf: '2026-03-19',
        costMethod: 'fifo' as const,
        totalCash: 1000,
        totalMarketValue: 2000,
        totalEquity: 3000,
        realizedPnl: 0,
        unrealizedPnl: 0,
        feeTotal: 0,
        taxTotal: 0,
        fxStale: options.fxStale ?? true,
        positions: options.positions ?? [],
      },
    ],
  };
}

function makePosition(overrides: Record<string, unknown> = {}) {
  return {
    symbol: '600519',
    market: 'cn',
    currency: 'CNY',
    quantity: 1,
    avgCost: 1500,
    totalCost: 1500,
    lastPrice: 1600,
    marketValueBase: 1600,
    unrealizedPnlBase: 100,
    unrealizedPnlPct: 6.67,
    valuationCurrency: 'CNY',
    priceSource: 'history_close',
    priceDate: '2026-06-17',
    priceStale: false,
    priceAvailable: true,
    ...overrides,
  };
}

function makeRisk(overrides: Record<string, unknown> = {}) {
  return {
    asOf: '2026-03-19',
    accountId: null,
    costMethod: 'fifo' as const,
    currency: 'CNY',
    thresholds: {},
    concentration: {
      totalMarketValue: 0,
      topWeightPct: 0,
      alert: false,
      topPositions: [],
    },
    sectorConcentration: {
      totalMarketValue: 0,
      topWeightPct: 0,
      alert: false,
      topSectors: [],
      coverage: {},
      errors: [],
    },
    drawdown: {
      seriesPoints: 0,
      maxDrawdownPct: 0,
      currentDrawdownPct: 0,
      alert: false,
      fxStale: false,
    },
    stopLoss: {
      nearAlert: false,
      triggeredCount: 0,
      nearCount: 0,
      items: [],
    },
    decisionSignalRisk: {
      available: true,
      total: 0,
      actions: { sell: 0, reduce: 0, alert: 0 },
      items: [],
    },
    ...overrides,
  };
}

function makeDecisionSignal(overrides: Partial<DecisionSignalItem> = {}): DecisionSignalItem {
  return {
    id: 100,
    stockCode: '600519',
    stockName: '贵州茅台',
    market: 'cn',
    sourceType: 'analysis',
    sourceReportId: 1,
    traceId: null,
    marketPhase: 'intraday',
    triggerSource: 'portfolio',
    action: 'hold',
    actionLabel: null,
    confidence: 0.7,
    score: 80,
    horizon: '3d',
    entryLow: null,
    entryHigh: null,
    stopLoss: null,
    targetPrice: null,
    invalidation: null,
    watchConditions: '观察量能',
    reason: '趋势延续',
    riskSummary: '短线回撤风险',
    catalystSummary: null,
    evidence: undefined,
    dataQualitySummary: undefined,
    planQuality: 'partial',
    status: 'active',
    expiresAt: null,
    createdAt: '2026-06-17T08:00:00',
    updatedAt: '2026-06-17T08:00:00',
    metadata: undefined,
    ...overrides,
  };
}

function deferredPromise<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForInitialLoad() {
  await waitFor(() => expect(getAccounts).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(getRisk).toHaveBeenCalledTimes(1));
  // 事件流水改成弹窗内懒加载后，首屏不再请求；需要断言的测试自己打开弹窗再等。
}

/**
 * 通过自定义 <Select> 触发按钮选择某个下拉项（替代原先的原生 select change）。
 * selectTriggerIndex：页面上 aria-haspopup="listbox" 的触发按钮顺序（0=账户视图，1=成本口径）。
 */
async function changeSelect(selectTriggerIndex: number, optionName: string): Promise<void> {
  const triggers = () => screen.getAllByRole('button').filter((b) => b.getAttribute('aria-haspopup') === 'listbox');
  fireEvent.click(triggers()[selectTriggerIndex]);
  fireEvent.click(await screen.findByRole('option', { name: optionName }));
}

/**
 * 定位持仓行建议单元格中的 Tooltip 触发器。
 * 持仓风险摘要原先通过原生 `title` 承载（`findByTitle` 可直接断言）；按治理规则
 * 替换为可访问 Tooltip 后，内容仅在悬停时渲染，测试需悬停展开后断言。
 */
async function getAdviceTrigger(symbol: string, index = 0): Promise<HTMLElement> {
  // 每次轮询都重新定位行：账户切换等场景会以 accountId-symbol 为 key 重建 <tr>，
  // 若只定位一次会拿到已卸载的旧行，导致永远找不到触发器。
  return await waitFor(() => {
    const row = screen.queryAllByText(symbol)[index]?.closest('tr');
    const trigger = row?.querySelector<HTMLElement>('td[class*="align-top"] span[class*="inline-flex"]');
    if (!trigger) {
      throw new Error(`advice tooltip trigger not loaded for "${symbol}"`);
    }
    return trigger;
  });
}

// 上一次展开的建议 Tooltip 触发器，用于在再次悬停前关闭，避免多个 Tooltip 并存导致断言歧义。
let lastAdviceTrigger: HTMLElement | null = null;

/** 悬停持仓行的建议单元，展开可访问 Tooltip 并返回其内容元素 */
async function revealSignalAdvice(symbol: string, index = 0): Promise<HTMLElement> {
  if (lastAdviceTrigger) {
    fireEvent.mouseLeave(lastAdviceTrigger);
  }
  const trigger = await getAdviceTrigger(symbol, index);
  fireEvent.mouseEnter(trigger);
  lastAdviceTrigger = trigger;
  return await screen.findByRole('tooltip');
}

/** 悬停建议单元并断言 Tooltip 包含指定建议文本 */
async function expectSignalAdvice(symbol: string, text: string | RegExp, index = 0): Promise<void> {
  const tooltip = await revealSignalAdvice(symbol, index);
  expect(tooltip).toHaveTextContent(text);
}

describe('PortfolioPage FX refresh', () => {
  beforeEach(() => {
    lastAdviceTrigger = null;
    vi.clearAllMocks();
    window.localStorage.clear();

    getAccounts.mockResolvedValue(makeAccounts());
    getSnapshot.mockImplementation(async ({ accountId }: { accountId?: number } = {}) => makeSnapshot({ accountId, fxStale: true }));
    getRisk.mockResolvedValue(makeRisk());
    refreshFx.mockResolvedValue({
      asOf: '2026-03-19',
      accountCount: 1,
      refreshEnabled: true,
      disabledReason: null,
      pairCount: 1,
      updatedCount: 1,
      staleCount: 0,
      errorCount: 0,
    });
    listImportBrokers.mockResolvedValue({
      brokers: [{ broker: 'huatai', aliases: [], displayName: '华泰' }],
    });
    listTrades.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
    listCashLedger.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
    listCorporateActions.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
    createTrade.mockResolvedValue({ id: 1 });
    getQuote.mockResolvedValue({
      stockCode: '600519.SH',
      stockName: '贵州茅台',
      currentPrice: 1800.5,
    });
    deleteTrade.mockResolvedValue({ deleted: 1 });
    createCashLedger.mockResolvedValue({ id: 1 });
    deleteCashLedger.mockResolvedValue({ deleted: 1 });
    createCorporateAction.mockResolvedValue({ id: 1 });
    deleteCorporateAction.mockResolvedValue({ deleted: 1 });
    parseCsvImport.mockResolvedValue({ broker: 'huatai', recordCount: 0, skippedCount: 0, errorCount: 0, records: [], errors: [] });
    commitCsvImport.mockResolvedValue({
      accountId: 1,
      recordCount: 0,
      insertedCount: 0,
      duplicateCount: 0,
      failedCount: 0,
      dryRun: true,
      errors: [],
    });
    createAccount.mockResolvedValue({ id: 1 });
    deleteAccount.mockResolvedValue({ deleted: 1 });
    analyzePosition.mockResolvedValue({
      taskId: 'task-portfolio-1',
      traceId: 'task-portfolio-1',
      status: 'pending',
      message: '分析任务已加入队列: HK00700',
      analysisPhase: 'auto',
    });
    getLatestDecisionSignals.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 1 });
    getLatestDecisionSignalsBatch.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 1 });
    listFundNavReviews.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 10 });
    getFundNavReviewStats.mockResolvedValue({
      engineVersion: 'fund-nav-v1',
      horizons: [],
      total: 0,
      anchorCount: 0,
      pending: 0,
      evaluated: 0,
      unable: 0,
      positiveRatePct: null,
      avgNavReturnPct: null,
      avgMaxDrawdownPct: null,
      unableReasons: {},
      breakdowns: { horizon: [], month: [] },
    });
  });

  function renderEnglishPage() {
    window.localStorage.setItem(UI_LANGUAGE_STORAGE_KEY, 'en');
    render(
      <UiLanguageProvider>
        <PortfolioPage realtimeRefresh={false} />
      </UiLanguageProvider>,
    );
  }

  it('uses fast portfolio valuation for page snapshot and risk loads', async () => {
    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    expect(getSnapshot).toHaveBeenCalledWith({ accountId: undefined, costMethod: 'fifo', includeRealtime: false });
    expect(getRisk).toHaveBeenCalledWith({ accountId: undefined, costMethod: 'fifo', includeRealtime: false });
  });

  it('renders stale FX status with a manual refresh button', async () => {
    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    expect(await screen.findByText('过期')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '刷新汇率' })).toBeInTheDocument();
  });

  it('mounts the fund NAV review panel collapsed without loading it', async () => {
    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    const toggle = screen.getByRole('button', { name: /基金净值复盘/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(listFundNavReviews).not.toHaveBeenCalled();
    expect(getFundNavReviewStats).not.toHaveBeenCalled();
  });

  it('shows aggregate partial valuation limitations near summary totals', async () => {
    getSnapshot.mockResolvedValueOnce(makeSnapshot({
      dataQuality: 'partial',
      limitations: ['realtime_quote_best_effort', 'fx_and_cost_basis_partial'],
    }));

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    expect(await screen.findByText('组合估值限制')).toBeInTheDocument();
    expect(screen.getByText(/实时行情为尽力获取/)).toBeInTheDocument();
    expect(screen.getByText(/汇率与成本基础为部分口径/)).toBeInTheDocument();
  });

  it('renders portfolio risk drawdown labels in English UI mode', async () => {
    renderEnglishPage();

    await waitForInitialLoad();

    expect(await screen.findByText('Drawdown monitor')).toBeInTheDocument();
    expect(screen.getByText('Max drawdown')).toBeInTheDocument();
    expect(screen.getByText('Current drawdown')).toBeInTheDocument();
    expect(screen.getByText('Stop-loss proximity warning')).toBeInTheDocument();
    expect(screen.getByText('Scope')).toBeInTheDocument();
    expect(screen.getByText('AI risk signals')).toBeInTheDocument();
    expect(screen.getByText('No defensive signals')).toBeInTheDocument();
    expect(screen.queryByText('回撤监控')).not.toBeInTheDocument();
  });

  it('renders portfolio decision signal risk summary', async () => {
    getRisk.mockResolvedValueOnce(makeRisk({
      decisionSignalRisk: {
        available: true,
        total: 2,
        actions: { sell: 1, reduce: 0, alert: 1 },
        items: [
          {
            accountId: 1,
            symbol: '600519',
            market: 'cn',
            signal: makeDecisionSignal({ id: 201, action: 'sell', actionLabel: null }),
          },
          {
            accountId: 1,
            symbol: '300750',
            market: 'cn',
            signal: makeDecisionSignal({ id: 202, stockCode: '300750', action: 'alert', actionLabel: null }),
          },
        ],
      },
    }));

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    expect(screen.getByText('AI 风险信号')).toBeInTheDocument();
    // MetricMetaRow 拆分 label/value，断言二者同处一行且值正确。
    const totalLabel = screen.getByText('风险信号');
    expect(totalLabel.closest('div')).toHaveTextContent('2');
    const actionsLabel = screen.getByText('卖出 · 减仓 · 预警');
    expect(actionsLabel.closest('div')).toHaveTextContent('1 · 0 · 1');
    expect(screen.getByText('600519 · 卖出')).toBeInTheDocument();
    expect(screen.getByText('300750 · 预警')).toBeInTheDocument();
    expect(screen.queryByText('600519 · sell')).not.toBeInTheDocument();
    expect(screen.queryByText('300750 · alert')).not.toBeInTheDocument();
  });

  it('uses the current UI language for portfolio decision signal risk action labels', async () => {
    getRisk.mockResolvedValueOnce(makeRisk({
      decisionSignalRisk: {
        available: true,
        total: 1,
        actions: { sell: 1, reduce: 0, alert: 0 },
        items: [
          {
            accountId: 1,
            symbol: '600519',
            market: 'cn',
            signal: makeDecisionSignal({ id: 203, action: 'sell', actionLabel: '卖出' }),
          },
        ],
      },
    }));

    renderEnglishPage();

    await waitForInitialLoad();

    expect(screen.getByText('AI risk signals')).toBeInTheDocument();
    expect(screen.getByText('600519 · Sell')).toBeInTheDocument();
    expect(screen.queryByText('600519 · 卖出')).not.toBeInTheDocument();
    expect(screen.queryByText('600519 · sell')).not.toBeInTheDocument();
  });

  it('renders portfolio decision signal risk fail-open state', async () => {
    getRisk.mockResolvedValueOnce(makeRisk({
      decisionSignalRisk: {
        available: false,
        total: 0,
        actions: { sell: 0, reduce: 0, alert: 0 },
        items: [],
      },
    }));

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    expect(screen.getByText('信号风险暂不可用')).toBeInTheDocument();
  });

  it('falls back to position concentration when sector data is unavailable', async () => {
    getRisk.mockResolvedValueOnce(makeRisk({
      sectorConcentration: {
        ...makeRisk().sectorConcentration,
        topSectors: [],
      },
      concentration: {
        ...makeRisk().concentration,
        topPositions: [{ symbol: '600519', weightPct: 40 }],
      },
    }));

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    // 行业数据为空时降级为个股集中度：标题与展示口径均需体现降级语义。
    expect(await screen.findByText('行业数据暂不可用，当前展示个股集中度')).toBeInTheDocument();
    expect(screen.getByText(/个股维度（降级显示）/)).toBeInTheDocument();
  });

  it('uses the no-concentration title when both sector and position data are empty', async () => {
    // 行业与个股集中度都为空时，不应误用「当前展示个股集中度」降级标题，改为「暂无集中度数据」。
    getRisk.mockResolvedValueOnce(makeRisk());

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    expect((await screen.findAllByText('暂无集中度数据')).length).toBeGreaterThan(0);
    expect(screen.queryByText('行业数据暂不可用，当前展示个股集中度')).not.toBeInTheDocument();
  });

  it('refreshes FX for a single selected account and only reloads snapshot/risk', async () => {
    getSnapshot
      .mockResolvedValueOnce(makeSnapshot({ fxStale: true }))
      .mockResolvedValueOnce(makeSnapshot({ accountId: 1, fxStale: true }))
      .mockResolvedValueOnce(makeSnapshot({ accountId: 1, fxStale: false }));

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');

    await waitFor(() => {
      expect(getSnapshot).toHaveBeenLastCalledWith({ accountId: 1, costMethod: 'fifo', includeRealtime: false });
    });

    const snapshotCallsBeforeRefresh = getSnapshot.mock.calls.length;
    const riskCallsBeforeRefresh = getRisk.mock.calls.length;
    const tradeCallsBeforeRefresh = listTrades.mock.calls.length;

    fireEvent.click(screen.getByRole('button', { name: '刷新汇率' }));

    await waitFor(() => expect(refreshFx).toHaveBeenCalledWith({ accountId: 1 }));
    expect(await screen.findByText('汇率已刷新，共更新 1 对。')).toBeInTheDocument();
    await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(snapshotCallsBeforeRefresh + 1));
    await waitFor(() => expect(getRisk).toHaveBeenCalledTimes(riskCallsBeforeRefresh + 1));
    expect(listTrades).toHaveBeenCalledTimes(tradeCallsBeforeRefresh);
    expect(listCashLedger).not.toHaveBeenCalled();
    expect(listCorporateActions).not.toHaveBeenCalled();
    expect(screen.getByText('最新')).toBeInTheDocument();
  });

  it('refreshes FX for the full portfolio without sending accountId and shows neutral feedback when no pair exists', async () => {
    refreshFx.mockResolvedValueOnce({
      asOf: '2026-03-19',
      accountCount: 1,
      refreshEnabled: true,
      disabledReason: null,
      pairCount: 0,
      updatedCount: 0,
      staleCount: 0,
      errorCount: 0,
    });

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    fireEvent.click(screen.getByRole('button', { name: '刷新汇率' }));

    await waitFor(() => expect(refreshFx).toHaveBeenCalledWith({ accountId: undefined }));
    expect(await screen.findByText('当前范围无可刷新的汇率对。')).toBeInTheDocument();
  });

  it('shows disabled feedback when FX online refresh is disabled even without a disabled reason', async () => {
    refreshFx.mockResolvedValueOnce({
      asOf: '2026-03-19',
      accountCount: 1,
      refreshEnabled: false,
      pairCount: 1,
      updatedCount: 0,
      staleCount: 0,
      errorCount: 0,
    });

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    fireEvent.click(screen.getByRole('button', { name: '刷新汇率' }));

    expect(await screen.findByText('汇率在线刷新已被禁用。')).toBeInTheDocument();
  });

  it('renders backend-provided position valuation fields and stale missing-price hint', async () => {
    getSnapshot.mockResolvedValueOnce(makeSnapshot({ fxStale: true, positions: [
      { symbol: 'HK00700', market: 'hk', currency: 'HKD', quantity: 10, avgCost: 400, totalCost: 4000, lastPrice: 420, marketValueBase: 4200, unrealizedPnlBase: 200, unrealizedPnlPct: 5, valuationCurrency: 'HKD', priceSource: 'history_close', priceDate: '2026-03-18', priceStale: true, priceAvailable: true },
      { symbol: 'AAPL', market: 'us', currency: 'USD', quantity: 5, avgCost: 100, totalCost: 500, lastPrice: 0, marketValueBase: 0, unrealizedPnlBase: 0, unrealizedPnlPct: null, valuationCurrency: 'USD', priceSource: 'missing', priceDate: null, priceStale: true, priceAvailable: false },
    ] }));

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    expect(await screen.findByText('HK00700')).toBeInTheDocument();
    expect(screen.getByText('420')).toBeInTheDocument();
    expect(screen.getByText('HKD 4,200.00')).toBeInTheDocument();
    expect(screen.getByText('+5.00%')).toBeInTheDocument();
    expect(screen.getByText('收盘价 · 2026-03-18')).toBeInTheDocument();
    expect(screen.getByText('缺价')).toBeInTheDocument();
    expect(screen.getAllByText('--').length).toBeGreaterThanOrEqual(2);

    const hkRow = screen.getByText('HK00700').closest('tr');
    const aaplRow = screen.getByText('AAPL').closest('tr');
    expect(hkRow).not.toBeNull();
    expect(aaplRow).not.toBeNull();

    const hkRowCells = within(hkRow as HTMLTableRowElement).getAllByRole('cell');
    const aaplRowCells = within(aaplRow as HTMLTableRowElement).getAllByRole('cell');
    expect(hkRowCells.at(-3)).toHaveClass('text-danger');
    expect(aaplRowCells.at(-3)).toHaveClass('text-secondary-text');
  });

  it('loads latest active signals for holdings without scanning paginated signal lists', async () => {
    getSnapshot.mockResolvedValueOnce(makeSnapshot({ positions: [
      { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
    ] }));
    const latestSignal = makeDecisionSignal({
      id: 101,
      stockCode: '600519',
      riskSummary: '分页后的风险摘要',
      watchConditions: '分页后的观察条件',
    });
    getLatestDecisionSignalsBatch.mockResolvedValueOnce({ items: [latestSignal], total: 1, page: 1, pageSize: 1 });

    render(<PortfolioPage realtimeRefresh={false} />);

    expect(await screen.findByText('600519')).toBeInTheDocument();
    await expectSignalAdvice('600519', /分页后的风险摘要/);
    // 批量接口：一次请求带全部代码，不再逐只打 /latest/{code}
    expect(decisionSignalsApi.getLatestBatch).toHaveBeenCalledWith(['600519'], {
      market: 'cn',
      limit: 1,
    });
    expect(decisionSignalsApi.getLatest).not.toHaveBeenCalled();
    expect(decisionSignalsApi.list).not.toHaveBeenCalled();
  });

  it('refreshes holding signals when manually refreshing unchanged portfolio data', async () => {
    const position = { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true };
    getSnapshot.mockResolvedValue(makeSnapshot({ positions: [position] }));
    getLatestDecisionSignalsBatch
      .mockResolvedValueOnce({
        items: [makeDecisionSignal({ stockCode: '600519', riskSummary: '旧 AI 风险' })],
        total: 1,
        page: 1,
        pageSize: 1,
      })
      .mockResolvedValueOnce({
        items: [makeDecisionSignal({ stockCode: '600519', riskSummary: '新 AI 风险' })],
        total: 1,
        page: 1,
        pageSize: 1,
      });

    render(<PortfolioPage realtimeRefresh={false} />);

    await expectSignalAdvice('600519', /旧 AI 风险/);
    fireEvent.click(screen.getByRole('button', { name: '刷新数据' }));

    await expectSignalAdvice('600519', /新 AI 风险/);
    await waitFor(() => expect(getLatestDecisionSignalsBatch).toHaveBeenCalledTimes(2));
    // 刷新后 Tooltip 承载最新建议，旧风险摘要不应再出现
    const refreshedTooltip = await revealSignalAdvice('600519');
    expect(refreshedTooltip).not.toHaveTextContent(/旧 AI 风险/);
  });

  it('waits for the selected-account snapshot before loading account-scoped holding signals', async () => {
    getAccounts.mockResolvedValueOnce(makeAccounts([
      { id: 1, name: 'Main' },
      { id: 2, name: 'Alt' },
    ]));
    const accountTwoSnapshot = deferredPromise<ReturnType<typeof makeSnapshot>>();
    getSnapshot
      .mockResolvedValueOnce(makeSnapshot({
        accountCount: 2,
        positions: [
          { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
        ],
      }))
      .mockReturnValueOnce(accountTwoSnapshot.promise);
    getLatestDecisionSignalsBatch.mockResolvedValue({
      items: [makeDecisionSignal({ stockCode: '600519', riskSummary: '账号信号' })],
      total: 1,
      page: 1,
      pageSize: 1,
    });

    render(<PortfolioPage realtimeRefresh={false} />);

    await expectSignalAdvice('600519', /账号信号/);
    const signalCallsBeforeSwitch = getLatestDecisionSignalsBatch.mock.calls.length;

    await changeSelect(0, 'Alt (#2)');

    await waitFor(() => {
      expect(getSnapshot).toHaveBeenLastCalledWith({ accountId: 2, costMethod: 'fifo', includeRealtime: false });
    });
    // 切换到尚未加载的账户后，信号区应清空，不应有展开的 Tooltip
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(getLatestDecisionSignalsBatch).toHaveBeenCalledTimes(signalCallsBeforeSwitch);

    await act(async () => {
      accountTwoSnapshot.resolve(makeSnapshot({
        accountId: 2,
        positions: [
          { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
        ],
      }));
      await accountTwoSnapshot.promise;
    });

    await waitFor(() => {
      expect(getLatestDecisionSignalsBatch).toHaveBeenLastCalledWith(['600519'], {
        market: 'cn',
        limit: 1,
      });
    });
  });

  it('drops late holding-signal responses after switching account scope', async () => {
    getAccounts.mockResolvedValueOnce(makeAccounts([
      { id: 1, name: 'Main' },
      { id: 2, name: 'Alt' },
    ]));
    getSnapshot
      .mockResolvedValueOnce(makeSnapshot({
        accountCount: 2,
        positions: [
          { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
        ],
      }))
      .mockResolvedValueOnce(makeSnapshot({
        accountId: 2,
        positions: [
          { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
        ],
      }));
    const oldSignals = deferredPromise<{
      items: DecisionSignalItem[];
      total: number;
      page: number;
      pageSize: number;
    }>();
    getLatestDecisionSignalsBatch
      .mockReturnValueOnce(oldSignals.promise)
      .mockResolvedValueOnce({
        items: [makeDecisionSignal({ stockCode: '600519', riskSummary: '新账号信号' })],
        total: 1,
        page: 1,
        pageSize: 1,
      });

    render(<PortfolioPage realtimeRefresh={false} />);

    expect(await screen.findByText('600519')).toBeInTheDocument();

    await changeSelect(0, 'Alt (#2)');

    await expectSignalAdvice('600519', /新账号信号/);

    await act(async () => {
      oldSignals.resolve({
        items: [makeDecisionSignal({ stockCode: '600519', riskSummary: '旧账号晚返回信号' })],
        total: 1,
        page: 1,
        pageSize: 1,
      });
      await oldSignals.promise;
    });

    // 迟到的旧响应应被丢弃，Tooltip 仍承载新账号信号
    const latestTooltip = await revealSignalAdvice('600519');
    expect(latestTooltip).toHaveTextContent(/新账号信号/);
    expect(latestTooltip).not.toHaveTextContent(/旧账号晚返回信号/);
  });

  it('matches holding signals by stock-code equivalence and leaves unmatched rows empty', async () => {
    getSnapshot.mockResolvedValueOnce(makeSnapshot({ positions: [
      { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
      { symbol: 'SH600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
      { symbol: '00700.HK', market: 'hk', currency: 'HKD', quantity: 10, avgCost: 400, totalCost: 4000, lastPrice: 420, marketValueBase: 4200, unrealizedPnlBase: 200, unrealizedPnlPct: 5, valuationCurrency: 'HKD', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
      { symbol: 'AAPL', market: 'us', currency: 'USD', quantity: 2, avgCost: 180, totalCost: 360, lastPrice: 190, marketValueBase: 380, unrealizedPnlBase: 20, unrealizedPnlPct: 5.56, valuationCurrency: 'USD', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
    ] }));
    getLatestDecisionSignalsBatch.mockImplementation(async (stockCodes: string[]) => {
      const joined = stockCodes.join(',');
      if (joined.includes('600519')) {
        return {
          items: [makeDecisionSignal({ id: 1, stockCode: '600519', market: 'cn', riskSummary: 'A 股风险' })],
          total: 1,
          page: 1,
          pageSize: 1,
        };
      }
      if (joined.includes('00700')) {
        return {
          items: [makeDecisionSignal({ id: 2, stockCode: 'HK00700', market: 'hk', riskSummary: '港股风险', watchConditions: '观察回购' })],
          total: 1,
          page: 1,
          pageSize: 1,
        };
      }
      return { items: [], total: 0, page: 1, pageSize: 1 };
    });

    render(<PortfolioPage realtimeRefresh={false} />);

    // 同一信号经股票代码等价匹配挂在 600519 与 SH600519 两行上，各自悬停应均能揭示 A 股风险
    await expectSignalAdvice('600519', /A 股风险/);
    await expectSignalAdvice('SH600519', /A 股风险/);
    await expectSignalAdvice('00700.HK', /港股风险/);
    // 按 market 分组后最多 3 次批量请求（cn / hk / us），同一只股票只出现一次
    const batchCallCodes = getLatestDecisionSignalsBatch.mock.calls.map(([codes]) => codes as string[]);
    expect(batchCallCodes).toHaveLength(3);
    expect(batchCallCodes.filter((codes) => codes.join(',') === '600519')).toHaveLength(1);
    expect(getLatestDecisionSignalsBatch).toHaveBeenCalledWith(['00700.HK'], {
      market: 'hk',
      limit: 1,
    });
    const aaplRow = screen.getByText('AAPL').closest('tr');
    expect(aaplRow).not.toBeNull();
    expect(within(aaplRow as HTMLTableRowElement).getByText('—')).toBeInTheDocument();
  });

  it('shows a visible partial warning when one latest holding signal lookup fails', async () => {
    getSnapshot.mockResolvedValueOnce(makeSnapshot({ positions: [
      { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
      { symbol: 'AAPL', market: 'us', currency: 'USD', quantity: 2, avgCost: 180, totalCost: 360, lastPrice: 190, marketValueBase: 380, unrealizedPnlBase: 20, unrealizedPnlPct: 5.56, valuationCurrency: 'USD', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
    ] }));
    getLatestDecisionSignalsBatch.mockImplementation(async (_codes: string[], params: { market?: string }) => {
      if (params?.market === 'us') {
        throw new Error('latest AAPL failed');
      }
      return {
        items: [makeDecisionSignal({ stockCode: '600519', riskSummary: '已加载风险' })],
        total: 1,
        page: 1,
        pageSize: 1,
      };
    });

    render(<PortfolioPage realtimeRefresh={false} />);

    await expectSignalAdvice('600519', /已加载风险/);
    expect(await screen.findByText('AI 建议降级')).toBeInTheDocument();
    expect(screen.getByText(/latest AAPL failed/)).toBeInTheDocument();
  });

  it('loads each unique holding through the latest endpoint once', async () => {
    getSnapshot.mockResolvedValueOnce(makeSnapshot({ positions: [
      { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
      { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 2, avgCost: 1500, totalCost: 3000, lastPrice: 1600, marketValueBase: 3200, unrealizedPnlBase: 200, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
    ] }));
    getLatestDecisionSignalsBatch.mockResolvedValueOnce({
      items: [makeDecisionSignal({ stockCode: '600519', riskSummary: '唯一 latest 风险' })],
      total: 1,
      page: 1,
      pageSize: 1,
    });

    render(<PortfolioPage realtimeRefresh={false} />);

    // 单条 latest 信号经代码等价匹配挂在两行 600519 上，各自悬停均应能揭示
    await expectSignalAdvice('600519', /唯一 latest 风险/, 0);
    await expectSignalAdvice('600519', /唯一 latest 风险/, 1);
    expect(getLatestDecisionSignalsBatch).toHaveBeenCalledTimes(1);
    expect(getLatestDecisionSignalsBatch).toHaveBeenCalledWith(['600519'], {
      market: 'cn',
      limit: 1,
    });
    expect(decisionSignalsApi.list).not.toHaveBeenCalled();
  });

  it('sends one batch request per market instead of one request per holding', async () => {
    const positions = Array.from({ length: 10 }, (_, index) => makePosition({
      symbol: `AAPL${index}`,
      market: 'us',
      currency: 'USD',
      totalCost: 100 + index,
      marketValueBase: 120 + index,
    }));
    getSnapshot.mockResolvedValueOnce(makeSnapshot({ positions }));

    render(<PortfolioPage realtimeRefresh={false} />);

    expect(await screen.findByText('AAPL0')).toBeInTheDocument();
    // 10 只美股持仓 = 1 次批量请求（旧实现是 10 次 /latest/{code}）
    await waitFor(() => expect(getLatestDecisionSignalsBatch).toHaveBeenCalledTimes(1));
    const [codes] = getLatestDecisionSignalsBatch.mock.calls[0];
    expect(codes).toHaveLength(10);
    expect(new Set(codes)).toEqual(new Set(positions.map((position) => position.symbol)));
    expect(getLatestDecisionSignals).not.toHaveBeenCalled();
  });

  it('submits manual analysis for a held position without exposing portfolio details in the UI call', async () => {
    getSnapshot.mockResolvedValueOnce(makeSnapshot({ fxStale: true, positions: [
      { symbol: 'HK00700', market: 'hk', currency: 'HKD', quantity: 10, avgCost: 400, totalCost: 4000, lastPrice: 420, marketValueBase: 4200, unrealizedPnlBase: 200, unrealizedPnlPct: 5, valuationCurrency: 'HKD', priceSource: 'history_close', priceDate: '2026-03-18', priceStale: true, priceAvailable: true },
    ] }));

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    const row = screen.getByText('HK00700').closest('tr');
    expect(row).not.toBeNull();
    fireEvent.click(within(row as HTMLTableRowElement).getByRole('button', { name: '分析' }));

    await waitFor(() => {
      expect(analyzePosition).toHaveBeenCalledWith('HK00700', {
        accountId: 1,
        analysisPhase: 'auto',
        force: false,
      });
    });
    expect(await screen.findByText('已提交 HK00700 分析任务：task-portfolio-1')).toBeInTheDocument();
  });

  it('keeps each position submitting independently while its analysis request is in flight', async () => {
    getSnapshot.mockResolvedValueOnce(makeSnapshot({ positions: [
      { symbol: '600519', market: 'cn', currency: 'CNY', quantity: 1, avgCost: 1500, totalCost: 1500, lastPrice: 1600, marketValueBase: 1600, unrealizedPnlBase: 100, unrealizedPnlPct: 6.67, valuationCurrency: 'CNY', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
      { symbol: 'AAPL', market: 'us', currency: 'USD', quantity: 2, avgCost: 180, totalCost: 360, lastPrice: 190, marketValueBase: 380, unrealizedPnlBase: 20, unrealizedPnlPct: 5.56, valuationCurrency: 'USD', priceSource: 'history_close', priceDate: '2026-06-17', priceStale: false, priceAvailable: true },
    ] }));
    analyzePosition.mockImplementation(() => new Promise(() => {}));

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    const cnRow = screen.getByText('600519').closest('tr') as HTMLTableRowElement;
    const usRow = screen.getByText('AAPL').closest('tr') as HTMLTableRowElement;

    fireEvent.click(within(cnRow).getByRole('button', { name: '分析' }));
    await waitFor(() => expect(within(cnRow).getByRole('button', { name: '提交中' })).toBeDisabled());

    // 第二行提交时不能把第一行的「提交中」清掉：第一行的请求其实还在途，
    // 清掉之后按钮重新可点，用户会重复提交同一个持仓的分析。
    fireEvent.click(within(usRow).getByRole('button', { name: '分析' }));

    expect(within(cnRow).getByRole('button', { name: '提交中' })).toBeDisabled();
    expect(within(usRow).getByRole('button', { name: '提交中' })).toBeDisabled();
  });


  it('prefers disabled feedback over empty-pair feedback when refresh is disabled', async () => {
    refreshFx.mockResolvedValueOnce({
      asOf: '2026-03-19',
      accountCount: 1,
      refreshEnabled: false,
      disabledReason: 'portfolio_fx_update_disabled',
      pairCount: 0,
      updatedCount: 0,
      staleCount: 0,
      errorCount: 0,
    });

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    fireEvent.click(screen.getByRole('button', { name: '刷新汇率' }));

    expect(await screen.findByText('汇率在线刷新已被禁用。')).toBeInTheDocument();
    expect(screen.queryByText('当前范围无可刷新的汇率对。')).not.toBeInTheDocument();
  });

  it('shows warning feedback when FX refresh still falls back to stale rates', async () => {
    refreshFx.mockResolvedValueOnce({
      asOf: '2026-03-19',
      accountCount: 1,
      pairCount: 2,
      updatedCount: 1,
      staleCount: 1,
      errorCount: 0,
    });

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    fireEvent.click(screen.getByRole('button', { name: '刷新汇率' }));

    expect(await screen.findByText(/stale\/fallback 汇率/)).toBeInTheDocument();
  });

  it('shows warning feedback when FX refresh returns online errors without stale pairs', async () => {
    refreshFx.mockResolvedValueOnce({
      asOf: '2026-03-19',
      accountCount: 1,
      pairCount: 1,
      updatedCount: 0,
      staleCount: 0,
      errorCount: 1,
    });

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    const snapshotCallsBeforeRefresh = getSnapshot.mock.calls.length;
    const riskCallsBeforeRefresh = getRisk.mock.calls.length;
    const tradeCallsBeforeRefresh = listTrades.mock.calls.length;

    fireEvent.click(screen.getByRole('button', { name: '刷新汇率' }));

    expect(await screen.findByText(/在线刷新未完全成功/)).toBeInTheDocument();
    await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(snapshotCallsBeforeRefresh + 1));
    await waitFor(() => expect(getRisk).toHaveBeenCalledTimes(riskCallsBeforeRefresh + 1));
    expect(listTrades).toHaveBeenCalledTimes(tradeCallsBeforeRefresh);
    expect(listCashLedger).not.toHaveBeenCalled();
    expect(listCorporateActions).not.toHaveBeenCalled();
  });

  it('restores the button state and shows the existing error alert when FX refresh fails', async () => {
    refreshFx.mockRejectedValueOnce(
      createApiError(
        createParsedApiError({
          title: '刷新失败',
          message: '汇率服务暂时不可用',
        }),
      ),
    );

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    const refreshButton = screen.getByRole('button', { name: '刷新汇率' });
    fireEvent.click(refreshButton);

    const fxAlertTitle = await screen.findByText('刷新失败');
    expect(fxAlertTitle.closest('[role="alert"]')).toHaveTextContent('汇率服务暂时不可用');
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新汇率' })).not.toBeDisabled());
  });

  it('does not keep success feedback when snapshot reload fails after FX refresh succeeds', async () => {
    getSnapshot
      .mockResolvedValueOnce(makeSnapshot({ fxStale: true }))
      .mockRejectedValueOnce(
        createApiError(
          createParsedApiError({
            title: '快照刷新失败',
            message: '无法加载最新持仓快照',
          }),
        ),
      );

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    fireEvent.click(screen.getByRole('button', { name: '刷新汇率' }));

    const fxAlertTitle = await screen.findByText('快照刷新失败');
    expect(fxAlertTitle.closest('[role="alert"]')).toHaveTextContent('无法加载最新持仓快照');
    await waitFor(() => expect(screen.queryByText('汇率已刷新，共更新 1 对。')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新汇率' })).not.toBeDisabled());
  });

  it('drops late FX refresh results after switching to another account scope', async () => {
    getAccounts.mockResolvedValueOnce(makeAccounts([{ id: 1, name: 'Main' }, { id: 2, name: 'Alt' }]));
    getSnapshot.mockImplementation(async ({ accountId }: { accountId?: number } = {}) => {
      if (accountId === 2) {
        return makeSnapshot({ accountId: 2, fxStale: false });
      }
      return makeSnapshot({ accountId: accountId ?? 1, fxStale: true, accountCount: accountId ? 1 : 2 });
    });

    const pendingRefresh = deferredPromise<{
      asOf: string;
      accountCount: number;
      pairCount: number;
      updatedCount: number;
      staleCount: number;
      errorCount: number;
    }>();
    refreshFx.mockImplementationOnce(() => pendingRefresh.promise);

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');
    await waitFor(() => expect(getSnapshot).toHaveBeenLastCalledWith({ accountId: 1, costMethod: 'fifo', includeRealtime: false }));

    fireEvent.click(screen.getByRole('button', { name: '刷新汇率' }));
    expect(await screen.findByRole('button', { name: '刷新中...' })).toBeDisabled();

    await changeSelect(0, 'Alt (#2)');
    await waitFor(() => expect(getSnapshot).toHaveBeenLastCalledWith({ accountId: 2, costMethod: 'fifo', includeRealtime: false }));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新汇率' })).not.toBeDisabled());

    const snapshotCallsAfterSwitch = getSnapshot.mock.calls.length;
    const riskCallsAfterSwitch = getRisk.mock.calls.length;

    await act(async () => {
      pendingRefresh.resolve({
        asOf: '2026-03-19',
        accountCount: 1,
        pairCount: 1,
        updatedCount: 1,
        staleCount: 0,
        errorCount: 0,
      });
      await pendingRefresh.promise;
    });

    expect(getSnapshot).toHaveBeenCalledTimes(snapshotCallsAfterSwitch);
    expect(getRisk).toHaveBeenCalledTimes(riskCallsAfterSwitch);
    expect(screen.queryByText('汇率已刷新，共更新 1 对。')).not.toBeInTheDocument();
  });

  it('drops late FX refresh results after switching cost method', async () => {
    const pendingRefresh = deferredPromise<{
      asOf: string;
      accountCount: number;
      pairCount: number;
      updatedCount: number;
      staleCount: number;
      errorCount: number;
    }>();
    refreshFx.mockImplementationOnce(() => pendingRefresh.promise);

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    fireEvent.click(screen.getByRole('button', { name: '刷新汇率' }));
    expect(await screen.findByRole('button', { name: '刷新中...' })).toBeDisabled();

    await changeSelect(1, '均价成本（AVG）');
    await waitFor(() => expect(getSnapshot).toHaveBeenLastCalledWith({ accountId: undefined, costMethod: 'avg', includeRealtime: false }));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新汇率' })).not.toBeDisabled());

    const snapshotCallsAfterSwitch = getSnapshot.mock.calls.length;
    const riskCallsAfterSwitch = getRisk.mock.calls.length;

    await act(async () => {
      pendingRefresh.resolve({
        asOf: '2026-03-19',
        accountCount: 1,
        pairCount: 1,
        updatedCount: 1,
        staleCount: 0,
        errorCount: 0,
      });
      await pendingRefresh.promise;
    });

    expect(getSnapshot).toHaveBeenCalledTimes(snapshotCallsAfterSwitch);
    expect(getRisk).toHaveBeenCalledTimes(riskCallsAfterSwitch);
    expect(screen.queryByText('汇率已刷新，共更新 1 对。')).not.toBeInTheDocument();
  });

  it('deactivates the selected account from the account toolbar and reloads accounts', async () => {
    getAccounts
      .mockResolvedValueOnce(makeAccounts([{ id: 1, name: 'Main' }, { id: 2, name: 'Alt' }]))
      .mockResolvedValueOnce(makeAccounts([{ id: 2, name: 'Alt' }]));

    render(<PortfolioPage realtimeRefresh={false} />);

    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');

    await waitFor(() => expect(getSnapshot).toHaveBeenLastCalledWith({ accountId: 1, costMethod: 'fifo', includeRealtime: false }));
    fireEvent.click(screen.getByRole('button', { name: '删除账户' }));

    const dialog = await screen.findByText('删除持仓账户');
    expect(dialog.closest('[role="dialog"]') ?? document.body).toHaveTextContent(
      '删除后该账户会从默认列表、快照、风险和录入入口隐藏',
    );
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));

    await waitFor(() => expect(deleteAccount).toHaveBeenCalledWith(1));
    await waitFor(() => expect(getAccounts).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('Main (#1)')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: '账户视图' })).toHaveTextContent('Alt (#2)');
  });

  it('录入交易时选中股票自动带出代码与当前价格作为默认', async () => {
    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');
    await waitFor(() => expect(getSnapshot).toHaveBeenLastCalledWith({ accountId: 1, costMethod: 'fifo', includeRealtime: false }));

    fireEvent.click(screen.getByRole('button', { name: '录入交易' }));
    await screen.findByRole('dialog', { name: '录入交易' });

    const symbolInput = screen.getByTestId('trade-symbol');
    fireEvent.change(symbolInput, { target: { value: '茅台' } });
    fireEvent.keyDown(symbolInput, { key: 'Enter' });

    await waitFor(() => expect(getQuote).toHaveBeenCalledWith('600519.SH'));
    await waitFor(() => expect(symbolInput).toHaveValue('600519.SH'));

    const priceInput = screen.getByPlaceholderText('成交价（必填）');
    await waitFor(() => expect((priceInput as HTMLInputElement).value).toBe('1800.5'));
  });

  it('选中股票但行情获取失败时保留空价格，不阻塞录入', async () => {
    getQuote.mockRejectedValueOnce(new Error('network'));
    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');
    await waitFor(() => expect(getSnapshot).toHaveBeenLastCalledWith({ accountId: 1, costMethod: 'fifo', includeRealtime: false }));

    fireEvent.click(screen.getByRole('button', { name: '录入交易' }));
    await screen.findByRole('dialog', { name: '录入交易' });

    const symbolInput = screen.getByTestId('trade-symbol');
    fireEvent.change(symbolInput, { target: { value: '600519' } });
    fireEvent.keyDown(symbolInput, { key: 'Enter' });

    await waitFor(() => expect(getQuote).toHaveBeenCalledWith('600519.SH'));
    await waitFor(() => expect(symbolInput).toHaveValue('600519.SH'));
    expect((screen.getByPlaceholderText('成交价（必填）') as HTMLInputElement).value).toBe('');
  });

  it('录入交易时在已填表单里按回车可直接提交（不再被选股吞掉）', async () => {
    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');
    await waitFor(() => expect(getSnapshot).toHaveBeenLastCalledWith({ accountId: 1, costMethod: 'fifo', includeRealtime: false }));

    fireEvent.click(screen.getByRole('button', { name: '录入交易' }));
    const dialog = await screen.findByRole('dialog', { name: '录入交易' });

    const symbolInput = screen.getByTestId('trade-symbol');
    fireEvent.change(symbolInput, { target: { value: '600519.SH' } });
    fireEvent.change(within(dialog).getByPlaceholderText('成交价（必填）'), { target: { value: '1800.5' } });
    fireEvent.change(within(dialog).getByPlaceholderText('数量（必填）'), { target: { value: '100' } });

    fireEvent.keyDown(symbolInput, { key: 'Enter' });

    await waitFor(() => expect(createTrade).toHaveBeenCalled());
    expect(createTrade).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 1, symbol: '600519.SH', quantity: 100, price: 1800.5 }),
    );
  });

  it('submits a manual trade only once when the submit button is clicked twice', async () => {
    // 三个录入表单都没有 in-flight 状态，提交按钮只按「是否选了账户」禁用，
    // 所以双击（或在选股输入框里连按回车）会把同一笔交易发两次。
    createTrade.mockImplementation(() => new Promise(() => {}));

    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');
    await waitFor(() => expect(getSnapshot).toHaveBeenLastCalledWith({ accountId: 1, costMethod: 'fifo', includeRealtime: false }));

    fireEvent.click(screen.getByRole('button', { name: '录入交易' }));
    const dialog = await screen.findByRole('dialog', { name: '录入交易' });

    fireEvent.change(screen.getByTestId('trade-symbol'), { target: { value: '600519.SH' } });
    fireEvent.change(within(dialog).getByPlaceholderText('成交价（必填）'), { target: { value: '1800.5' } });
    fireEvent.change(within(dialog).getByPlaceholderText('数量（必填）'), { target: { value: '100' } });

    const submit = within(dialog).getByRole('button', { name: '提交交易' });
    fireEvent.click(submit);
    fireEvent.click(submit);

    await waitFor(() => expect(createTrade).toHaveBeenCalled());
    expect(createTrade).toHaveBeenCalledTimes(1);
  });

  /**
   * 交易弹窗里点开日期选择器后按 Esc：日期选择器也监听 `document` 的 keydown，而弹窗那份注册得
   * 更早、会先跑，不让位就会一次把两层一起关掉——表单里已填的股票、数量、价格全丢，而用户只是
   * 想收起日历。与决策信号页详情抽屉、首页窄屏历史抽屉同一类问题。
   */
  it('keeps the trade dialog open when Escape closes the date picker above it', async () => {
    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');
    fireEvent.click(screen.getByRole('button', { name: '录入交易' }));
    const dialog = await screen.findByRole('dialog', { name: '录入交易' });

    // 触发按钮的可访问名就是它展示的日期（`tradeDate` 默认今天）。
    fireEvent.click(within(dialog).getByRole('button', { name: /^\d{4}-\d{2}-\d{2}$/ }));
    expect(await screen.findByRole('dialog', { name: '选择日期' })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '选择日期' })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: '录入交易' })).toBeInTheDocument();
  });

  /**
   * 同一类问题的另一个实例：交易弹窗里「方向」下拉同样是 portal 到 body、同样在 `document` 上
   * 监听 Esc，弹窗那份注册更早，一次 Esc 会把下拉和整个表单一起关掉。
   */
  it('keeps the trade dialog open when Escape closes the direction dropdown above it', async () => {
    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');
    fireEvent.click(screen.getByRole('button', { name: '录入交易' }));
    const dialog = await screen.findByRole('dialog', { name: '录入交易' });

    fireEvent.click(within(dialog).getByRole('button', { name: '方向' }));
    expect(await screen.findByRole('listbox')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: '录入交易' })).toBeInTheDocument();
  });

  /**
   * 三层叠加（弹窗 → 日历 → 「方向」下拉）时逐层收，一次 Esc 只收最上面那层。这条盯的是前两例
   * 都没覆盖的形态：**日历自己作为下层**。它同样在 `document` 上收 Esc，只在弹窗单开时测过它与
   * 弹窗的关系；若它在「上面还压着一层」时不让位，第一次 Esc 就会把日历和下拉一起收掉，用户只是
   * 想从下拉里退出来，却连刚翻到那个月的日历也没了。
   */
  it('peels three stacked layers one Escape at a time from the top', async () => {
    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');
    fireEvent.click(screen.getByRole('button', { name: '录入交易' }));
    const dialog = await screen.findByRole('dialog', { name: '录入交易' });

    fireEvent.click(within(dialog).getByRole('button', { name: /^\d{4}-\d{2}-\d{2}$/ }));
    expect(await screen.findByRole('dialog', { name: '选择日期' })).toBeInTheDocument();
    // 点开下拉不会经过 mousedown，日历因此仍开着——这正是三层叠加的现实入口（键盘同理）。
    fireEvent.click(within(dialog).getByRole('button', { name: '方向' }));
    expect(await screen.findByRole('listbox')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: '选择日期' })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: '录入交易' })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '选择日期' })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: '录入交易' })).toBeInTheDocument();
  });

  /**
   * 反过来把下拉放在下层：先开「方向」下拉、再在它上面开日历（指针下点日历不经过 mousedown，
   * 键盘上 Shift+Tab 同样能回到日历触发按钮），这次该让位的是下拉，而关掉的只能是日历。
   */
  it('keeps the direction dropdown open when Escape closes the date picker above it', async () => {
    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    await changeSelect(0, 'Main (#1)');
    fireEvent.click(screen.getByRole('button', { name: '录入交易' }));
    const dialog = await screen.findByRole('dialog', { name: '录入交易' });

    fireEvent.click(within(dialog).getByRole('button', { name: '方向' }));
    expect(await screen.findByRole('listbox')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /^\d{4}-\d{2}-\d{2}$/ }));
    expect(await screen.findByRole('dialog', { name: '选择日期' })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '选择日期' })).not.toBeInTheDocument());
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: '录入交易' })).toBeInTheDocument();
  });

  it('点击持仓行可在事件记录聚焦该股票的交易事件', async () => {
    getSnapshot.mockResolvedValueOnce(makeSnapshot({ fxStale: true, positions: [makePosition({ symbol: 'HK00700' })] }));

    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    fireEvent.click(screen.getByText('HK00700').closest('tr') as HTMLTableRowElement);

    // Auto-switches to trade type + applies the symbol filter in the event dialog.
    await waitFor(() => {
      expect(listTrades).toHaveBeenLastCalledWith(expect.objectContaining({ symbol: 'HK00700' }));
    });
    // 事件对话框的股票代码筛选输入框反映了聚焦股票，是清除过滤的入口。
    expect(screen.getByLabelText('股票代码筛选')).toHaveValue('HK00700');
  });

  it('清空持仓行聚焦后的股票筛选可恢复全部事件', async () => {
    getSnapshot.mockResolvedValueOnce(makeSnapshot({ fxStale: true, positions: [makePosition({ symbol: 'HK00700' })] }));

    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    fireEvent.click(screen.getByText('HK00700').closest('tr') as HTMLTableRowElement);
    await waitFor(() => {
      expect(listTrades).toHaveBeenLastCalledWith(expect.objectContaining({ symbol: 'HK00700' }));
    });

    const callsAfterFocus = listTrades.mock.calls.length;
    fireEvent.change(screen.getByLabelText('股票代码筛选'), { target: { value: '' } });

    await waitFor(() => expect(listTrades).toHaveBeenCalledTimes(callsAfterFocus + 1));
    expect(listTrades).toHaveBeenLastCalledWith(expect.objectContaining({ symbol: undefined }));
    expect(screen.getByLabelText('股票代码筛选')).toHaveValue('');
  });

  it('defers the event ledger request until the events dialog opens', async () => {
    render(<PortfolioPage realtimeRefresh={false} />);
    await waitForInitialLoad();

    // 首屏不再预取事件流水（它只在「事件记录」弹窗里可见）
    expect(listTrades).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '事件记录' }));
    await screen.findByRole('dialog', { name: '事件记录' });

    await waitFor(() => expect(listTrades).toHaveBeenCalledTimes(1));
  });

  it('renders from local closes first, then upgrades to realtime quotes', async () => {
    const realtimeSnapshot = makeSnapshot({
      positions: [makePosition({ symbol: '600519', lastPrice: 1650, marketValueBase: 1650 })],
    });
    getSnapshot
      .mockResolvedValueOnce(makeSnapshot({
        positions: [makePosition({ symbol: '600519', lastPrice: 1600, marketValueBase: 1600 })],
      }))
      .mockResolvedValueOnce(realtimeSnapshot);
    getRisk.mockResolvedValue(makeRisk());

    render(<PortfolioPage />);

    // 第一段：不碰外部行情源（include_realtime=false）先出列表
    await waitFor(() => expect(getSnapshot).toHaveBeenCalledWith({
      accountId: undefined,
      costMethod: 'fifo',
      includeRealtime: false,
    }));
    expect(await screen.findByText('600519')).toBeInTheDocument();

    // 第二段：带着实时行情再拉一次，价格被覆盖
    await waitFor(() => expect(getSnapshot).toHaveBeenCalledWith({
      accountId: undefined,
      costMethod: 'fifo',
      includeRealtime: true,
    }));
    await waitFor(() => expect(getRisk).toHaveBeenCalledTimes(2));
    // 现价用 formatPositionPrice 渲染（去尾零，所以 1650 显示为 1650）
    await waitFor(() => expect(screen.getByText('1650')).toBeInTheDocument());
  });

  it('does not re-query holding signals just because the realtime phase replaced prices', async () => {
    getSnapshot
      .mockResolvedValueOnce(makeSnapshot({
        positions: [makePosition({ symbol: '600519', lastPrice: 1600, marketValueBase: 1600 })],
      }))
      .mockResolvedValueOnce(makeSnapshot({
        positions: [makePosition({ symbol: '600519', lastPrice: 1601, marketValueBase: 1601 })],
      }));

    render(<PortfolioPage />);

    await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(decisionSignalsApi.getLatestBatch).toHaveBeenCalled());
    // 同一批代码只查一次：实时价覆盖快照不应触发第二次批量查询
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(getLatestDecisionSignalsBatch).toHaveBeenCalledTimes(1);
  });

  it('renders the holdings list without waiting for the slow risk panel', async () => {
    const slowRisk = deferredPromise<ReturnType<typeof makeRisk>>();
    getSnapshot.mockResolvedValueOnce(makeSnapshot({
      positions: [makePosition({ symbol: '600519', lastPrice: 1600, marketValueBase: 1600 })],
    }));
    getRisk.mockReturnValueOnce(slowRisk.promise);

    render(<PortfolioPage realtimeRefresh={false} />);

    // 风险接口还挂着，持仓列表已经可读
    expect(await screen.findByText('600519')).toBeInTheDocument();
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(getRisk).toHaveBeenCalledTimes(1);
  });

  it('keeps the fallback prices when the realtime upgrade fails', async () => {
    getSnapshot
      .mockResolvedValueOnce(makeSnapshot({
        positions: [makePosition({ symbol: '600519', lastPrice: 1600, marketValueBase: 1600 })],
      }))
      .mockRejectedValueOnce(new Error('realtime quote source down'));

    render(<PortfolioPage />);

    await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(2));
    // 实时行情失败只影响价格新鲜度：列表与收盘价继续展示，不落回错误态
    expect(screen.getByText('600519')).toBeInTheDocument();
    expect(screen.getAllByText('1600').length).toBeGreaterThan(0);
    expect(screen.queryByText(/实时行情/)).not.toBeInTheDocument();
  });

  it('does not keep the page in a loading state while realtime quotes are slow', async () => {
    const hangingRealtime = deferredPromise<ReturnType<typeof makeSnapshot>>();
    getSnapshot
      .mockResolvedValueOnce(makeSnapshot({
        positions: [makePosition({ symbol: '600519', lastPrice: 1600, marketValueBase: 1600 })],
      }))
      .mockReturnValueOnce(hangingRealtime.promise);

    render(<PortfolioPage />);

    // 实时行情还没回来，列表已经渲染出来且 loading 占位已消失
    expect(await screen.findByText('600519')).toBeInTheDocument();
    expect(screen.queryByText(/正在获取实时行情/)).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeInTheDocument();
  });
});
