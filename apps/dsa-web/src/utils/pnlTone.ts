/**
 * 涨跌配色：全站统一按 A 股习惯「红涨绿跌」。
 *
 * 此前两个页面各写一套：持仓页正数用 `text-danger`、模拟盘页正数用 `text-success`，
 * 同一个账户的浮盈在两页显示成相反颜色。抽到这里，任何一处要改口径只改这一个文件。
 *
 * 注：`MARKET_REVIEW_COLOR_SCHEME`（green_up / red_up）目前只作用于大盘报告的后端
 * 渲染，前端还没有读取该配置的链路；真正接线时把这里改成读取配置即可，调用方不用动。
 */

/** 涨跌/盈亏数值对应的文字颜色 class；0 与空值返回空串，由调用方决定中性色。 */
export function pnlToneClass(value: number | null | undefined): string {
  if (value == null || value === 0) return '';
  return value > 0 ? 'text-danger' : 'text-success';
}
