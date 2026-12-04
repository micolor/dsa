import type React from 'react';
import { Sparkles } from 'lucide-react';
import { Badge, Button } from '../common';
import { PortfolioSignalSummary } from '../decision-signals/DecisionSignalDisplay';
import type { PortfolioText } from '../../locales/featureText';
import { pnlToneClass } from '../../utils/pnlTone';
import {
  formatPositionMoney,
  formatPositionPrice,
  formatPositionSymbol,
  formatPriceDecimal,
  formatSignedPct,
  getPositionPriceLabel,
  hasPositionPrice,
  isFundSymbol,
} from '../../utils/portfolioFormat';
import type { DecisionSignalItem } from '../../types/decisionSignals';
import type { PortfolioPositionItem } from '../../types/portfolio';


const PORTFOLIO_LIST_SCROLL_CLASS = 'max-h-[min(44vh,28rem)] overflow-auto';
const PORTFOLIO_LIST_HEAD_CLASS =
  'sticky top-0 z-10 bg-card text-xs text-muted-text border-b border-border/60';

export type PortfolioPositionRow = PortfolioPositionItem & {
  accountId: number;
  accountName: string;
};

export type PortfolioPositionsTableProps = {
  text: PortfolioText;
  rows: PortfolioPositionRow[];
  portfolioColumnLabel: string;
  sortHeader: (label: string, key: string) => React.ReactNode;
  sortAriaProps: (key: string) => React.AriaAttributes;
  signalByPositionKey: Map<string, DecisionSignalItem>;
  stopLossByPositionKey: Map<string, { isTriggered: boolean; lossPct: number }>;
  concentrationAlertSymbols: Set<string>;
  positionAnalysisLoadingKeys: Record<string, true>;
  portfolioSignalsLoading: boolean;
  stockNameOf: (symbol: string) => string | undefined;
  onOpenDetail: (row: PortfolioPositionRow) => void;
  onFocusPosition: (row: PortfolioPositionRow) => void;
  onAnalyzePosition: (row: PortfolioPositionRow) => Promise<void>;
};

export function PortfolioPositionsTable({
  text,
  rows,
  portfolioColumnLabel,
  sortHeader,
  sortAriaProps,
  signalByPositionKey,
  stopLossByPositionKey,
  concentrationAlertSymbols,
  positionAnalysisLoadingKeys,
  portfolioSignalsLoading,
  stockNameOf,
  onOpenDetail,
  onFocusPosition,
  onAnalyzePosition,
}: PortfolioPositionsTableProps) {
  return (
            <div className={PORTFOLIO_LIST_SCROLL_CLASS}>
              <table className="min-w-[860px] w-full text-sm">
                <thead className={PORTFOLIO_LIST_HEAD_CLASS}>
                  <tr>
                    <th scope="col" {...sortAriaProps('accountName')} className="text-left py-2 pr-2 whitespace-nowrap">{sortHeader(text.account, 'accountName')}</th>
                    <th scope="col" {...sortAriaProps('symbol')} className="text-left py-2 pr-2 whitespace-nowrap">{sortHeader(text.code, 'symbol')}</th>
                    <th scope="col" {...sortAriaProps('quantity')} className="text-right py-2 pr-2 tabular-nums whitespace-nowrap">{sortHeader(text.quantity, 'quantity')}</th>
                    <th scope="col" {...sortAriaProps('avgCost')} className="text-right py-2 pr-2 tabular-nums whitespace-nowrap">{sortHeader(text.avgCost, 'avgCost')}</th>
                    <th scope="col" {...sortAriaProps('lastPrice')} className="text-right py-2 pr-2 tabular-nums whitespace-nowrap">{sortHeader(text.lastPrice, 'lastPrice')}</th>
                    <th scope="col" {...sortAriaProps('marketValueBase')} className="text-right py-2 pr-2 tabular-nums whitespace-nowrap">{sortHeader(text.marketValue, 'marketValueBase')}</th>
                    <th scope="col" {...sortAriaProps('unrealizedPnlBase')} className="text-right py-2 pr-3 tabular-nums whitespace-nowrap">{sortHeader(text.unrealizedPnl, 'unrealizedPnlBase')}</th>
                    <th scope="col" {...sortAriaProps('unrealizedPnlPct')} className="text-right py-2 pr-3 tabular-nums whitespace-nowrap">{sortHeader(text.returnPct, 'unrealizedPnlPct')}</th>
                    <th scope="col" className="min-w-[8rem] text-right py-2 pr-3 whitespace-nowrap">{portfolioColumnLabel}</th>
                    <th scope="col" className="w-20 text-right py-2 whitespace-nowrap">{text.action}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const rowKey = `${row.accountId}-${row.symbol}-${row.market}`;
                    const analyzing = Boolean(positionAnalysisLoadingKeys[rowKey]);
                    const signal = signalByPositionKey.get(rowKey);
                    const stockName = stockNameOf(row.symbol);
                    const stopLoss = stopLossByPositionKey.get(`${row.accountId}-${row.symbol}`);
                    const isConcentrationAlert = concentrationAlertSymbols.has(row.symbol);
                    return (
                    <tr
                      key={rowKey}
                      className="cursor-pointer border-b border-border/40 transition-colors hover:bg-elevated/40"
                      onClick={() => onFocusPosition(row)}
                    >
                      <td className="py-2 pr-2 text-secondary-text">{row.accountName}</td>
                      <td className="py-2 pr-2">
                        <div className="flex items-center gap-1.5 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); onOpenDetail(row); }}
                            className="font-mono text-foreground whitespace-nowrap transition-colors hover:text-primary focus:outline-none"
                          >
                            {formatPositionSymbol(row.symbol)}
                          </button>
                          {(isConcentrationAlert || stopLoss || row.priceStale) ? (
                            <span className="flex items-center gap-1">
                              {isConcentrationAlert ? <Badge variant="warning" className="px-1.5 py-0 text-[10px] leading-4">{text.badgeConcentration}</Badge> : null}
                              {stopLoss ? <Badge variant={stopLoss.isTriggered ? 'danger' : 'warning'} className="px-1.5 py-0 text-[10px] leading-4">{stopLoss.isTriggered ? text.badgeStopLossTriggered : text.badgeStopLossNear}</Badge> : null}
                              {row.priceStale ? <Badge variant="warning" className="px-1.5 py-0 text-[10px] leading-4">{text.badgeStalePrice}</Badge> : null}
                            </span>
                          ) : null}
                        </div>
                        {stockName ? <div className="text-[11px] text-secondary-text">{stockName}</div> : null}
                        {isFundSymbol(row.symbol) ? (
                          <div className="text-[11px] text-secondary-text">{text.otcFund}</div>
                        ) : null}
                      </td>
                      <td className="py-2 pr-2 text-right whitespace-nowrap tabular-nums">{formatPriceDecimal(row.quantity, 2)}</td>
                      <td className="py-2 pr-2 text-right whitespace-nowrap tabular-nums">{formatPriceDecimal(row.avgCost, 4)}</td>
                      <td className="py-2 pr-2 text-right whitespace-nowrap tabular-nums">
                        <div>{formatPositionPrice(row)}</div>
                        <div className={`text-[11px] ${hasPositionPrice(row) ? 'text-secondary-text' : 'text-warning'}`}>
                          {getPositionPriceLabel(row)}
                        </div>
                      </td>
                      <td className="py-2 pr-2 text-right whitespace-nowrap tabular-nums">{formatPositionMoney(row.marketValueBase, row)}</td>
                      <td
                        className={`py-2 pr-3 text-right whitespace-nowrap tabular-nums ${
                          hasPositionPrice(row)
                            ? pnlToneClass(row.unrealizedPnlBase) || 'text-foreground'
                            : 'text-secondary-text'
                        }`}
                      >
                        {formatPositionMoney(row.unrealizedPnlBase, row)}
                      </td>
                      <td
                        className={`py-2 pr-3 text-right whitespace-nowrap tabular-nums ${
                          hasPositionPrice(row) && row.unrealizedPnlPct !== null && row.unrealizedPnlPct !== undefined
                            ? pnlToneClass(row.unrealizedPnlPct) || 'text-foreground'
                            : 'text-secondary-text'
                        }`}
                      >
                        {formatSignedPct(row.unrealizedPnlPct)}
                      </td>
                      <td className="py-2 pr-3 text-right align-top">
                        <PortfolioSignalSummary item={signal} loading={portfolioSignalsLoading} />
                      </td>
                      <td className="py-2 text-right">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="whitespace-nowrap"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onAnalyzePosition(row);
                          }}
                          disabled={analyzing || isFundSymbol(row.symbol)}
                        >
                          <Sparkles className={`h-3.5 w-3.5 ${analyzing ? 'animate-pulse' : ''}`} />
                          {isFundSymbol(row.symbol) ? text.fundNavValuation : analyzing ? text.submitting : text.analyze}
                        </Button>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
  );
}
