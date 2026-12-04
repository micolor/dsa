import type React from 'react';
import { Button, DatePicker, InlineAlert, Select } from '../common';
import { StockAutocomplete } from '../StockAutocomplete';
import type { PortfolioText } from '../../locales/featureText';
import { formatUiText } from '../../i18n/uiText';
import {
  formatBrokerLabel,
  getCsvCommitVariant,
  getCsvParseVariant,
} from '../../utils/portfolioFormat';
import type {
  PortfolioCashDirection,
  PortfolioCorporateActionType,
  PortfolioImportBrokerItem,
  PortfolioImportCommitResponse,
  PortfolioImportParseResponse,
  PortfolioSide,
} from '../../types/portfolio';


const PORTFOLIO_INPUT_CLASS =
  'input-surface input-focus-glow h-11 w-full rounded-xl border bg-transparent px-4 text-sm transition-[border-color,background-color,box-shadow] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60';
const PORTFOLIO_FILE_PICKER_CLASS =
  'input-surface input-focus-glow flex h-11 w-full cursor-pointer items-center justify-center rounded-xl border bg-transparent px-4 text-sm transition-[border-color,background-color,box-shadow] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60';

export type TradeFormState = {
  symbol: string;
  tradeDate: string;
  side: PortfolioSide;
  quantity: string;
  price: string;
  fee: string;
  tax: string;
  tradeUid: string;
  note: string;
};

export type CashFormState = {
  eventDate: string;
  direction: PortfolioCashDirection;
  amount: string;
  currency: string;
  note: string;
};

export type CorporateFormState = {
  symbol: string;
  effectiveDate: string;
  actionType: PortfolioCorporateActionType;
  cashDividendPerShare: string;
  splitRatio: string;
  note: string;
};

export type PortfolioTradeFormProps = {
  text: PortfolioText;
  writeBlocked: boolean;
  tradeFormRef: React.RefObject<HTMLFormElement | null>;
  tradeForm: TradeFormState;
  setTradeForm: React.Dispatch<React.SetStateAction<TradeFormState>>;
  tradeSubmitting: boolean;
  writableAccountId?: number;
  handleTradeSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  handleTradeStockSelect: (code: string) => void;
  onClose: () => void;
};

export function PortfolioTradeForm({ text, writeBlocked, tradeFormRef, tradeForm, setTradeForm, tradeSubmitting, writableAccountId, handleTradeSubmit, handleTradeStockSelect, onClose }: PortfolioTradeFormProps) {
  return (
    <>
        {writeBlocked ? <p className="mb-3 text-xs text-secondary-text">{text.writeBlockedInline}</p> : null}
        <form ref={tradeFormRef} className="space-y-2" onSubmit={handleTradeSubmit}>
          <StockAutocomplete
            value={tradeForm.symbol}
            onChange={(v) => setTradeForm((prev) => ({ ...prev, symbol: v }))}
            onSubmit={handleTradeStockSelect}
            onEnterSubmit={() => tradeFormRef.current?.requestSubmit()}
            keepClosedAfterSelect
            placeholder={text.tradeSymbolPlaceholder}
            ariaLabel={text.tradeSymbolAria}
          />
          <div className="grid grid-cols-2 gap-2">
            <DatePicker value={tradeForm.tradeDate} onChange={(v) => setTradeForm((prev) => ({ ...prev, tradeDate: v }))} />
            <Select
              ariaLabel={text.sideAria}
              value={tradeForm.side}
              onChange={(v) => setTradeForm((prev) => ({ ...prev, side: v as PortfolioSide }))}
              options={[
                { value: 'buy', label: text.sideBuy },
                { value: 'sell', label: text.sideSell },
              ]}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input className={PORTFOLIO_INPUT_CLASS} type="number" min="0" step="0.0001" placeholder={text.tradeQuantityPlaceholder} value={tradeForm.quantity}
              onChange={(e) => setTradeForm((prev) => ({ ...prev, quantity: e.target.value }))} required />
            <input className={PORTFOLIO_INPUT_CLASS} type="number" min="0" step="0.0001" placeholder={text.tradePricePlaceholder} value={tradeForm.price}
              onChange={(e) => setTradeForm((prev) => ({ ...prev, price: e.target.value }))} required />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input className={PORTFOLIO_INPUT_CLASS} type="number" min="0" step="0.0001" placeholder={text.feePlaceholder} value={tradeForm.fee}
              onChange={(e) => setTradeForm((prev) => ({ ...prev, fee: e.target.value }))} />
            <input className={PORTFOLIO_INPUT_CLASS} type="number" min="0" step="0.0001" placeholder={text.taxPlaceholder} value={tradeForm.tax}
              onChange={(e) => setTradeForm((prev) => ({ ...prev, tax: e.target.value }))} />
          </div>
          <p className="text-xs text-secondary-text">{text.feeTaxHint}</p>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" size="lg" className="flex-1" disabled={!writableAccountId || tradeSubmitting} isLoading={tradeSubmitting}>{text.submitTrade}</Button>
            <Button type="button" variant="outline" size="lg" onClick={onClose}>{text.close}</Button>
          </div>
        </form>
    </>
  );
}

export type PortfolioCashFormProps = {
  text: PortfolioText;
  writeBlocked: boolean;
  cashForm: CashFormState;
  setCashForm: React.Dispatch<React.SetStateAction<CashFormState>>;
  cashSubmitting: boolean;
  writableAccountId?: number;
  writableAccountCurrency?: string;
  handleCashSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
};

export function PortfolioCashForm({ text, writeBlocked, cashForm, setCashForm, cashSubmitting, writableAccountId, writableAccountCurrency, handleCashSubmit, onClose }: PortfolioCashFormProps) {
  return (
    <>
        {writeBlocked ? <p className="mb-3 text-xs text-secondary-text">{text.writeBlockedInline}</p> : null}
        <form className="space-y-2" onSubmit={handleCashSubmit}>
          <div className="grid grid-cols-2 gap-2">
            <DatePicker value={cashForm.eventDate} onChange={(v) => setCashForm((prev) => ({ ...prev, eventDate: v }))} />
            <Select
              ariaLabel={text.eventCashDirectionAria}
              value={cashForm.direction}
              onChange={(v) => setCashForm((prev) => ({ ...prev, direction: v as PortfolioCashDirection }))}
              options={[
                { value: 'in', label: text.eventInflow },
                { value: 'out', label: text.eventOutflow },
              ]}
            />
          </div>
          <input className={PORTFOLIO_INPUT_CLASS} type="number" min="0" step="0.0001" placeholder={text.cashAmountPlaceholder}
            value={cashForm.amount} onChange={(e) => setCashForm((prev) => ({ ...prev, amount: e.target.value }))} required />
          <input className={PORTFOLIO_INPUT_CLASS} placeholder={formatUiText(text.cashCurrencyPlaceholder, { currency: writableAccountCurrency || text.accountBaseCurrency })} value={cashForm.currency}
            onChange={(e) => setCashForm((prev) => ({ ...prev, currency: e.target.value }))} />
          <div className="flex gap-2">
            <Button type="submit" variant="primary" size="lg" className="flex-1" disabled={!writableAccountId || cashSubmitting} isLoading={cashSubmitting}>{text.submitCash}</Button>
            <Button type="button" variant="outline" size="lg" onClick={onClose}>{text.close}</Button>
          </div>
        </form>
    </>
  );
}

export type PortfolioCorporateFormProps = {
  text: PortfolioText;
  writeBlocked: boolean;
  corpForm: CorporateFormState;
  setCorpForm: React.Dispatch<React.SetStateAction<CorporateFormState>>;
  corporateSubmitting: boolean;
  writableAccountId?: number;
  handleCorporateSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
};

export function PortfolioCorporateForm({ text, writeBlocked, corpForm, setCorpForm, corporateSubmitting, writableAccountId, handleCorporateSubmit, onClose }: PortfolioCorporateFormProps) {
  return (
    <>
        {writeBlocked ? <p className="mb-3 text-xs text-secondary-text">{text.writeBlockedInline}</p> : null}
        <form className="space-y-2" onSubmit={handleCorporateSubmit}>
          <input className={PORTFOLIO_INPUT_CLASS} placeholder={text.corporateSymbolPlaceholder} value={corpForm.symbol}
            onChange={(e) => setCorpForm((prev) => ({ ...prev, symbol: e.target.value }))} required />
          <div className="grid grid-cols-2 gap-2">
            <DatePicker value={corpForm.effectiveDate} onChange={(v) => setCorpForm((prev) => ({ ...prev, effectiveDate: v }))} />
            <Select
              ariaLabel={text.corporateTypeAria}
              value={corpForm.actionType}
              onChange={(v) => setCorpForm((prev) => ({ ...prev, actionType: v as PortfolioCorporateActionType }))}
              options={[
                { value: 'cash_dividend', label: text.eventCashDividend },
                { value: 'split_adjustment', label: text.eventSplitAdjustment },
              ]}
            />
          </div>
          {corpForm.actionType === 'cash_dividend' ? (
            <input className={PORTFOLIO_INPUT_CLASS} type="number" min="0" step="0.000001" placeholder={text.corporateDividendPlaceholder}
              value={corpForm.cashDividendPerShare}
              onChange={(e) => setCorpForm((prev) => ({ ...prev, cashDividendPerShare: e.target.value, splitRatio: '' }))} required />
          ) : (
            <input className={PORTFOLIO_INPUT_CLASS} type="number" min="0" step="0.000001" placeholder={text.corporateSplitPlaceholder}
              value={corpForm.splitRatio}
              onChange={(e) => setCorpForm((prev) => ({ ...prev, splitRatio: e.target.value, cashDividendPerShare: '' }))} required />
          )}
          <div className="flex gap-2">
            <Button type="submit" variant="primary" size="lg" className="flex-1" disabled={!writableAccountId || corporateSubmitting} isLoading={corporateSubmitting}>{text.submitCorporate}</Button>
            <Button type="button" variant="outline" size="lg" onClick={onClose}>{text.close}</Button>
          </div>
        </form>
    </>
  );
}

export type PortfolioCsvImportFormProps = {
  text: PortfolioText;
  brokerLoadWarning: string | null;
  writeBlocked: boolean;
  brokers: PortfolioImportBrokerItem[];
  selectedBroker: string;
  setSelectedBroker: (value: string) => void;
  csvFile: File | null;
  setCsvFile: (file: File | null) => void;
  csvDryRun: boolean;
  setCsvDryRun: (value: boolean) => void;
  csvParsing: boolean;
  csvCommitting: boolean;
  csvParseResult: PortfolioImportParseResponse | null;
  csvCommitResult: PortfolioImportCommitResponse | null;
  writableAccountId?: number;
  handleParseCsv: () => Promise<void>;
  handleCommitCsv: () => Promise<void>;
};

export function PortfolioCsvImportForm({ text, brokerLoadWarning, writeBlocked, brokers, selectedBroker, setSelectedBroker, csvFile, setCsvFile, csvDryRun, setCsvDryRun, csvParsing, csvCommitting, csvParseResult, csvCommitResult, writableAccountId, handleParseCsv, handleCommitCsv }: PortfolioCsvImportFormProps) {
  return (
    <>
        <div className="space-y-2">
          {brokerLoadWarning ? (
            <InlineAlert
              variant="warning"
              className="rounded-lg px-2 py-1 text-xs shadow-none"
              message={brokerLoadWarning}
            />
          ) : null}
          {writeBlocked ? <p className="text-xs text-secondary-text">{text.writeBlockedImport}</p> : null}
          <div className="grid grid-cols-2 gap-2">
            <Select
              ariaLabel={text.csvBrokerAria}
              value={selectedBroker}
              onChange={(v) => setSelectedBroker(v)}
              options={brokers.length > 0
                ? brokers.map((item) => ({ value: item.broker, label: formatBrokerLabel(item.broker, item.displayName) }))
                : [{ value: 'huatai', label: formatUiText(text.brokerOptionLabel, { id: 'huatai', name: text.brokerHuatai }) }]}
            />
            <label className={PORTFOLIO_FILE_PICKER_CLASS}>
              {text.csvChooseFile}
              <input type="file" accept=".csv" className="hidden"
                onChange={(e) => setCsvFile(e.target.files && e.target.files[0] ? e.target.files[0] : null)} />
            </label>
          </div>
          <div className="flex items-center gap-2 text-xs text-secondary-text">
            <input id="csv-dry-run" type="checkbox" checked={csvDryRun} onChange={(e) => setCsvDryRun(e.target.checked)} />
            <label htmlFor="csv-dry-run">{text.csvDryRunLabel}</label>
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="secondary" size="lg" className="flex-1" disabled={!csvFile || csvParsing} onClick={() => void handleParseCsv()}>
              {csvParsing ? text.csvParsing : text.csvParseFile}
            </Button>
            <Button type="button" variant="secondary" size="lg" className="flex-1"
              disabled={!csvFile || !writableAccountId || csvCommitting} onClick={() => void handleCommitCsv()}>
              {csvCommitting ? text.saving : text.csvSubmitImport}
            </Button>
          </div>
          {csvParseResult ? (
            <InlineAlert
              variant={getCsvParseVariant(csvParseResult)}
              title={text.csvParseResultTitle}
              message={formatUiText(text.csvParseResultMessage, { records: csvParseResult.recordCount, skipped: csvParseResult.skippedCount, errors: csvParseResult.errorCount })}
              className="rounded-lg px-3 py-2 text-xs shadow-none"
            />
          ) : null}
          {csvCommitResult ? (
            <InlineAlert
              variant={getCsvCommitVariant(csvCommitResult, csvDryRun)}
              title={csvDryRun ? text.csvDryRunResultTitle : text.csvCommitResultTitle}
              message={formatUiText(text.csvCommitResultMessage, { mode: csvDryRun ? text.csvModeDryRun : text.csvModeCommit, inserted: csvCommitResult.insertedCount, duplicate: csvCommitResult.duplicateCount, failed: csvCommitResult.failedCount })}
              className="rounded-lg px-3 py-2 text-xs shadow-none"
            />
          ) : null}
        </div>
    </>
  );
}
