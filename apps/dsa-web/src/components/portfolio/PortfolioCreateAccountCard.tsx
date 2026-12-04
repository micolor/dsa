import type React from 'react';
import { Button, InlineAlert, Select } from '../common';
import { DashboardPanelHeader } from '../dashboard';
import type { PortfolioText } from '../../locales/featureText';


const PORTFOLIO_INPUT_CLASS =
  'input-surface input-focus-glow h-11 w-full rounded-xl border bg-transparent px-4 text-sm transition-[border-color,background-color,box-shadow] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60';

export type AccountFormState = {
  name: string;
  broker: string;
  baseCurrency: string;
  market: 'cn' | 'hk' | 'us' | 'jp' | 'kr' | 'tw';
};

export type PortfolioCreateAccountCardProps = {
  text: PortfolioText;
  hasAccounts: boolean;
  open: boolean;
  error: string | null;
  success: string | null;
  form: AccountFormState;
  setForm: React.Dispatch<React.SetStateAction<AccountFormState>>;
  creating: boolean;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  onToggle: () => void;
  onClearMessages: () => void;
};

export function PortfolioCreateAccountCard({ text, hasAccounts, open, error, success, form, setForm, creating, onSubmit, onToggle, onClearMessages }: PortfolioCreateAccountCardProps) {
  if (!open && hasAccounts) {
    return null;
  }

  return (
        <div className="glass-card !border-transparent p-4 md:p-5">
          <DashboardPanelHeader
            className="mb-1"
            title={text.createAccountTitle}
            titleClassName="text-base font-semibold"
            actions={hasAccounts ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => {
                onToggle();
                onClearMessages();
              }}>
                {text.collapseCreate}
              </Button>
            ) : (
              <span className="text-xs text-secondary-text">{text.createAccountHint}</span>
            )}
          />
          {error ? (
            <InlineAlert
              variant="danger"
              className="mt-2 rounded-lg px-2 py-1 text-xs shadow-none"
              title={text.createAccountFailedTitle}
              message={error}
            />
          ) : null}
          {success ? (
            <InlineAlert
              variant="success"
              className="mt-2 rounded-lg px-2 py-1 text-xs shadow-none"
              title={text.createAccountSuccessTitle}
              message={success}
            />
          ) : null}
          <form className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-2" onSubmit={onSubmit}>
            <input
              className={`${PORTFOLIO_INPUT_CLASS} md:col-span-2`}
              placeholder={text.accountNamePlaceholder}
              value={form.name}
              onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
            />
            <input
              className={PORTFOLIO_INPUT_CLASS}
              placeholder={text.brokerPlaceholder}
              value={form.broker}
              onChange={(e) => setForm((prev) => ({ ...prev, broker: e.target.value }))}
            />
            <input
              className={PORTFOLIO_INPUT_CLASS}
              placeholder={text.baseCurrencyPlaceholder}
              value={form.baseCurrency}
              onChange={(e) => setForm((prev) => ({ ...prev, baseCurrency: e.target.value.toUpperCase() }))}
            />
            <Select
              ariaLabel={text.marketAria}
              value={form.market}
              onChange={(v) => setForm((prev) => ({ ...prev, market: v as AccountFormState['market'] }))}
              options={[
                { value: 'cn', label: text.marketCn },
                { value: 'hk', label: text.marketHk },
                { value: 'us', label: text.marketUs },
                { value: 'jp', label: text.marketJp },
                { value: 'kr', label: text.marketKr },
                { value: 'tw', label: text.marketTw },
              ]}
            />
            <Button type="submit" variant="primary" size="lg" disabled={creating}>
              {creating ? text.creatingAccount : text.createAccount}
            </Button>
          </form>
        </div>
  );
}
