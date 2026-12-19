/** Paper-trading number formatting shared by the ledger rows and the detail dialog. */

/** 带正负号的金额；空值显示 `-`，0 不显示 `+`。 */
export function signedNumber(value: number | null | undefined): string {
  if (value == null) return '-';
  return `${value > 0 ? '+' : ''}${value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
}

/** 带正负号的百分比；空值显示 `-`。 */
export function signedPct(value: number | null | undefined, digits = 2): string {
  if (value == null) return '-';
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)}%`;
}
