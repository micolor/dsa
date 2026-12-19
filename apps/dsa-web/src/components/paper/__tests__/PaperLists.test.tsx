import type { ReactNode } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UiLanguageProvider } from '../../../contexts/UiLanguageContext';
import { PaperClosedPositions } from '../PaperClosedPositions';
import { PaperOpenPositions } from '../PaperOpenPositions';
import { PaperRecordsList } from '../PaperRecordsList';
import type { PaperPosition, PaperSignalRecord, PaperTrade } from '../../../types/paper';

const renderWithLanguage = (ui: ReactNode) => render(<UiLanguageProvider>{ui}</UiLanguageProvider>);

const baseListProps = {
  signalTotal: 0,
  tradeTotal: 0,
  page: 1,
  pageSize: 20,
  onPageChange: () => {},
  language: 'zh' as const,
};

describe('PaperRecordsList', () => {
  it('groups signals by natural day and shows the clock once per row', () => {
    const signals: PaperSignalRecord[] = [
      { signalId: 1, action: 'buy', disposition: 'opened', processedAt: '2026-12-11T10:01:00', stockCode: '600519', stockName: '贵州茅台' },
      { signalId: 2, action: 'sell', disposition: 'closed', processedAt: '2026-12-11T14:20:00', stockCode: '000001', stockName: '平安银行' },
      { signalId: 3, action: 'buy', disposition: 'opened', processedAt: '2026-12-10T09:45:00', stockCode: '600519', stockName: '贵州茅台' },
    ];

    renderWithLanguage(
      <PaperRecordsList
        mode="signals"
        signals={signals}
        trades={[]}
        {...baseListProps}
        signalTotal={signals.length}
      />,
    );

    // 同一天只出现一个分组标题，避免每行重复完整日期。
    expect(screen.getAllByText(/12-11/)).toHaveLength(1);
    // 桌面与手机各有一份时间节点，同一时刻会出现两次（各自只在一个断点可见）。
    expect(screen.getAllByText('10:01').length).toBeGreaterThan(0);
    expect(screen.getAllByText('14:20').length).toBeGreaterThan(0);
  });

  it('groups trades by day, signs the cash flow and keeps the trigger reason', () => {
    const trades: PaperTrade[] = [
      {
        stockCode: '600519', stockName: '贵州茅台', side: 'buy', quantity: 100, price: 10,
        amount: 1000, fee: 0, tradeDate: '2026-12-11', createdAt: '2026-12-11T09:35:00', reason: 'signal_action',
      },
      {
        stockCode: '600519', stockName: '贵州茅台', side: 'sell', quantity: 100, price: 11,
        amount: 1100, fee: 0, tradeDate: '2026-12-11', createdAt: '2026-12-11T14:05:00', reason: 'stop_loss',
      },
      {
        // 盘后操作：落库时间已跨到次日，但账本仍属于 12-11 这个交易会话。
        stockCode: '003096', stockName: '中欧医疗健康混合C', side: 'sell', quantity: 100, price: 1.7,
        amount: 170, fee: 0, tradeDate: '2026-12-11', createdAt: '2026-12-12T13:05:25+00:00', reason: null,
      },
    ];

    renderWithLanguage(
      <PaperRecordsList
        mode="trades"
        signals={[]}
        trades={trades}
        {...baseListProps}
        tradeTotal={trades.length}
      />,
    );

    // 三条流水都归在 12-11 交易会话下，即使其中一条次日才落库。
    expect(screen.getAllByText(/12-11/)).toHaveLength(1);
    // 跨日的落库时间补上日期，避免被读成 12-11 当天 21:05 成交。
    expect(screen.getAllByText(/^12-1[23] \d{2}:\d{2}$/).length).toBeGreaterThan(0);
    // 买入是现金流出、卖出是现金流入，符号要和方向一致。
    expect(screen.getByText('-1,000')).toBeInTheDocument();
    expect(screen.getByText('+1,100')).toBeInTheDocument();
    expect(screen.getByText('止损退出')).toBeInTheDocument();
  });
});

describe('PaperOpenPositions', () => {
  it('shows the position weight and a labelled risk track', () => {
    renderWithLanguage(
      <PaperOpenPositions
        language="zh"
        netValue={50_000}
        positions={[{
          stockCode: '600519',
          stockName: '贵州茅台',
          market: 'cn',
          quantity: 100,
          avgCost: 95,
          currentPrice: 100,
          marketValue: 10_000,
          entryDate: '2026-12-11',
          stopLoss: 90,
          targetPrice: 110,
          status: 'open',
        }]}
      />,
    );

    expect(screen.getByText('占净值 20.0%')).toBeInTheDocument();
    // 风险轨迹要能被读屏描述成「止损 / 现价 / 目标价」，而不是一条纯装饰的线。
    expect(screen.getByRole('img', { name: /止损 90\.00.*现价 100\.00.*目标价 110\.00/ })).toBeInTheDocument();
  });
});

describe('PaperClosedPositions', () => {
  const makeClosed = (index: number): PaperPosition => ({
    stockCode: `${String(index).padStart(6, '0')}`,
    stockName: `股票${index}`,
    market: 'cn',
    quantity: 100,
    avgCost: 10,
    currentPrice: 11,
    marketValue: 1100,
    entryDate: '2026-11-25',
    stopLoss: null,
    targetPrice: null,
    status: 'closed',
    realizedPnl: 100,
    realizedPnlPct: 10,
  });

  it('shows the first eight rows and expands the rest on demand', () => {
    const positions = Array.from({ length: 10 }, (_, index) => makeClosed(index + 1));
    renderWithLanguage(<PaperClosedPositions positions={positions} language="zh" />);

    expect(screen.getByText('股票8')).toBeInTheDocument();
    expect(screen.queryByText('股票10')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '查看全部 10 笔' }));
    expect(screen.getByText('股票10')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(screen.queryByText('股票10')).not.toBeInTheDocument();
  });

  it('filters the ledger by wins and losses', () => {
    const positions = [
      { ...makeClosed(1), stockName: '盈利一', realizedPnl: 100, realizedPnlPct: 10 },
      { ...makeClosed(2), stockName: '亏损一', realizedPnl: -100, realizedPnlPct: -10 },
    ];
    renderWithLanguage(<PaperClosedPositions positions={positions} language="zh" />);

    fireEvent.click(screen.getByRole('button', { name: /^亏损/ }));
    expect(screen.getByText('亏损一')).toBeInTheDocument();
    expect(screen.queryByText('盈利一')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^全部/ }));
    expect(screen.getByText('盈利一')).toBeInTheDocument();
  });

  it('opens details from a closed row and its keyboard-reachable action', () => {
    const onSelect = vi.fn();
    renderWithLanguage(<PaperClosedPositions positions={[makeClosed(1)]} language="zh" onSelect={onSelect} />);

    fireEvent.click(screen.getByRole('button', { name: /查看详情/ }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0]).toMatchObject({ stockCode: '000001', status: 'closed' });
  });
});
