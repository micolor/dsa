import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PortfolioPositionDetail } from '../PortfolioPositionDetail';
import { PORTFOLIO_TEXT } from '../../../locales/featureText';
import type { PortfolioPositionDetailRow } from '../PortfolioPositionDetail';

const baseRow = {
  symbol: 'fund:003096',
  accountId: 1,
  accountName: 'ANWEN',
  quantity: 13400,
  avgCost: 2.2126,
  lastPrice: 1.7429,
  marketValueBase: 23354.86,
  unrealizedPnlBase: -6293.98,
  unrealizedPnlPct: -21.23,
  market: 'cn',
  currency: 'CNY',
} as unknown as PortfolioPositionDetailRow;

const renderDetail = (row: PortfolioPositionDetailRow) => render(
  <PortfolioPositionDetail
    text={PORTFOLIO_TEXT.zh}
    row={row}
    priceHistory={[]}
    priceHistoryLoading={false}
    decisionActionLabels={{}}
    analysisLoading={false}
    onAnalyze={vi.fn()}
    onClose={vi.fn()}
  />,
);

describe('PortfolioPositionDetail', () => {
  it('disables analysis for fund positions instead of leaving a dead button', () => {
    renderDetail(baseRow);

    // 基金没有个股分析链路：按钮必须禁用并说明原因，而不是点了没有任何反应。
    expect(screen.getByRole('button', { name: '基金按净值估值' })).toBeDisabled();
  });

  it('keeps analysis available for stock positions', () => {
    renderDetail({ ...baseRow, symbol: '600519' });

    expect(screen.getByRole('button', { name: '提交分析' })).toBeEnabled();
  });
});
