import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UiLanguageProvider } from '../../contexts/UiLanguageContext';
import PaperTradingPage from '../PaperTradingPage';

const {
  mockGetSnapshot,
  mockGetPositions,
  mockGetEquityCurve,
  mockGetSignals,
  mockGetTrades,
  mockGetAccount,
  mockRefresh,
  mockBackfill,
  mockAutoTrade,
  mockAnalyzeAsync,
} = vi.hoisted(() => ({
  mockGetSnapshot: vi.fn(),
  mockGetPositions: vi.fn(),
  mockGetEquityCurve: vi.fn(),
  mockGetSignals: vi.fn(),
  mockGetTrades: vi.fn(),
  mockGetAccount: vi.fn(),
  mockRefresh: vi.fn(),
  mockBackfill: vi.fn(),
  mockAutoTrade: vi.fn(),
  mockAnalyzeAsync: vi.fn(),
}));

vi.mock('../../api/analysis', () => ({
  analysisApi: { analyzeAsync: mockAnalyzeAsync },
  DuplicateTaskError: class DuplicateTaskError extends Error {},
}));

vi.mock('../../api/paper', () => ({
  paperApi: {
    getSnapshot: mockGetSnapshot,
    getPositions: mockGetPositions,
    getEquityCurve: mockGetEquityCurve,
    getSignals: mockGetSignals,
    getTrades: mockGetTrades,
    getAccount: mockGetAccount,
    refresh: mockRefresh,
    backfill: mockBackfill,
    autoTrade: mockAutoTrade,
  },
}));

const emptySnapshot = {
  accountId: 1,
  cash: 1000000,
  marketValue: 0,
  netValue: 1000000,
  returnPct: 0,
  initialCapital: 1000000,
  openPositionCount: 0,
};

const mockAccount = {
  accountId: 1,
  name: '模拟账户',
  initialCapital: 1000000,
  cash: 1000000,
  status: 'active',
  snapshot: emptySnapshot,
};

describe('PaperTradingPage', () => {
  beforeEach(() => {
    // 清掉上一个用例的调用历史，否则「不应被调用」这类断言会被前一个用例的调用污染。
    vi.clearAllMocks();
    mockGetSnapshot.mockResolvedValue(emptySnapshot);
    mockGetPositions.mockResolvedValue([]);
    mockGetEquityCurve.mockResolvedValue([]);
    mockGetSignals.mockResolvedValue({ items: [], total: 0 });
    mockGetTrades.mockResolvedValue({ items: [], total: 0 });
    mockGetAccount.mockResolvedValue(mockAccount);
    mockRefresh.mockResolvedValue({});
    mockBackfill.mockResolvedValue({});
    mockAutoTrade.mockResolvedValue({ status: 'ok', processed: 0 });
    mockAnalyzeAsync.mockResolvedValue({ taskId: 'task-1', status: 'pending' });
  });

  it('renders metrics and empty states for a fresh account', async () => {
    render(
      <UiLanguageProvider>
        <PaperTradingPage />
      </UiLanguageProvider>
    );

    expect(await screen.findByText('Total assets')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'AI signals' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Auto trade' })).toBeInTheDocument();
    expect(screen.getAllByText('1,000,000').length).toBeGreaterThan(0);
    expect(screen.getByText('No positions')).toBeInTheDocument();
    expect(screen.getByText('No equity data')).toBeInTheDocument();
    // 没有已平仓记录时，已平仓切换项不可点。
    expect(screen.getByRole('button', { name: /^Closed/ })).toBeDisabled();
  });

  it('shows a page-level retry when the initial load fails', async () => {
    mockGetAccount.mockRejectedValueOnce(new Error('paper backend down'));

    render(
      <UiLanguageProvider>
        <PaperTradingPage />
      </UiLanguageProvider>
    );

    expect(await screen.findByText('Failed to load paper trading data')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  // 回填日期框的占位符与右侧按钮同字面（都是「Backfill history」），
  // 不给日期框单独命名，读屏会把这两个相邻控件念成同一个名字。
  it('distinguishes the backfill date picker from the backfill button', async () => {
    render(
      <UiLanguageProvider>
        <PaperTradingPage />
      </UiLanguageProvider>
    );

    expect(await screen.findByRole('button', { name: 'Backfill start date' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Backfill history' })).toBeInTheDocument();
  });

  it('renders an open position row', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...emptySnapshot,
      marketValue: 200000,
      netValue: 1200000,
      openPositionCount: 1,
    });
    mockGetPositions.mockResolvedValue([
      {
        stockCode: '600519',
        stockName: '贵州茅台',
        market: 'cn',
        quantity: 2000,
        avgCost: 100,
        currentPrice: 100,
        marketValue: 200000,
        entryDate: '2026-01-05',
        stopLoss: 95,
        targetPrice: 115,
        status: 'open',
      },
    ]);

    render(
      <UiLanguageProvider>
        <PaperTradingPage />
      </UiLanguageProvider>
    );

    await waitFor(() => expect(screen.getByText('600519')).toBeInTheDocument());
    expect(screen.getByText('2000')).toBeInTheDocument();
    expect(screen.getByText('Open')).toBeInTheDocument();
  });

  it('opens position detail and submits an analysis', async () => {
    mockGetPositions.mockResolvedValue([
      {
        stockCode: '600519',
        stockName: '贵州茅台',
        market: 'cn',
        quantity: 2000,
        avgCost: 100,
        currentPrice: 100,
        marketValue: 200000,
        entryDate: '2026-01-05',
        stopLoss: 95,
        targetPrice: 115,
        status: 'open',
      },
    ]);

    render(
      <UiLanguageProvider>
        <PaperTradingPage />
      </UiLanguageProvider>
    );

    await waitFor(() => expect(screen.getByText('600519')).toBeInTheDocument());

    // 整行是 button：点击后应打开详情，而不是没有反应。
    const row = screen.getByRole('button', { name: /贵州茅台/ });
    row.focus();
    fireEvent.click(row);
    expect(screen.getByRole('dialog', { name: 'Position detail' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Submit analysis' }));
    await waitFor(() => expect(mockAnalyzeAsync).toHaveBeenCalledTimes(1));
    expect(mockAnalyzeAsync).toHaveBeenCalledWith(expect.objectContaining({ stockCode: '600519' }));

    // 关闭详情后焦点回到触发行，而不是落在 body。
    row.blur();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Position detail' })).not.toBeInTheDocument();
    expect(row).toHaveFocus();
  });

  it('switches the position ledger between open and closed instead of stacking both', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...emptySnapshot,
      marketValue: 11000,
      netValue: 1011000,
      openPositionCount: 1,
    });
    mockGetPositions.mockResolvedValue([
      {
        stockCode: '600519',
        stockName: '贵州茅台',
        market: 'cn',
        quantity: 100,
        avgCost: 100,
        currentPrice: 110,
        marketValue: 11000,
        entryDate: '2026-01-05',
        stopLoss: 95,
        targetPrice: 115,
        status: 'open',
      },
      {
        stockCode: '688608',
        stockName: '恒玄科技',
        market: 'cn',
        quantity: 100,
        avgCost: 124.13,
        currentPrice: 129.25,
        marketValue: 12925,
        entryDate: '2026-12-16',
        stopLoss: null,
        targetPrice: null,
        status: 'closed',
        realizedPnl: 500.29,
        realizedPnlPct: 4.03,
      },
    ]);

    render(
      <UiLanguageProvider>
        <PaperTradingPage />
      </UiLanguageProvider>
    );

    await waitFor(() => expect(screen.getByText('贵州茅台')).toBeInTheDocument());
    // 默认只渲染当前持仓，已平仓不再堆在下方。
    expect(screen.queryByText('恒玄科技')).not.toBeInTheDocument();
    const openSwitch = screen.getByRole('button', { name: /^Open/ });
    const closedSwitch = screen.getByRole('button', { name: /^Closed/ });
    expect(openSwitch).toHaveAttribute('aria-pressed', 'true');
    expect(closedSwitch).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('+1,000')).toBeInTheDocument();

    fireEvent.click(closedSwitch);
    await waitFor(() => expect(screen.getByText('恒玄科技')).toBeInTheDocument());
    // 一次只显示一组：切换后当前持仓被卸载。
    expect(screen.queryByText('贵州茅台')).not.toBeInTheDocument();
    expect(closedSwitch).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Win rate/)).toHaveTextContent('100.0%');
    expect(screen.getByText(/Total realized/)).toHaveTextContent('+500.29');

    fireEvent.click(openSwitch);
    await waitFor(() => expect(screen.getByText('贵州茅台')).toBeInTheDocument());
    expect(screen.queryByText('恒玄科技')).not.toBeInTheDocument();
  });

  it('switches between positions, signals and trades tabs', async () => {
    mockGetPositions.mockResolvedValue([
      {
        stockCode: '600519',
        stockName: '贵州茅台',
        market: 'cn',
        quantity: 2000,
        avgCost: 100,
        currentPrice: 100,
        marketValue: 200000,
        entryDate: '2026-01-05',
        stopLoss: 95,
        targetPrice: 115,
        status: 'open',
      },
    ]);
    mockGetSignals.mockResolvedValue({
      items: [{ signalId: 'sig-1', action: 'buy', disposition: 'opened', stockCode: '600519', stockName: '贵州茅台', processedAt: '2026-01-05 10:00:00' }],
      total: 1,
    });
    mockGetTrades.mockResolvedValue({
      items: [{ tradeDate: '2026-01-05', stockCode: '600519', side: 'buy', quantity: 2000, price: 100, reason: '测试' }],
      total: 1,
    });

    render(
      <UiLanguageProvider>
        <PaperTradingPage />
      </UiLanguageProvider>
    );

    // Default tab is positions.
    await waitFor(() => expect(screen.getByText('600519')).toBeInTheDocument());

    // The three top-level tabs are present.
    expect(screen.getByRole('button', { name: 'Positions' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Signals' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Trades' })).toBeInTheDocument();

    // 选中态不能只靠配色：读屏要能从 aria-pressed 听出当前是哪个 Tab。
    expect(screen.getByRole('button', { name: 'Positions' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Signals' })).toHaveAttribute('aria-pressed', 'false');

    // Switch to signals (positions are unmounted, so 贵州茅台 now refers to the signal row).
    screen.getByRole('button', { name: 'Signals' }).click();
    await waitFor(() => expect(screen.getByText('贵州茅台')).toBeInTheDocument());
    expect(screen.getByText('Buy')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Signals' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Positions' })).toHaveAttribute('aria-pressed', 'false');

    // Switch to trades.
    screen.getByRole('button', { name: 'Trades' }).click();
    await waitFor(() => expect(screen.getByText('测试')).toBeInTheDocument());
    expect(screen.getByText('Buy')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Trades' })).toHaveAttribute('aria-pressed', 'true');
  });

  // 翻页没有请求序号守卫时，先翻到第 3 页再翻回第 2 页，第 3 页的响应后到就会覆盖第 2 页：
  // 分页器高亮第 2 页，行内容却是第 3 页的。
  it('ignores a slower page load that lands after a newer one', async () => {
    const signalRow = (signalId: string, stockCode: string, stockName: string) => ({
      signalId,
      action: 'buy',
      disposition: 'opened',
      stockCode,
      stockName,
      processedAt: '2026-01-05 10:00:00',
    });
    let resolveSlowPage: ((value: unknown) => void) | undefined;
    mockGetSignals.mockImplementation((p: number) => {
      if (p === 3) {
        return new Promise((resolve) => {
          resolveSlowPage = resolve;
        });
      }
      if (p === 2) {
        return Promise.resolve({ items: [signalRow('sig-p2', '000001', '平安银行')], total: 60 });
      }
      return Promise.resolve({ items: [signalRow('sig-p1', '600519', '贵州茅台')], total: 60 });
    });

    render(
      <UiLanguageProvider>
        <PaperTradingPage />
      </UiLanguageProvider>
    );

    // 等静态数据加载完、页签渲染出来再切到 Signals。
    await waitFor(() => expect(screen.getByRole('button', { name: 'Signals' })).toBeInTheDocument());
    screen.getByRole('button', { name: 'Signals' }).click();
    await waitFor(() => expect(screen.getByText('贵州茅台')).toBeInTheDocument());

    // 先翻到第 3 页（一直未决），再翻回第 2 页。
    screen.getByRole('button', { name: '3' }).click();
    screen.getByRole('button', { name: '2' }).click();
    await waitFor(() => expect(screen.getByText('平安银行')).toBeInTheDocument());

    // 第 3 页的响应迟到：不得把第 2 页的内容替换掉。
    await act(async () => {
      resolveSlowPage?.({ items: [signalRow('sig-p3', '300750', '宁德时代')], total: 60 });
    });

    expect(screen.getByText('平安银行')).toBeInTheDocument();
    expect(screen.queryByText('宁德时代')).not.toBeInTheDocument();
  });

  it('renders a readable label for the dispositions that mean "wanted to trade but could not"', async () => {
    // 这几种 disposition 此前分别混在 ignored / hold 里，页面上显示成「忽略」「维持」，
    // 而实际原因是账户侧被现金或交易单位挡住了。新增取值若漏配标签，徽章会回退成
    // 裸英文串（`no_cash`），后端侧的 tests/test_paper_disposition_labels.py 守住了
    // 「标签存在」，这里守住「标签真的渲染到了页面上」。
    mockGetSignals.mockResolvedValue({
      items: [
        { signalId: 'sig-nc', action: 'buy', disposition: 'no_cash', stockCode: '600519', stockName: '贵州茅台', processedAt: '2026-01-05 10:00:00' },
        { signalId: 'sig-lt', action: 'buy', disposition: 'lot_too_small', stockCode: '000001', stockName: '平安银行', processedAt: '2026-01-05 10:00:00' },
        { signalId: 'sig-np', action: 'sell', disposition: 'no_position', stockCode: '300750', stockName: '宁德时代', processedAt: '2026-01-05 10:00:00' },
        { signalId: 'sig-nf', action: 'buy', disposition: 'no_fill', stockCode: '601318', stockName: '中国平安', processedAt: '2026-01-05 10:00:00' },
      ],
      total: 4,
    });

    render(
      <UiLanguageProvider>
        <PaperTradingPage />
      </UiLanguageProvider>
    );

    // 默认落在持仓页且本用例没有持仓，先切到信号页。
    await waitFor(() => expect(screen.getByRole('button', { name: 'Signals' })).toBeInTheDocument());
    screen.getByRole('button', { name: 'Signals' }).click();

    await waitFor(() => expect(screen.getByText('No cash')).toBeInTheDocument());
    expect(screen.getByText('Below one lot')).toBeInTheDocument();
    expect(screen.getByText('No position')).toBeInTheDocument();
    expect(screen.getByText('No fill')).toBeInTheDocument();

    // 取值本身不得直接透给用户。
    for (const raw of ['no_cash', 'lot_too_small', 'no_position', 'no_fill']) {
      expect(screen.queryByText(raw)).not.toBeInTheDocument();
    }
  });
});
