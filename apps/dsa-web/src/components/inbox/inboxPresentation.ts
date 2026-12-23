import type { InboxType } from '../../api/inbox';
import type { UiTextKey, UiTextParams } from '../../i18n/uiText';

/** 消息列表/筛选的固定顺序：先看风险与机会，再看周期复盘。 */
export const INBOX_TYPE_ORDER: InboxType[] = [
  'event',
  'monitor',
  'opportunity',
  'scheduled',
  'weekly',
  'daily_brief',
];

export const INBOX_TYPE_LABEL_KEYS: Record<InboxType, UiTextKey> = {
  daily_brief: 'inbox.filter.dailyBrief',
  event: 'inbox.filter.event',
  weekly: 'inbox.filter.weekly',
  opportunity: 'inbox.filter.opportunity',
  scheduled: 'inbox.filter.scheduled',
  monitor: 'inbox.filter.monitor',
};

export const INBOX_TYPE_TONE: Record<InboxType, string> = {
  event: 'border-warning/30 bg-warning/10 text-warning',
  opportunity: 'border-success/25 bg-success/10 text-success',
  scheduled: 'border-primary/25 bg-primary/10 text-primary',
  monitor: 'border-danger/25 bg-danger/10 text-danger',
  weekly: 'border-cyan/25 bg-cyan/10 text-cyan',
  daily_brief: 'border-border/60 bg-elevated/60 text-secondary-text',
};

export const INBOX_TYPE_ACCENT: Record<InboxType, string> = {
  event: 'text-warning',
  opportunity: 'text-success',
  scheduled: 'text-primary',
  monitor: 'text-danger',
  weekly: 'text-cyan',
  daily_brief: 'text-secondary-text',
};

type Translate = (key: UiTextKey, params?: UiTextParams) => string;

export function inboxTypeLabel(type: InboxType, fallback: string, t: Translate): string {
  const key = INBOX_TYPE_LABEL_KEYS[type];
  return key ? t(key) : fallback;
}

export function formatInboxTime(
  value: string | null,
  language: 'zh' | 'en',
  options: { withYear?: boolean } = {},
): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'zh-CN', {
    ...(options.withYear ? { year: 'numeric' as const } : {}),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}
