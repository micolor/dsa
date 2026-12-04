import { ClipboardList, RefreshCw } from 'lucide-react';
import { Button, DatePicker, EmptyState, Select } from '../common';
import type { PortfolioText } from '../../locales/featureText';
import { formatUiText } from '../../i18n/uiText';
import {
  formatCashDirectionLabel,
  formatCorporateActionLabel,
  formatPriceDecimal,
  formatSideLabel,
} from '../../utils/portfolioFormat';
import { cn } from '../../utils/cn';
import type {
  PortfolioCashDirection,
  PortfolioCorporateActionType,
  PortfolioCashLedgerListItem,
  PortfolioCorporateActionListItem,
  PortfolioSide,
  PortfolioTradeListItem,
} from '../../types/portfolio';


export type PortfolioEventType = 'trade' | 'cash' | 'corporate';

export type PortfolioEventsTableProps = {
  text: PortfolioText;
  eventType: PortfolioEventType;
  tradeEvents: PortfolioTradeListItem[];
  cashEvents: PortfolioCashLedgerListItem[];
  corporateEvents: PortfolioCorporateActionListItem[];
  eventLoading: boolean;
  eventPage: number;
  totalEventPages: number;
  accountNameOf: (accountId: number) => string;
  stockNameOf: (symbol: string) => string | undefined;
  onRequestDelete: (item: { eventType: PortfolioEventType; id: number; message: string }) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
};

const PORTFOLIO_LIST_HEAD_CLASS =
  'sticky top-0 z-10 bg-card text-xs text-muted-text border-b border-border/60';
const PORTFOLIO_EVENT_LIST_SCROLL_CLASS = 'max-h-[min(56vh,34rem)] overflow-auto';
const PORTFOLIO_INPUT_CLASS =
  'input-surface input-focus-glow h-11 w-full rounded-xl border bg-transparent px-4 text-sm transition-[border-color,background-color,box-shadow] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60';

export function PortfolioEventsTable({
  text,
  eventType,
  tradeEvents,
  cashEvents,
  corporateEvents,
  eventLoading,
  eventPage,
  totalEventPages,
  accountNameOf,
  stockNameOf,
  onRequestDelete,
  onPrevPage,
  onNextPage,
}: PortfolioEventsTableProps) {
  return (
    <>
      <div className={`flex min-h-[min(24rem,48vh)] flex-col rounded-lg border border-border/60 ${PORTFOLIO_EVENT_LIST_SCROLL_CLASS}`}>
              {eventType === 'trade' ? (
                <table className="w-full text-sm">
                  <thead className={PORTFOLIO_LIST_HEAD_CLASS}>
                    <tr>
                      <th scope="col" className="text-left py-2 pl-3 pr-2">{text.eventColAccount}</th>
                      <th scope="col" className="text-left py-2 pr-2">{text.eventColDate}</th>
                      <th scope="col" className="text-left py-2 pr-2">{text.eventColSide}</th>
                      <th scope="col" className="text-left py-2 pr-2">{text.eventColCode}</th>
                      <th scope="col" className="text-right py-2 pr-2">{text.eventColQuantity}</th>
                      <th scope="col" className="text-right py-2 pr-2">{text.eventColPrice}</th>
                      <th scope="col" className="text-right py-2 pr-2">{text.eventColFee}</th>
                      <th scope="col" className="text-right py-2 pr-2">{text.eventColTax}</th>
                      <th scope="col" className="w-20 text-right py-2 pr-3">{text.eventColAction}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tradeEvents.map((item) => (
                      <tr key={`t-${item.id}`} className="border-b border-border/40 text-xs text-secondary-text">
                        <td className="py-2 pl-3 pr-2 whitespace-nowrap">{accountNameOf(item.accountId)}</td>
                        <td className="py-2 pr-2 whitespace-nowrap">{item.tradeDate}</td>
                        <td className="py-2 pr-2">{formatSideLabel(item.side)}</td>
                        <td className="py-2 pr-2 font-mono">{item.symbol}
                          {stockNameOf(item.symbol) ? (
                            <div className="font-sans text-[11px] text-secondary-text">{stockNameOf(item.symbol)}</div>
                          ) : null}
                        </td>
                        <td className="py-2 pr-2 text-right whitespace-nowrap">{formatPriceDecimal(item.quantity, 2)}</td>
                        <td className="py-2 pr-2 text-right whitespace-nowrap">{formatPriceDecimal(item.price, 4)}</td>
                        <td className="py-2 pr-2 text-right whitespace-nowrap">{formatPriceDecimal(item.fee, 2)}</td>
                        <td className="py-2 pr-2 text-right whitespace-nowrap">{formatPriceDecimal(item.tax, 2)}</td>
                        <td className="py-2 pr-3 text-right">
                          <Button
                            type="button"
                            variant="secondary"
                            size="xsm"
                            className="shrink-0"
                            onClick={() => onRequestDelete({
                              eventType: 'trade',
                              id: item.id,
                              message: formatUiText(text.deleteTradeMessage, { date: item.tradeDate, side: formatSideLabel(item.side), symbol: item.symbol, quantity: item.quantity, price: item.price }),
                            })}
                          >
                            {text.eventDeleteAction}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}

              {eventType === 'cash' ? (
                <table className="w-full text-sm">
                  <thead className={PORTFOLIO_LIST_HEAD_CLASS}>
                    <tr>
                      <th scope="col" className="text-left py-2 pl-3 pr-2">{text.eventColAccount}</th>
                      <th scope="col" className="text-left py-2 pr-2">{text.eventColDate}</th>
                      <th scope="col" className="text-left py-2 pr-2">{text.eventColSide}</th>
                      <th scope="col" className="text-right py-2 pr-2">{text.eventColAmount}</th>
                      <th scope="col" className="text-left py-2 pr-2">{text.eventColCurrency}</th>
                      <th scope="col" className="w-20 text-right py-2 pr-3">{text.eventColAction}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cashEvents.map((item) => (
                      <tr key={`c-${item.id}`} className="border-b border-border/40 text-xs text-secondary-text">
                        <td className="py-2 pl-3 pr-2 whitespace-nowrap">{accountNameOf(item.accountId)}</td>
                        <td className="py-2 pr-2 whitespace-nowrap">{item.eventDate}</td>
                        <td className="py-2 pr-2">{formatCashDirectionLabel(item.direction)}</td>
                        <td className="py-2 pr-2 text-right whitespace-nowrap">{formatPriceDecimal(item.amount, 2)}</td>
                        <td className="py-2 pr-2">{item.currency}</td>
                        <td className="py-2 pr-3 text-right">
                          <Button
                            type="button"
                            variant="secondary"
                            size="xsm"
                            className="shrink-0"
                            onClick={() => onRequestDelete({
                              eventType: 'cash',
                              id: item.id,
                              message: formatUiText(text.deleteCashMessage, { date: item.eventDate, direction: formatCashDirectionLabel(item.direction), amount: item.amount, currency: item.currency }),
                            })}
                          >
                            {text.eventDeleteAction}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}

              {eventType === 'corporate' ? (
                <table className="w-full text-sm">
                  <thead className={PORTFOLIO_LIST_HEAD_CLASS}>
                    <tr>
                      <th scope="col" className="text-left py-2 pl-3 pr-2">{text.eventColAccount}</th>
                      <th scope="col" className="text-left py-2 pr-2">{text.eventColDate}</th>
                      <th scope="col" className="text-left py-2 pr-2">{text.eventColType}</th>
                      <th scope="col" className="text-left py-2 pr-2">{text.eventColCode}</th>
                      <th scope="col" className="text-right py-2 pr-2">{text.eventColDividendPerShare}</th>
                      <th scope="col" className="text-right py-2 pr-2">{text.eventColSplitRatio}</th>
                      <th scope="col" className="w-20 text-right py-2 pr-3">{text.eventColAction}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {corporateEvents.map((item) => (
                      <tr key={`ca-${item.id}`} className="border-b border-border/40 text-xs text-secondary-text">
                        <td className="py-2 pl-3 pr-2 whitespace-nowrap">{accountNameOf(item.accountId)}</td>
                        <td className="py-2 pr-2 whitespace-nowrap">{item.effectiveDate}</td>
                        <td className="py-2 pr-2">{formatCorporateActionLabel(item.actionType)}</td>
                        <td className="py-2 pr-2 font-mono">{item.symbol}</td>
                        <td className="py-2 pr-2 text-right whitespace-nowrap">
                          {item.cashDividendPerShare != null ? formatPriceDecimal(item.cashDividendPerShare, 4) : '--'}
                        </td>
                        <td className="py-2 pr-2 text-right whitespace-nowrap">
                          {item.splitRatio != null ? formatPriceDecimal(item.splitRatio, 4) : '--'}
                        </td>
                        <td className="py-2 pr-3 text-right">
                          <Button
                            type="button"
                            variant="secondary"
                            size="xsm"
                            className="shrink-0"
                            onClick={() => onRequestDelete({
                              eventType: 'corporate',
                              id: item.id,
                              message: formatUiText(text.deleteCorporateMessage, { date: item.effectiveDate, action: formatCorporateActionLabel(item.actionType), symbol: item.symbol }),
                            })}
                          >
                            {text.eventDeleteAction}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}

              {!eventLoading
                && ((eventType === 'trade' && tradeEvents.length === 0)
                  || (eventType === 'cash' && cashEvents.length === 0)
                  || (eventType === 'corporate' && corporateEvents.length === 0)) ? (
                    <EmptyState
                      title={text.eventEmptyTitle}
                      description={text.eventEmptyDescription}
                      icon={<ClipboardList className="h-6 w-6" />}
                      className="flex flex-1 flex-col items-center justify-center border-none bg-transparent px-3 py-6 shadow-none"
                    />
                  ) : null}
            </div>
            <div className="flex items-center justify-between text-xs text-secondary-text">
              <span>{formatUiText(text.eventPagination, { page: eventPage, total: totalEventPages })}</span>
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="sm" disabled={eventPage <= 1}
                  onClick={onPrevPage}>
                  {text.eventPrevPage}
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={eventPage >= totalEventPages}
                  onClick={onNextPage}>
                  {text.eventNextPage}
                </Button>
              </div>
            </div>
    </>
  );
}

export type PortfolioEventsToolbarProps = {
  text: PortfolioText;
  eventType: PortfolioEventType;
  setEventType: (value: string) => void;
  eventDateFrom: string;
  setEventDateFrom: (value: string) => void;
  eventDateTo: string;
  setEventDateTo: (value: string) => void;
  eventSymbol: string;
  setEventSymbol: (value: string) => void;
  eventSide: '' | PortfolioSide;
  setEventSide: (value: string) => void;
  eventDirection: '' | PortfolioCashDirection;
  setEventDirection: (value: string) => void;
  eventActionType: '' | PortfolioCorporateActionType;
  setEventActionType: (value: string) => void;
  eventLoading: boolean;
  onRefresh: () => void;
};

export function PortfolioEventsToolbar({ text, eventType, setEventType, eventDateFrom, setEventDateFrom, eventDateTo, setEventDateTo, eventSymbol, setEventSymbol, eventSide, setEventSide, eventDirection, setEventDirection, eventActionType, setEventActionType, eventLoading, onRefresh }: PortfolioEventsToolbarProps) {
  return (
    <>
            {/* Toolbar: type toggle + inline focus chip + primary filters */}
            <div className="flex flex-wrap items-center gap-2">
              <Select
                className="w-32"
                value={eventType}
                onChange={(v) => setEventType(v as PortfolioEventType)}
                ariaLabel={text.eventTypesAria}
                options={[
                  { value: 'trade', label: text.eventTypeTrade },
                  { value: 'cash', label: text.eventTypeCash },
                  { value: 'corporate', label: text.eventTypeCorporate },
                ]}
              />

              <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
                <DatePicker className="w-32" value={eventDateFrom} onChange={setEventDateFrom} placeholder={text.eventDateFromPlaceholder} />
                <DatePicker className="w-32" value={eventDateTo} onChange={setEventDateTo} placeholder={text.eventDateToPlaceholder} />
                {(eventType === 'trade' || eventType === 'corporate') ? (
                  <input className={cn(PORTFOLIO_INPUT_CLASS, 'w-28')} placeholder={text.eventSymbolPlaceholder} value={eventSymbol}
                    onChange={(e) => setEventSymbol(e.target.value)} aria-label={text.eventSymbolFilter} />
                ) : null}
                {eventType === 'trade' ? (
                  <Select
                    className="w-32"
                    value={eventSide}
                    onChange={(v) => setEventSide(v as '' | PortfolioSide)}
                    ariaLabel={text.eventSideAria}
                    options={[
                      { value: '', label: text.eventAllSides },
                      { value: 'buy', label: text.sideBuy },
                      { value: 'sell', label: text.sideSell },
                    ]}
                  />
                ) : null}
                {eventType === 'cash' ? (
                  <Select
                    className="w-32"
                    value={eventDirection}
                    onChange={(v) => setEventDirection(v as '' | PortfolioCashDirection)}
                    ariaLabel={text.eventCashDirectionAria}
                    options={[
                      { value: '', label: text.eventAllSides },
                      { value: 'in', label: text.eventInflow },
                      { value: 'out', label: text.eventOutflow },
                    ]}
                  />
                ) : null}
                {eventType === 'corporate' ? (
                  <Select
                    className="w-32"
                    value={eventActionType}
                    onChange={(v) => setEventActionType(v as '' | PortfolioCorporateActionType)}
                    ariaLabel={text.corporateTypeAria}
                    options={[
                      { value: '', label: text.eventAllCorporate },
                      { value: 'cash_dividend', label: text.eventCashDividend },
                      { value: 'split_adjustment', label: text.eventSplitAdjustment },
                    ]}
                  />
                ) : null}
                <Button type="button" variant="secondary" size="sm" onClick={() => onRefresh()} disabled={eventLoading}>
                  <RefreshCw className={`h-4 w-4 ${eventLoading ? 'animate-spin' : ''}`} />
                  <span className="sr-only">{eventLoading ? text.loading : text.refreshingEvents}</span>
                </Button>
              </div>
            </div>
    </>
  );
}
