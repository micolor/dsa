import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, memo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Activity,
  ArrowRight,
  ArrowUp,
  Bell,
  Brain,
  CalendarClock,
  Check,
  ChevronDown,
  Globe2,
  Copy,
  Download,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Search,
  ThumbsDown,
  ThumbsUp,
  TrendingUp,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { cn } from '../utils/cn';
import apiClient from '../api';
import { agentApi, isAbortError } from '../api/agent';
import type { AgentFeedbackReasonCode, AgentMessageFeedback } from '../api/agent';
import AgentMemoryDialog from '../components/agent/AgentMemoryDialog';
import type { AgentMessageEvidence } from '../utils/agentInsights';
import { systemConfigApi } from '../api/systemConfig';
import { Badge, Button, ConfirmDialog, Dialog, EmptyState, InlineAlert, ListItemRow, ScrollArea, Tooltip, useToastSync } from '../components/common';
import { createParsedApiError, getParsedApiError } from '../api/error';
import { applyActionProposal, getConfigUpdatePreview } from '../utils/actionProposal';
import type { ActionProposal } from '../types/actionProposal';
import type { ActionExecuted, ActionTask } from '../types/agentAction';
import type { AgentStatusResponse, ChatSessionItem, ResearchProgressEvent, ResearchResponse, SkillInfo } from '../api/agent';
import { DashboardStateBlock } from '../components/dashboard';
import {
  useAgentChatStore,
  type Message,
  type ProgressStep,
} from '../stores/agentChatStore';
import { downloadSession, formatSessionAsMarkdown } from '../utils/chatExport';
import type { ChatFollowUpContext } from '../utils/chatFollowUp';
import {
  buildFollowUpPrompt,
  parseFollowUpRecordId,
  resolveChatFollowUpContext,
  sanitizeFollowUpStockCode,
  sanitizeFollowUpStockName,
} from '../utils/chatFollowUp';
import { isNearBottom } from '../utils/chatScroll';
import { useEscTopLayer } from '../hooks/useEscTopLayer';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { getReportText } from '../utils/reportLanguage';
import { extractStockCodesFromMessage } from '../utils/chatStockCode';
import { findMatchingStockCode, includesStockCode, normalizeStockCode } from '../utils/stockCode';
import { useStockIndex } from '../hooks/useStockIndex';
import type { StockIndexItem } from '../types/stockIndex';
import { useUiLanguage } from '../contexts/UiLanguageContext';
import type { UiTextKey } from '../i18n/uiText';
import { formatUiText } from '../i18n/uiText';

// Quick question examples shown on empty state
type ActiveStockContext = Pick<ChatFollowUpContext, 'stock_code' | 'stock_name'>;

type PendingChatImage = {
  dataUrl: string;
  base64: string;
  mime: string;
};

// 流式回复期间用户输入的下一轮消息。整轮结束后按快照恢复发送，
// 避免排队消息被中途变化的输入框、技能选择或会话切换污染。
type QueuedChatMessage = {
  id: number;
  message: string;
  skillIds: string[] | null;
  stockContextOverride?: ActiveStockContext;
  image: PendingChatImage | null;
  sessionId: string;
};

type ActionProposalStatus = 'pending' | 'applying' | 'applied' | 'error' | 'cancelled';

// 这两个常量是后端契约的副本，必须同步改：
//   CHAT_IMAGE_MAX_BYTES ← api/v1/endpoints/agent.py 的 CHAT_IMAGE_MAX_BYTES
//   CHAT_IMAGE_MIME      ← src/services/image_stock_extractor.py 的 ALLOWED_MIME
// （agent.py 从那里 import 它，所以 MIME 的真身在服务层。）
// tests/chat_image_contract.test.ts 会直接读这两个 Python 源文件比对，漂移会让前端测试变红。
const CHAT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const CHAT_IMAGE_MIME = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

// 已发送图片查看器的缩放档位；放大用 CSS zoom（真正的布局缩放），所以放大后
// 外层容器能滚起来，滚动就等于平移，不需要额外的拖拽实现。
const IMAGE_VIEWER_ZOOM_MIN = 0.5;
const IMAGE_VIEWER_ZOOM_MAX = 4;
const IMAGE_VIEWER_ZOOM_STEP = 0.25;
const IMAGE_VIEWER_BUTTON_CLASS =
  'inline-flex h-9 items-center justify-center rounded-xl border border-border/70 bg-card/80 px-3 text-xs font-medium text-secondary-text transition-colors hover:bg-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40';

type QuickQuestionGroupId = 'trend' | 'range' | 'crossMarket' | 'site';

type QuickQuestion = {
  label: string;
  labelKey?: UiTextKey;
  skill?: string;
  group: QuickQuestionGroupId;
  stockContext?: ActiveStockContext;
};

const QUICK_QUESTIONS: QuickQuestion[] = [
  { label: '用缠论分析茅台', skill: 'chan_theory', group: 'trend', stockContext: { stock_code: '600519', stock_name: '贵州茅台' } },
  { label: '波浪理论看宁德时代', skill: 'wave_theory', group: 'trend', stockContext: { stock_code: '300750', stock_name: '宁德时代' } },
  { label: '分析比亚迪趋势', skill: 'bull_trend', group: 'trend', stockContext: { stock_code: '002594', stock_name: '比亚迪' } },
  { label: '用箱体震荡分析 A 股中芯国际 688981', skill: 'box_oscillation', group: 'range', stockContext: { stock_code: '688981', stock_name: '中芯国际' } },
  { label: '分析腾讯 hk00700', skill: 'bull_trend', group: 'crossMarket', stockContext: { stock_code: 'HK00700', stock_name: '腾讯控股' } },
  { label: '用情绪周期分析东方财富', skill: 'emotion_cycle', group: 'range', stockContext: { stock_code: '300059', stock_name: '东方财富' } },
  { label: '我的持仓情况怎么样？', labelKey: 'chat.quickSitePortfolio', group: 'site' },
  { label: '现在自选里有哪些股票？', labelKey: 'chat.quickSiteWatchlist', group: 'site' },
  { label: '今天大盘怎么样？', labelKey: 'chat.quickSiteMarket', group: 'site' },
  { label: '最近有哪些资讯？', labelKey: 'chat.quickSiteNews', group: 'site' },
];

// 空态推荐按能力分组：参考千问把「能做什么」直接写进推荐区，而不是一排无标签 chips。
const QUICK_QUESTION_GROUPS: Array<{
  id: QuickQuestionGroupId;
  labelKey: UiTextKey;
  icon: typeof TrendingUp;
}> = [
  { id: 'trend', labelKey: 'chat.quickGroupTrend', icon: TrendingUp },
  { id: 'range', labelKey: 'chat.quickGroupRange', icon: Activity },
  { id: 'crossMarket', labelKey: 'chat.quickGroupCrossMarket', icon: Globe2 },
  { id: 'site', labelKey: 'chat.quickGroupSite', icon: Sparkles },
];

const SESSION_SEARCH_DEBOUNCE_MS = 250;

// 后端随 store/API 契约扩展的运行态字段；用结构类型读取，旧 mock / 旧消息缺少时按 undefined 处理。
type RuntimeMessageFields = {
  restored?: boolean;
  model?: string | null;
  provider?: string | null;
  totalSteps?: number | null;
  totalTokens?: number | null;
};

type StoredStockContextMap = Record<string, { stock_code: string; stock_name?: string | null }>;

const asRuntimeMessage = (msg: Message): Message & RuntimeMessageFields =>
  msg as Message & RuntimeMessageFields;

const FAILED_REPLY_PREFIXES = ['[分析失败]', '[已停止]', '[已超时]'];

const isFailedAssistantReply = (msg: Message): boolean =>
  msg.role === 'assistant' && FAILED_REPLY_PREFIXES.some((prefix) => msg.content.startsWith(prefix));

const findPreviousUserMessage = (messages: Message[], index: number): Message | null => {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') return messages[i];
  }
  return null;
};

const getMessageReplayImage = (msg: Message | null): PendingChatImage | null => {
  if (!msg?.imageBase64 || !msg.imageMime) return null;
  return {
    dataUrl: msg.imageDataUrl ?? `data:${msg.imageMime};base64,${msg.imageBase64}`,
    base64: msg.imageBase64,
    mime: msg.imageMime,
  };
};

const getMessageReplaySkillIds = (msg: Message): string[] | undefined => {
  if (Array.isArray(msg.skills)) return msg.skills;
  return undefined;
};

const toPersistedMessageId = (messageId: string | null | undefined): number | undefined => {
  const normalized = (messageId ?? '').trim();
  if (!/^[1-9]\d*$/.test(normalized)) return undefined;
  const numeric = Number(normalized);
  return Number.isSafeInteger(numeric) ? numeric : undefined;
};

const renderSessionMatchSnippet = (snippet: string, query: string): React.ReactNode => {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return snippet;
  const lowerSnippet = snippet.toLowerCase();
  const lowerQuery = normalizedQuery.toLowerCase();
  const hitIndex = lowerSnippet.indexOf(lowerQuery);
  if (hitIndex < 0) return snippet;
  return (
    <>
      {snippet.slice(0, hitIndex)}
      <mark className="rounded bg-primary/15 px-0.5 text-foreground">
        {snippet.slice(hitIndex, hitIndex + normalizedQuery.length)}
      </mark>
      {snippet.slice(hitIndex + normalizedQuery.length)}
    </>
  );
};

const formatTokenCount = (tokens: number): string => {
  if (!Number.isFinite(tokens) || tokens < 0) return '';
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(tokens));
};

const buildRuntimeMetaParts = (
  msg: Message,
  t: (key: UiTextKey, params?: Record<string, string | number>) => string,
): string[] => {
  const runtime = asRuntimeMessage(msg);
  const parts: string[] = [];
  const model = typeof runtime.model === 'string' ? runtime.model.trim() : '';
  if (model) parts.push(t('chat.runtimeModel', { model }));
  const provider = typeof runtime.provider === 'string' ? runtime.provider.trim() : '';
  if (provider) parts.push(provider);
  if (typeof runtime.totalSteps === 'number' && Number.isFinite(runtime.totalSteps) && runtime.totalSteps > 0) {
    parts.push(t('chat.runtimeSteps', { count: Math.round(runtime.totalSteps) }));
  }
  if (typeof runtime.totalTokens === 'number' && Number.isFinite(runtime.totalTokens) && runtime.totalTokens > 0) {
    parts.push(t('chat.runtimeTokens', { tokens: formatTokenCount(runtime.totalTokens) }));
  }
  return parts;
};

// 悬浮形态的推荐问法偏向「站内操作」而不是整页的策略分析：面板窄、可选的策略入口
// 已经收起，用户点一下就应该得到基于当前数据的回答或一张可确认的操作卡片。
const DOCK_QUICK_QUESTIONS = [
  '我的持仓情况怎么样？',
  '现在自选里有哪些股票？',
  '把 600519 加入自选',
  '今天有哪些值得关注的资讯？',
];

// 单条 AI 消息的 Markdown 正文。包一层 memo：运行中的 SSE progress 事件不会改变
// 已完成消息的 content（store 里 messages 引用不变），因此这些昂贵的 Markdown
// 子树在进度事件期间跳过重建，避免整个对话区每次进度更新都重新解析渲染。
const MarkdownBody: React.FC<{ content: string }> = memo(({ content }) => (
  <Markdown remarkPlugins={[remarkGfm]}>{content}</Markdown>
));
MarkdownBody.displayName = 'MarkdownBody';

const CHAT_MESSAGE_COLUMN_CLASS = 'mx-auto w-full max-w-[52rem] xl:max-w-[64rem] 2xl:max-w-[72rem]';
const MAX_SELECTED_SKILLS = 3;
const CONTEXT_COMPRESSION_CONFIG_KEY = 'AGENT_CONTEXT_COMPRESSION_ENABLED';
const STRONG_COMPARE_STOCK_MESSAGE_RE = /比较|对比|\bvs\b|和[^，。,.!?！？]{0,40}比/i;
const WEAK_COMPARE_STOCK_MESSAGE_RE = /差异(?!化)|区别|不同|相比|对照|比一比/;
const CHOICE_COMPARE_STOCK_MESSAGE_RE = /哪个|哪只|哪一个|谁更|更值得|更适合|怎么选|选哪|二选一/;
const LINKED_COMPARE_STOCK_MESSAGE_RE = /(?:和|与|跟|同)[^，。,.!?！？]{0,40}(?:差异(?!化)|区别|不同|相比|对照|比一比)/;
const SWITCH_STOCK_MESSAGE_RE = /换成|改看|分析|看看|研究|诊断/;

type ActiveStockResolution = {
  context: ActiveStockContext;
  useForCurrentSend: boolean;
};

const getMessageSkillNames = (msg: Message): string[] => {
  if (msg.skillNames?.length) return msg.skillNames;
  if (msg.skillName) return [msg.skillName];
  if (msg.skills?.length) return msg.skills;
  if (msg.skill) return [msg.skill];
  return [];
};

const getMessageSkillLabel = (msg: Message): string => getMessageSkillNames(msg).join('、');

const isStageDoneSuccessful = (status?: string): boolean => {
  if (!status) return true;
  const normalized = status.trim().toLowerCase();
  return ['completed', 'success', 'succeeded', 'done'].includes(normalized);
};

// 兜底阶段名：后端每个阶段事件都会带用户可见的 message，这里只在事件缺字段时
// 使用。不能回显 step.stage —— 那是 technical / skill_xxx 之类的内部英文 id。
const STAGE_FALLBACK_LABEL = '阶段';
// 引导提示的自动消失时长，与其它页面的 toast 保持同一量级。
const INTRO_TOAST_DURATION_MS = 4500;

const getStageDoneLabel = (step: ProgressStep): string => {
  if (step.message) return step.message;
  if (isStageDoneSuccessful(step.status)) return `${STAGE_FALLBACK_LABEL}完成`;
  return `${STAGE_FALLBACK_LABEL}未完成`;
};

const getPipelineBudgetSkippedLabel = (step: ProgressStep): string => {
  if (step.message) return step.message;
  return `${STAGE_FALLBACK_LABEL}因剩余预算不足被跳过`;
};

// 实时进度面板按阶段归组后的一行数据。stage 用内部 id 作为稳定 key，
// label 则是后端已经本地化好的用户可见文案。
type LiveStageGroup = {
  stage: string;
  label: string;
  status: 'running' | 'done' | 'failed';
  duration?: number;
  signal?: string;
  confidence?: number;
  summary?: string;
};

// 后端阶段文案带「进行中...」「完成」「未完成」「超时」后缀；归组展示时
// 这些状态由 status 单独表达，标题只留阶段名。
const stripStageStatusSuffix = (message?: string): string => (
  (message || '')
    .replace(/未完成\s*$/, '')
    .replace(/进行中[.…]*\s*$/, '')
    .replace(/完成\s*$/, '')
    .replace(/超时\s*$/, '')
    .trim()
);

const buildLiveStageGroups = (steps: ProgressStep[]): LiveStageGroup[] => {
  const groups = new Map<string, LiveStageGroup>();

  for (const step of steps) {
    const stage = step.stage?.trim();
    if (!stage) continue;

    if (step.type === 'stage_start') {
      groups.set(stage, {
        stage,
        label: stripStageStatusSuffix(step.message) || STAGE_FALLBACK_LABEL,
        status: 'running',
      });
    } else if (step.type === 'stage_done') {
      const previous = groups.get(stage);
      groups.set(stage, {
        stage,
        label: stripStageStatusSuffix(step.message)
          || previous?.label
          || STAGE_FALLBACK_LABEL,
        status: isStageDoneSuccessful(step.status) ? 'done' : 'failed',
        duration: typeof step.duration === 'number' ? step.duration : previous?.duration,
        signal: step.signal || previous?.signal,
        confidence: typeof step.confidence === 'number' ? step.confidence : previous?.confidence,
        summary: step.summary || previous?.summary,
      });
    }
  }

  return [...groups.values()];
};

const SIGNAL_LABEL_KEYS = {
  strong_buy: 'chat.signal.strong_buy',
  buy: 'chat.signal.buy',
  hold: 'chat.signal.hold',
  sell: 'chat.signal.sell',
  strong_sell: 'chat.signal.strong_sell',
} as const satisfies Record<string, UiTextKey>;

const normalizeSignalKey = (signal?: string): keyof typeof SIGNAL_LABEL_KEYS | null => {
  switch ((signal || '').trim().toLowerCase()) {
    case 'strong_buy':
    case 'strong-buy':
    case 'strongbuy':
      return 'strong_buy';
    case 'buy':
    case 'bullish':
    case 'long':
      return 'buy';
    case 'hold':
    case 'neutral':
      return 'hold';
    case 'sell':
    case 'bearish':
    case 'short':
      return 'sell';
    case 'strong_sell':
    case 'strong-sell':
    case 'strongsell':
      return 'strong_sell';
    default:
      return null;
  }
};

const getSignalLabel = (signal: string | undefined, t: (key: UiTextKey) => string): string => {
  const key = normalizeSignalKey(signal);
  if (key) return t(SIGNAL_LABEL_KEYS[key]);
  return (signal || '').trim();
};

const ONE_LINE_SUMMARY_LIMIT = 80;

// 实时面板只放一句结论；完整推理仍在「思考过程」折叠面板里。
const toOneLineSummary = (text?: string): string => {
  const normalized = (text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const firstSentence = (normalized.match(/^[^。！？!?]+[。！？!?]?/)?.[0] || normalized).trim();
  return firstSentence.length > ONE_LINE_SUMMARY_LIMIT
    ? `${firstSentence.slice(0, ONE_LINE_SUMMARY_LIMIT)}…`
    : firstSentence;
};

const isCompareStockMessage = (
  message: string,
  stockCodes: string[],
  currentStockCode?: string | null,
): boolean => {
  if (STRONG_COMPARE_STOCK_MESSAGE_RE.test(message)) {
    return true;
  }
  const current = currentStockCode ? normalizeStockCode(currentStockCode) : null;
  const newStockCodes = current
    ? stockCodes.filter((code) => code !== current)
    : stockCodes;
  if (newStockCodes.length >= 2) {
    return true;
  }
  if (CHOICE_COMPARE_STOCK_MESSAGE_RE.test(message) && stockCodes.length >= 2) {
    return true;
  }
  if (!WEAK_COMPARE_STOCK_MESSAGE_RE.test(message)) {
    return false;
  }
  if (stockCodes.length >= 2) {
    return true;
  }
  if (!currentStockCode) {
    return false;
  }
  const hasNewStock = stockCodes.some((code) => code !== current);
  return hasNewStock && LINKED_COMPARE_STOCK_MESSAGE_RE.test(message);
};

type StockNameMatch = {
  context: ActiveStockContext;
  market: StockIndexItem['market'];
  matchedTerms: Set<string>;
};

const resolveUniqueStockNameContext = (
  message: string,
  index: StockIndexItem[],
): ActiveStockContext | null => {
  const normalizedMessage = message.trim().toLocaleLowerCase();
  if (!normalizedMessage) return null;

  const stockCodes = extractStockCodesFromMessage(message);
  // 多代码或显式对比交给代码解析处理；名称匹配只负责单一名称的兜底。
  if (stockCodes.length > 1 || isCompareStockMessage(message, stockCodes, undefined)) {
    return null;
  }

  const matches = new Map<string, StockNameMatch>();
  for (const item of index) {
    if (!item.active) continue;
    const terms = [item.nameZh, item.nameEn, ...(item.aliases || [])]
      .map((term) => term?.trim())
      .filter((term): term is string => Boolean(term))
      .filter((term) => /[\u3400-\u9fff]/.test(term) ? term.length >= 2 : term.length >= 3);
    const matchedTerms = terms
      .map((term) => term.toLocaleLowerCase())
      .filter((term) => normalizedMessage.includes(term));
    if (matchedTerms.length === 0) continue;

    const stockCode = normalizeStockCode(item.canonicalCode);
    const existing = matches.get(stockCode);
    if (existing) {
      matchedTerms.forEach((term) => existing.matchedTerms.add(term));
    } else {
      matches.set(stockCode, {
        context: { stock_code: stockCode, stock_name: item.nameZh || null },
        market: item.market,
        matchedTerms: new Set(matchedTerms),
      });
    }
  }

  if (matches.size === 0) return null;
  const entries = [...matches.values()];
  if (entries.length === 1) {
    // 消息里同时点名了代码和另一个名称时，不能猜成其中一只。
    if (stockCodes.length === 1 && stockCodes[0] !== entries[0].context.stock_code) {
      return null;
    }
    return entries[0].context;
  }

  // 同为一只股票的多地上市（如 CN + HK）命中的是同一名称；若消息里是多个不同名称，
  // 说明用户一次提到多只股票，保持原有对比/不猜测行为。
  const sharedTerms = [...entries[0].matchedTerms].filter((term) =>
    entries.every((entry) => entry.matchedTerms.has(term)),
  );
  if (sharedTerms.length === 0) return null;

  if (stockCodes.length === 1) {
    return entries.find((entry) => entry.context.stock_code === stockCodes[0])?.context ?? null;
  }

  const cnMatches = entries.filter((entry) => entry.market === 'CN');
  return cnMatches.length === 1 ? cnMatches[0].context : null;
};

const resolveActiveStockContextFromMessage = (
  message: string,
  currentContext: ActiveStockContext | null,
): ActiveStockResolution | null => {
  const stockCodes = extractStockCodesFromMessage(message);
  const stockCode = stockCodes[0] ?? null;
  if (!stockCode) {
    return null;
  }

  const isCompare = isCompareStockMessage(message, stockCodes, currentContext?.stock_code);
  if (isCompare) {
    return null;
  }
  const isSwitch = SWITCH_STOCK_MESSAGE_RE.test(message);
  const currentStockCode = currentContext?.stock_code
    ? normalizeStockCode(currentContext.stock_code)
    : null;
  const newStockCodes = currentStockCode
    ? stockCodes.filter((code) => code !== currentStockCode)
    : stockCodes;
  // 有活跃标的时，只提到旧代码或无代码的追问都不切换。
  if (currentStockCode && newStockCodes.length === 0) {
    return null;
  }
  // 消息里出现唯一的新代码就切过去（"300750 怎么样" 也明确指向一只新股票）；
  // 同时提到旧代码时仍以这个新代码为目标。
  const targetStockCode = newStockCodes.length === 1
    ? newStockCodes[0]
    : stockCode;
  const isDifferentStock = currentStockCode !== targetStockCode;

  return {
    context: {
      stock_code: targetStockCode,
      stock_name: currentContext && !isDifferentStock
        ? currentContext.stock_name
        : null,
    },
    // 已有活跃标的时，明确出现的新代码会影响当前这轮请求的上下文；
    // 没有活跃标的时保持旧行为，只有显式切换才强制替换已水合上下文。
    useForCurrentSend: isDifferentStock && (Boolean(currentStockCode) || isSwitch),
  };
};

// 带图那一轮持久化的用户消息**就是**注入后的文本（`【图片内容】…【用户问题】…`，哨兵由后端
// chat_image_context._render_block 固定在最前）。刷新/切会话后从库里还原时，不能把整段当成
// 用户自己敲的话，也不能拿块里列的代码去推断活跃标的（设计 §9.1）——哨兵是后端契约的副本。
const IMAGE_BLOCK_SENTINEL = '【图片内容】';
const INJECTED_QUESTION_MARKER = '【用户问题】';

/** 注入块里用户真正打过的那部分：`【用户问题】` 之后（用户没打字时块里没有这一行）。 */
const getUserAuthoredText = (content: string): string => {
  if (!content.startsWith(IMAGE_BLOCK_SENTINEL)) {
    return content;
  }
  const markerIndex = content.indexOf(INJECTED_QUESTION_MARKER);
  return markerIndex === -1 ? '' : content.slice(markerIndex + INJECTED_QUESTION_MARKER.length);
};

const restoreActiveStockContextFromMessages = (messages: Message[]): ActiveStockContext | null => {
  let restoredContext: ActiveStockContext | null = null;
  for (const message of messages) {
    if (message.role !== 'user') {
      continue;
    }
    // 只看用户那部分：块里列出 ≥2 个代码时，整段解析会让会话在刷新后静默切进「对比模式」。
    const resolution = resolveActiveStockContextFromMessage(getUserAuthoredText(message.content), restoredContext);
    if (resolution) {
      restoredContext = resolution.context;
    }
  }
  return restoredContext;
};

// 后台任务轮询到这些状态后不再请求：任务已结束，状态不会再变。
const TERMINAL_ACTION_TASK_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'cancel_requested',
]);

type ChatPageProps = {
  /**
   * `dock` 是右下角悬浮助手的紧凑形态：隐藏页面级工具栏与历史侧栏，
   * 高度由外层容器决定，输入区只保留最必要的控件。两种形态共用同一份
   * 组件与同一个 store，避免出现两套消息渲染。
   */
  variant?: 'page' | 'dock';
};

const ChatPage: React.FC<ChatPageProps> = ({ variant = 'page' }) => {
  const isDock = variant === 'dock';
  const { t, language } = useUiLanguage();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [input, setInput] = useState('');
  const [pendingImage, setPendingImage] = useState<PendingChatImage | null>(null);
  // 正在编辑的历史用户消息 id；发送时用 replace_user_message_id 截断并从该处重发。
  const [editingUserMessageId, setEditingUserMessageId] = useState<string | null>(null);
  const [queuedMessage, setQueuedMessage] = useState<QueuedChatMessage | null>(null);
  const queuedMessageSeqRef = useRef(0);
  const lastAutoSentQueuedIdRef = useRef<number | null>(null);
  const [readingImage, setReadingImage] = useState(false);
  // 被点开查看的已发送图片（dataUrl）；null 表示查看器关着。
  const [viewImage, setViewImage] = useState<string | null>(null);
  // 查看器里的缩放倍率与旋转角（度）。每次打开都从 1 / 0 重新开始。
  const [viewZoom, setViewZoom] = useState(1);
  const [viewRotation, setViewRotation] = useState(0);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [defaultSkillIds, setDefaultSkillIds] = useState<string[]>([]);
  const [showSkillDesc, setShowSkillDesc] = useState<string | null>(null);
  const [mobileSkillPickerOpen, setMobileSkillPickerOpen] = useState(false);
  const [expandedThinking, setExpandedThinking] = useState<Set<string>>(new Set());
  const [expandedEvidence, setExpandedEvidence] = useState<Set<string>>(new Set());
  const [expandedImageBlocks, setExpandedImageBlocks] = useState<Set<string>>(new Set());
  const [memoryDialogOpen, setMemoryDialogOpen] = useState(false);
  const [feedbackDraftMessageId, setFeedbackDraftMessageId] = useState<string | null>(null);
  const [feedbackReason, setFeedbackReason] = useState<AgentFeedbackReasonCode | null>(null);
  const [feedbackComment, setFeedbackComment] = useState('');
  const [feedbackSubmittingId, setFeedbackSubmittingId] = useState<string | null>(null);
  const [feedbackErrors, setFeedbackErrors] = useState<Record<string, string>>({});
  // 待确认删除的历史对话（会话 id + 标题，标题用于确认框里点名）。null 表示确认框关着。
  const [pendingDeleteSession, setPendingDeleteSession] = useState<{ id: string; title: string } | null>(null);
  // 删除失败的具体原因（服务端拒绝、网络错误等）；成功即清空。
  const [deleteSessionError, setDeleteSessionError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [isFollowUpContextLoading, setIsFollowUpContextLoading] = useState(false);
  const [sendToast, setSendToast] = useState<{
    type: 'success' | 'error';
    /* 覆盖默认标题（默认是「发送成功」/「发送失败」）。图片替换之类的提示不是发送结果，
       沿用默认标题会自相矛盾，所以这类提示自带标题。 */
    title?: string;
    message: string;
    durationMs: number;
  } | null>(null);
  const [introToastVisible, setIntroToastVisible] = useState(false);
  const introToastShownRef = useRef(false);
  const [contextCompressionEnabled, setContextCompressionEnabled] = useState(false);
  const [contextCompressionLoaded, setContextCompressionLoaded] = useState(false);
  const [contextCompressionSaving, setContextCompressionSaving] = useState(false);
  const [contextCompressionConfigVersion, setContextCompressionConfigVersion] = useState('');
  const [contextCompressionMaskToken, setContextCompressionMaskToken] = useState('******');
  const [contextCompressionError, setContextCompressionError] = useState<string | null>(null);
  const [copiedMessages, setCopiedMessages] = useState<Set<string>>(new Set());
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [sessionMessagesLoading, setSessionMessagesLoading] = useState(false);
  const [initialSessionLoaded, setInitialSessionLoaded] = useState(false);
  const [pendingSessionId, setPendingSessionId] = useState<string | null>(null);
  // 置顶 / 重命名等会话级操作的错误（通过全局 toast 展示）。
  const [sessionActionError, setSessionActionError] = useState<string | null>(null);
  const [pendingRenameSession, setPendingRenameSession] = useState<{ id: string; title: string } | null>(null);
  const [renameInput, setRenameInput] = useState('');
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  // 深度研究面板：独立于对话流，长任务不占用当前会话。
  const [researchOpen, setResearchOpen] = useState(false);
  const [researchQuestion, setResearchQuestion] = useState('');
  const [researchStockCode, setResearchStockCode] = useState('');
  const [researchLoading, setResearchLoading] = useState(false);
  const [researchCancelling, setResearchCancelling] = useState(false);
  const [researchResult, setResearchResult] = useState<ResearchResponse | null>(null);
  const [researchProgress, setResearchProgress] = useState<ResearchProgressEvent | null>(null);
  const [researchError, setResearchError] = useState<string | null>(null);
  // 从会话正文搜索点击结果后，待滚动定位并高亮的命中消息。
  const [pendingMessageJump, setPendingMessageJump] = useState<{
    sessionId: string;
    messageId: string;
  } | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [watchlistCodes, setWatchlistCodes] = useState<string[]>([]);
  // 自选列表没读到时不能把 codes=[] 当成「不在自选里」这个结论展示给用户。
  const [watchlistLoadFailed, setWatchlistLoadFailed] = useState(false);
  const [isWatchlistActioning, setIsWatchlistActioning] = useState(false);
  const [watchlistMessage, setWatchlistMessage] = useState<string | null>(null);
  const [activeStockCode, setActiveStockCode] = useState<string | null>(null);
  const [activeStockContext, setActiveStockContext] = useState<ActiveStockContext | null>(null);
  const [agentStatus, setAgentStatus] = useState<AgentStatusResponse | null>(null);
  const [agentStatusError, setAgentStatusError] = useState<string | null>(null);
  const [agentStatusChecking, setAgentStatusChecking] = useState(true);
  // 一条助手消息可以带多张卡片，因此状态按卡片键（`${msg.id}#${index}`）记，不能只按 msg.id。
  const [actionProposalStatus, setActionProposalStatus] = useState<Record<string, ActionProposalStatus>>({});
  // 提交失败的具体原因（服务端拒绝的原因、网络错误等），按卡片键记；没有解析结果时用通用文案。
  const [actionProposalError, setActionProposalError] = useState<Record<string, string>>({});
  // 后台任务卡片的最近一次轮询结果，按卡片键记；没有结果时显示「等待中」。
  const [actionTaskStatus, setActionTaskStatus] = useState<Record<string, string>>({});
  // 轮询用一个可自增的 tick 驱动，避免把 actionTaskStatus 放进 effect 依赖导致立即重排。
  const [taskPollTick, setTaskPollTick] = useState(0);
  // 已到终态的任务不再轮询；用 ref 记录，避免触发重新渲染。
  const terminalActionTaskKeysRef = useRef<Set<string>>(new Set());
  // 每个任务最近一次开始轮询的时间，用于按剩余间隔重排 timer；否则短间隔任务会不断重置长间隔任务。
  const actionTaskLastPolledRef = useRef<Record<string, number>>({});
  const { index: stockIndex } = useStockIndex();
  const watchlistMessageTimerRef = useRef<number | null>(null);
  const copyResetTimerRef = useRef<Partial<Record<string, number>>>({});
  const messagesViewportRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputTextareaRef = useRef<HTMLTextAreaElement>(null);
  const dockAutoFocusedRef = useRef(false);
  const skillPickerContainerRef = useRef<HTMLDivElement>(null);
  const { modalRef: skillPickerLayerRef, isCovered: isSkillPickerCovered } = useEscTopLayer();
  const mobileHistoryButtonRef = useRef<HTMLButtonElement>(null);
  const mobileSidebarRef = useRef<HTMLDivElement>(null);
  const { modalRef: sidebarLayerRef, isCovered: isSidebarCovered } = useEscTopLayer();
  const setMobileSidebarRef = useCallback((node: HTMLDivElement | null) => {
    mobileSidebarRef.current = node;
    sidebarLayerRef(node);
  }, [sidebarLayerRef]);
  useFocusTrap(mobileSidebarRef, !isDock && sidebarOpen, {
    restoreFocusRef: mobileHistoryButtonRef,
  });
  const isMountedRef = useRef(true);
  const followUpHydrationTokenRef = useRef(0);
  const followUpContextRef = useRef<ChatFollowUpContext | null>(null);
  const shouldStickToBottomRef = useRef(true);
  const pendingScrollBehaviorRef = useRef<ScrollBehavior>('auto');
  const agentStatusRequestIdRef = useRef(0);
  const researchRequestIdRef = useRef(0);
  const researchActiveRef = useRef<{ requestId: string; controller: AbortController } | null>(null);
  const editDraftBackupRef = useRef<string | null>(null);
  const highlightMessageTimerRef = useRef<number | null>(null);
  // 显式清空 activeStockContext（新建/切换会话）后，跳过同一 sessionId 下的即时回填，
  // 等新会话加载或用户发出下一轮再恢复；真实切换会换成新的 sessionId。
  const skipStockRestoreSessionRef = useRef<string | null>(null);

  // Get localized text (default to Chinese)
  const text = getReportText('zh');

  // Cleanup timers on unmount
  useEffect(() => {
    const timers = copyResetTimerRef.current;
    return () => {
      Object.values(timers).forEach((timerId) => {
        if (timerId !== undefined) {
          window.clearTimeout(timerId);
        }
      });
      if (highlightMessageTimerRef.current !== null) {
        window.clearTimeout(highlightMessageTimerRef.current);
        highlightMessageTimerRef.current = null;
      }
    };
  }, []);

  // Set page title
  // 悬浮助手挂在任意路由上都可能同时存在，改标题会覆盖当前页面的标题。
  useEffect(() => {
    if (isDock) return;
    document.title = t('chat.pageTitle');
  }, [t, isDock]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadWatchlist = useCallback(async () => {
    try {
      const codes = await systemConfigApi.getWatchlist();
      if (isMountedRef.current) {
        setWatchlistCodes(codes);
        setWatchlistLoadFailed(false);
      }
    } catch {
      // 静默失败会让「加入自选 / 从自选删除」变成一个没有依据的断言：codes 还是空数组，
      // 按钮就按「不在自选里」渲染，点击也按这个错误前提去写。这里改成显式失败态。
      if (isMountedRef.current) {
        setWatchlistLoadFailed(true);
      }
    }
  }, []);

  useEffect(() => {
    void loadWatchlist();
  }, [loadWatchlist]);

  const stockInWatchlist = useCallback(
    (stockCode: string) => includesStockCode(watchlistCodes, stockCode),
    [watchlistCodes],
  );

  const handleToggleWatchlist = useCallback(
    async (stockCode: string) => {
      if (!stockCode || isWatchlistActioning) return;
      setIsWatchlistActioning(true);
      setWatchlistMessage(null);
      try {
        const existingStockCode = findMatchingStockCode(watchlistCodes, stockCode);
        if (existingStockCode) {
          const codes = await systemConfigApi.removeFromWatchlist(existingStockCode);
          if (isMountedRef.current) {
            setWatchlistCodes(codes);
            setWatchlistMessage(t('chat.removedFromWatchlist').replace('{code}', stockCode));
          }
        } else {
          const codes = await systemConfigApi.addToWatchlist(stockCode);
          if (isMountedRef.current) {
            setWatchlistCodes(codes);
            setWatchlistMessage(t('chat.addedToWatchlist').replace('{code}', stockCode));
          }
        }
      } catch {
        if (isMountedRef.current) {
          setWatchlistMessage(t('chat.watchlistActionFailed'));
        }
      } finally {
        if (isMountedRef.current) {
          setIsWatchlistActioning(false);
          if (watchlistMessageTimerRef.current !== null) {
            window.clearTimeout(watchlistMessageTimerRef.current);
          }
          watchlistMessageTimerRef.current = window.setTimeout(() => {
            if (isMountedRef.current) {
              setWatchlistMessage(null);
            }
          }, 3000);
        }
      }
    },
    // t 必须进依赖：回调里三处提示文案都走 t()，漏掉它会让切换语言后仍弹上一个语言的提示。
    [isWatchlistActioning, watchlistCodes, t],
  );

  const handleApplyActionProposal = useCallback(
    async (cardKey: string, proposal: ActionProposal) => {
      setActionProposalStatus((s) => ({ ...s, [cardKey]: 'applying' }));
      try {
        await applyActionProposal(proposal);
        if (isMountedRef.current) {
          setActionProposalStatus((s) => ({ ...s, [cardKey]: 'applied' }));
        }
      } catch (err) {
        console.error('[action proposal] apply failed', err);
        if (isMountedRef.current) {
          setActionProposalStatus((s) => ({ ...s, [cardKey]: 'error' }));
          setActionProposalError((s) => ({ ...s, [cardKey]: getParsedApiError(err).message }));
        }
      }
    },
    [],
  );

  const handleCancelActionProposal = useCallback((cardKey: string) => {
    setActionProposalStatus((s) => ({ ...s, [cardKey]: 'cancelled' }));
  }, []);

  const chatStore = useAgentChatStore();
  const {
    messages,
    selectedSkillIds: sessionSelectedSkillIds,
    loading,
    progressSteps,
    sessionId,
    sessions,
    sessionsLoading,
    sessionSeenAt,
    chatError,
    stopping,
    terminalStatus,
    stopError,
    setSelectedSkillIds,
    loadSessions,
    loadInitialSession,
    switchSession,
    stopStream,
    startStream,
    clearCompletionBadge,
  } = chatStore;
  const selectedSkillIds = sessionSelectedSkillIds ?? defaultSkillIds;

  // 并行新增的 store 字段/动作：旧 mock 或未升级 store 时保持 undefined 安全。
  const storeSessionsQueryRaw = (chatStore as unknown as { sessionsQuery?: unknown }).sessionsQuery;
  const storeSessionsQuery = typeof storeSessionsQueryRaw === 'string' ? storeSessionsQueryRaw : '';
  const storeSessionStockContextsRaw = (
    chatStore as unknown as { sessionStockContexts?: unknown }
  ).sessionStockContexts;
  const storeSessionStockContexts = useMemo<StoredStockContextMap>(() => (
    storeSessionStockContextsRaw && typeof storeSessionStockContextsRaw === 'object'
      ? storeSessionStockContextsRaw as StoredStockContextMap
      : {}
  ), [storeSessionStockContextsRaw]);
  const setSessionsQueryAction = (
    chatStore as unknown as { setSessionsQuery?: (query: string) => Promise<void> | void }
  ).setSessionsQuery;
  const setSessionStockContextAction = (
    chatStore as unknown as {
      setSessionStockContext?: (targetSessionId: string, context: ActiveStockContext | null) => void;
    }
  ).setSessionStockContext;
  const refreshSessionDetailAction = (
    chatStore as unknown as {
      refreshSessionDetail?: (targetSessionId: string) => Promise<void>;
    }
  ).refreshSessionDetail;

  const [sessionSearchInput, setSessionSearchInput] = useState(storeSessionsQuery);
  const activeSessionQuery = (storeSessionsQuery || sessionSearchInput).trim();
  const hasSessionQuery = activeSessionQuery.length > 0;

  useEffect(() => {
    if (sessionSearchInput.trim() === storeSessionsQuery) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setSessionsQueryAction?.(sessionSearchInput);
    }, SESSION_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [sessionSearchInput, storeSessionsQuery, setSessionsQueryAction]);

  useEffect(() => {
    if (skipStockRestoreSessionRef.current === sessionId) {
      return;
    }
    const persisted = storeSessionStockContexts[sessionId];
    if (persisted?.stock_code) {
      const persistedName = persisted.stock_name ?? null;
      setActiveStockCode((current) => (current === persisted.stock_code ? current : persisted.stock_code));
      setActiveStockContext((current) => (
        current
        && current.stock_code === persisted.stock_code
        && (current.stock_name ?? null) === persistedName
          ? current
          : { stock_code: persisted.stock_code, stock_name: persistedName }
      ));
      return;
    }
    if (activeStockContext || messages.length === 0) {
      return;
    }
    const restoredContext = restoreActiveStockContextFromMessages(messages);
    if (!restoredContext) {
      return;
    }
    setActiveStockContext(restoredContext);
    setActiveStockCode(restoredContext.stock_code);
  }, [activeStockContext, messages, sessionId, storeSessionStockContexts]);

  // 后台任务卡片轮询：每个任务按自己的间隔请求状态接口，到终态后停止。
  // 临时失败（非 2xx / 网络错误）只跳过本轮，仍会按间隔重新排队，避免卡片永远停在「等待中」。
  useEffect(() => {
    const now = Date.now();
    const pending = messages
      .flatMap((msg) => (msg.actionTasks ?? []).map((task) => ({ key: `${msg.id}#${task.taskId}`, task })))
      .filter(({ key }) => !terminalActionTaskKeysRef.current.has(key));

    if (pending.length === 0) return undefined;

    const timers = pending.map(({ key, task }) => {
      // 首次排队以「现在」为基准并记下来，之后 effect 重跑才能按已过去的时间算剩余间隔；
      // 真正开始请求时会把基准改成请求开始时间。
      const lastPolledAt = actionTaskLastPolledRef.current[key] ?? now;
      actionTaskLastPolledRef.current[key] = lastPolledAt;
      // 只等剩余间隔：其他任务触发 effect 重跑时，不能把长间隔任务的计时整体重置。
      const delay = Math.max(0, task.pollIntervalMs - (now - lastPolledAt));
      return window.setTimeout(async () => {
        actionTaskLastPolledRef.current[key] = Date.now();
        try {
          // 走共享 apiClient：继承 VITE_API_URL、withCredentials 与统一 401 处理。
          const response = await apiClient.get<{ status?: string; message?: string }>(task.statusEndpoint);
          const payload = response.data ?? {};
          const status = payload.status ?? '';
          setActionTaskStatus((current) => ({
            ...current,
            [key]: payload.message ? `${status} · ${payload.message}` : status,
          }));
          if (TERMINAL_ACTION_TASK_STATUSES.has(status)) {
            terminalActionTaskKeysRef.current.add(key);
            return;
          }
        } catch {
          setTaskPollTick((tick) => tick + 1);
          return;
        }
        setTaskPollTick((tick) => tick + 1);
      }, delay);
    });

    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [messages, taskPollTick]);

  const syncScrollState = useCallback(() => {
    const viewport = messagesViewportRef.current;
    if (!viewport) return;
    const nearBottom = isNearBottom({
      scrollTop: viewport.scrollTop,
      clientHeight: viewport.clientHeight,
      scrollHeight: viewport.scrollHeight,
    });
    shouldStickToBottomRef.current = nearBottom;
    setShowJumpToBottom((prev) => (nearBottom ? false : prev));
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    messagesEndRef.current?.scrollIntoView({ behavior });
  }, []);

  const requestScrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    shouldStickToBottomRef.current = true;
    pendingScrollBehaviorRef.current = behavior;
    setShowJumpToBottom(false);
  }, []);

  // 输入框只有 placeholder 时不会触发 onInput，高度会停在 rows={1} 的 44px；
  // 窄屏下 placeholder 折成多行就被裁掉。挂载、输入和窗口尺寸变化时都按内容重算。
  const resizeInputTextarea = useCallback(() => {
    const el = inputTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, []);

  useLayoutEffect(() => {
    resizeInputTextarea();
  }, [input, resizeInputTextarea]);

  useEffect(() => {
    window.addEventListener('resize', resizeInputTextarea);
    return () => window.removeEventListener('resize', resizeInputTextarea);
  }, [resizeInputTextarea]);

  // 策略面板浮在消息区上：点面板和按钮以外的位置、或按 Esc 收起。
  // 上面还压着别的浮层时 Esc 让位，规则见 `useEscTopLayer`。
  useEffect(() => {
    if (!mobileSkillPickerOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!skillPickerContainerRef.current?.contains(event.target as Node)) {
        setMobileSkillPickerOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isSkillPickerCovered()) {
        setMobileSkillPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [mobileSkillPickerOpen, isSkillPickerCovered]);

  // 移动端历史侧栏：模态抽屉语义 + Esc 关闭；上面压着确认框/重命名框时让位给上层。
  useEffect(() => {
    if (isDock || !sidebarOpen) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isSidebarCovered()) {
        event.preventDefault();
        setSidebarOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isDock, isSidebarCovered, sidebarOpen]);

  // 面板向上浮在按钮上方：矮屏或输入框撑高后，按钮到视口顶部的距离可能小于面板内容高度
  // （375px 高的横屏只有约 175px），按实际可用空间收紧 max-height，避免面板顶部被裁掉。
  useLayoutEffect(() => {
    const container = skillPickerContainerRef.current;
    if (!container || !mobileSkillPickerOpen) return;
    const updateMaxHeight = () => {
      container.style.setProperty(
        '--skill-picker-max-h',
        `${Math.max(96, container.getBoundingClientRect().top - 16)}px`,
      );
    };
    updateMaxHeight();
    window.addEventListener('resize', updateMaxHeight);
    return () => window.removeEventListener('resize', updateMaxHeight);
  }, [mobileSkillPickerOpen, input]);

  const handleMessagesScroll = useCallback(() => {
    syncScrollState();
  }, [syncScrollState]);

  useEffect(() => {
    syncScrollState();
  }, [syncScrollState, sessionId]);

  // 打开页面/切换会话时瞬时定位到最新消息，避免从历史顶部平滑滚下去。
  // 放在自动滚动 effect 之前，把 behavior 覆盖为 auto，覆盖挂载/清空渲染时被置为 smooth 的值。
  const lastJumpedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastJumpedSessionRef.current === sessionId) {
      return;
    }
    if (messages.length === 0) {
      return;
    }
    lastJumpedSessionRef.current = sessionId;
    if (pendingMessageJump?.sessionId === sessionId) {
      return;
    }
    requestScrollToBottom('auto');
    scrollToBottom('auto');
  }, [sessionId, messages.length, pendingMessageJump, requestScrollToBottom, scrollToBottom]);

  useEffect(() => {
    if (pendingMessageJump && pendingMessageJump.sessionId === sessionId) {
      const targetExists = messages.some(
        (message) => message.id === pendingMessageJump.messageId,
      );
      if (targetExists) {
        const frame = window.requestAnimationFrame(() => {
          const viewport = messagesViewportRef.current;
          const target = viewport
            ? Array.from(viewport.querySelectorAll<HTMLElement>('[data-message-id]'))
              .find((element) => element.dataset.messageId === pendingMessageJump.messageId)
            : null;
          if (target) {
            shouldStickToBottomRef.current = false;
            target.scrollIntoView({ block: 'center', behavior: 'smooth' });
            setHighlightedMessageId(pendingMessageJump.messageId);
            if (highlightMessageTimerRef.current !== null) {
              window.clearTimeout(highlightMessageTimerRef.current);
            }
            highlightMessageTimerRef.current = window.setTimeout(() => {
              setHighlightedMessageId((current) => (
                current === pendingMessageJump.messageId ? null : current
              ));
              highlightMessageTimerRef.current = null;
            }, 2400);
            setShowJumpToBottom(true);
          }
          setPendingMessageJump(null);
        });
        return () => window.cancelAnimationFrame(frame);
      }
      if (messages.length === 0 || sessionMessagesLoading) {
        return;
      }
      setPendingMessageJump(null);
      return;
    }
    // 空态没有「最新消息」可看：首次挂载时滚到底会把欢迎卡片的上半截推出视口，
    // 窄屏上标题和输入示例都看不到。切到空会话时容器还沿用上一段对话的 scrollTop
    // （浏览器只会把它夹到新的最大滚动值），显式回到顶部。
    if (messages.length === 0 && progressSteps.length === 0 && !loading) {
      const viewport = messagesViewportRef.current;
      if (viewport && viewport.scrollTop > 0) {
        viewport.scrollTo({ top: 0 });
      }
      return;
    }
    const behavior = pendingScrollBehaviorRef.current;
    const shouldAutoScroll = shouldStickToBottomRef.current;
    if (!shouldAutoScroll) {
      if (messages.length > 0 || progressSteps.length > 0 || loading) {
        setShowJumpToBottom(true);
      }
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      scrollToBottom(behavior);
      pendingScrollBehaviorRef.current = loading ? 'auto' : 'smooth';
    });

    return () => window.cancelAnimationFrame(frame);
  }, [messages, progressSteps, loading, sessionId, scrollToBottom, pendingMessageJump, sessionMessagesLoading]);

  useEffect(() => {
    if (!loading) {
      pendingScrollBehaviorRef.current = 'smooth';
    }
  }, [loading]);

  useEffect(() => {
    clearCompletionBadge();
  }, [clearCompletionBadge]);

  // 切换 / 新建会话后退出历史消息编辑态，避免替换目标跨会话残留。
  useEffect(() => {
    setEditingUserMessageId(null);
    editDraftBackupRef.current = null;
  }, [sessionId]);

  useEffect(() => {
    setSessionMessagesLoading(true);
    void Promise.resolve(loadInitialSession()).finally(() => {
      setSessionMessagesLoading(false);
      setInitialSessionLoaded(true);
    });
  }, [loadInitialSession]);

  // The proactive brief is written by the backend scheduler, not by this tab.
  // Refresh the session list periodically so its unread dot appears without a reload.
  useEffect(() => {
    if (isDock) return undefined;
    void loadSessions();
    const timer = window.setInterval(() => {
      void loadSessions();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [isDock, loadSessions]);

  useEffect(() => {
    agentApi.getSkills()
      .then((res) => {
        setSkills(res.skills);
        const defaultId =
          res.default_skill_id ||
          res.skills[0]?.id ||
          '';
        setDefaultSkillIds(defaultId ? [defaultId] : []);
      })
      .catch((error) => {
        console.error('Failed to load chat skills:', error);
      });
  }, []);

  const loadAgentStatus = useCallback(async () => {
    const requestId = agentStatusRequestIdRef.current + 1;
    agentStatusRequestIdRef.current = requestId;
    setAgentStatusChecking(true);
    try {
      const status = await agentApi.getStatus();
      if (!isMountedRef.current || agentStatusRequestIdRef.current !== requestId) return;
      setAgentStatus(status);
      setAgentStatusError(null);
    } catch (error: unknown) {
      if (!isMountedRef.current || agentStatusRequestIdRef.current !== requestId) return;
      setAgentStatus(null);
      setAgentStatusError(getParsedApiError(error).message);
    } finally {
      if (isMountedRef.current && agentStatusRequestIdRef.current === requestId) {
        setAgentStatusChecking(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadAgentStatus();
  }, [loadAgentStatus]);

  useEffect(() => {
    let active = true;

    void systemConfigApi.getConfig(false)
      .then((config) => {
        if (!active) {
          return;
        }
        const enabledItem = config.items.find((item) => item.key === CONTEXT_COMPRESSION_CONFIG_KEY);
        setContextCompressionEnabled(String(enabledItem?.value ?? '').trim().toLowerCase() === 'true');
        setContextCompressionConfigVersion(config.configVersion);
        setContextCompressionMaskToken(config.maskToken || '******');
        setContextCompressionLoaded(true);
        setContextCompressionError(null);
      })
      .catch((error) => {
        if (!active) {
          return;
        }
        const parsed = getParsedApiError(error);
        setContextCompressionLoaded(false);
        setContextCompressionError(parsed.message || '无法读取上下文压缩配置');
        console.error('Failed to load context compression setting:', error);
      });

    return () => {
      active = false;
    };
  }, []);

  const updateContextCompressionEnabled = useCallback(
    async (nextEnabled: boolean) => {
      if (!contextCompressionLoaded || contextCompressionSaving) {
        return;
      }

      const previousEnabled = contextCompressionEnabled;
      setContextCompressionEnabled(nextEnabled);
      setContextCompressionSaving(true);
      setContextCompressionError(null);

      try {
        const result = await systemConfigApi.update({
          configVersion: contextCompressionConfigVersion,
          maskToken: contextCompressionMaskToken,
          reloadNow: true,
          items: [
            {
              key: CONTEXT_COMPRESSION_CONFIG_KEY,
              value: nextEnabled ? 'true' : 'false',
            },
          ],
        });
        setContextCompressionConfigVersion(result.configVersion || contextCompressionConfigVersion);
      } catch (error) {
        const parsed = getParsedApiError(error);
        setContextCompressionEnabled(previousEnabled);
        setContextCompressionError(parsed.message || '上下文压缩设置保存失败');
      } finally {
        setContextCompressionSaving(false);
      }
    },
    [
      contextCompressionConfigVersion,
      contextCompressionEnabled,
      contextCompressionLoaded,
      contextCompressionMaskToken,
      contextCompressionSaving,
    ],
  );

  const availableSkillIds = new Set(skills.map((skill) => skill.id));
  const quickQuestions = QUICK_QUESTIONS.filter((question) => (
    !question.skill || availableSkillIds.size === 0 || availableSkillIds.has(question.skill)
  ));
  const quickQuestionGroups = QUICK_QUESTION_GROUPS
    .map((group) => ({
      ...group,
      questions: quickQuestions.filter((question) => question.group === group.id),
    }))
    .filter((group) => group.questions.length > 0);
  // 整页空态把「说明 + 推荐 + 输入框」当成一组居中：桌面端上下都留白，
  // 不让输入框孤零零贴在底部；移动端仍保持消息区可滚动，避免推荐把输入挤出屏幕。
  const isEmptyView = messages.length === 0 && !loading && !sessionMessagesLoading && !isDock;
  const lastMessage = messages[messages.length - 1];
  const showFollowUpSuggestions =
    !loading
    && !sessionMessagesLoading
    && lastMessage?.role === 'assistant';
  const followUpSuggestionKeys: UiTextKey[] = activeStockContext?.stock_code
    ? ['chat.followUpTech', 'chat.followUpRisks', 'chat.followUpLevels']
    : ['chat.followUpPortfolio', 'chat.followUpMarket', 'chat.followUpNews'];
  const selectedSkillIdSet = new Set(selectedSkillIds);
  const skillLimitReached = selectedSkillIds.length >= MAX_SELECTED_SKILLS;
  const agentConfirmedUnavailable = Boolean(agentStatus && !agentStatus.available);
  const agentAvailable = Boolean(agentStatus?.available) && !agentStatusChecking;
  const agentUnavailableMessage = agentStatus?.errorCode === 'agent_mode_disabled'
    ? t('chat.agentModeDisabled')
    : agentStatus?.errorCode === 'platform_unsupported'
      ? t('chat.agentPlatformUnsupported')
      : agentStatus?.backend === 'codex_app_server'
        ? t('chat.codexUnavailableMessage')
        : t('chat.defaultUnavailableMessage');
  const agentUnavailableError = agentConfirmedUnavailable
    ? createParsedApiError({
        title: t('chat.agentBackendUnavailableTitle'),
        message: agentUnavailableMessage,
        rawMessage: `${agentStatus?.errorCode || 'capability_unsupported'}: ${agentStatus?.message || ''}`,
        category: 'upstream_network',
      })
    : null;

  // 悬浮面板从入口展开后直接把光标放进输入框（豆包/Raycast 这类助手浮层的默认行为）。
  // 只在精确指针设备上做：触屏一打开面板就弹软键盘、把可视区顶上去，而用户可能只是
  // 想回看刚才的回复。
  // 依赖 agentAvailable 而不是只依赖 isDock：挂载时状态探测还没回来，输入框还是
  // disabled，focus() 会被静默忽略且不会自动重试。只聚焦一次，避免流式结束把光标
  // 从用户刚切过去的位置抢回来。
  useEffect(() => {
    if (!isDock || dockAutoFocusedRef.current) return;
    if (!agentAvailable) return;
    if (!window.matchMedia?.('(pointer: fine)').matches) return;
    dockAutoFocusedRef.current = true;
    inputTextareaRef.current?.focus({ preventScroll: true });
  }, [isDock, agentAvailable]);

  const getSkillNames = useCallback(
    (skillIds: string[]) => skillIds.map((id) => skills.find((s) => s.id === id)?.name || id),
    [skills],
  );

  const normalizeSelectedSkillIds = useCallback((skillIds: string[]) => {
    const normalized: string[] = [];
    for (const skillId of skillIds) {
      const cleaned = skillId.trim();
      if (cleaned && !normalized.includes(cleaned)) {
        normalized.push(cleaned);
      }
    }
    return normalized.slice(0, MAX_SELECTED_SKILLS);
  }, []);

  const toggleSkillSelection = useCallback((skillId: string) => {
    if (selectedSkillIds.includes(skillId)) {
      setSelectedSkillIds(selectedSkillIds.filter((id) => id !== skillId));
      return;
    }
    if (selectedSkillIds.length < MAX_SELECTED_SKILLS) {
      setSelectedSkillIds([...selectedSkillIds, skillId]);
    }
  }, [selectedSkillIds, setSelectedSkillIds]);

  const clearAllCopyTimers = useCallback(() => {
    Object.values(copyResetTimerRef.current).forEach((timerId) => {
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
    });
    copyResetTimerRef.current = {};
  }, []);

  const handleStartNewChat = useCallback(() => {
    clearAllCopyTimers();
    followUpContextRef.current = null;
    setQueuedMessage(null);
    setEditingUserMessageId(null);
    editDraftBackupRef.current = null;
    setPendingMessageJump(null);
    setHighlightedMessageId(null);
    skipStockRestoreSessionRef.current = sessionId;
    setActiveStockContext(null);
    setActiveStockCode(null);
    requestScrollToBottom('auto');
    useAgentChatStore.getState().startNewChat();
    setSidebarOpen(false);
  }, [requestScrollToBottom, clearAllCopyTimers, sessionId]);

  const handleSwitchSession = useCallback((
    targetSessionId: string,
    options?: { anchorMessageId?: number },
  ) => {
    const anchorMessageId = options?.anchorMessageId;
    const hasAnchor = typeof anchorMessageId === 'number' && anchorMessageId > 0;
    if (targetSessionId === sessionId) {
      setSidebarOpen(false);
      if (hasAnchor) {
        setSessionMessagesLoading(true);
        void Promise.resolve(switchSession(targetSessionId, { anchorMessageId })).finally(() => {
          setSessionMessagesLoading(false);
        });
      }
      return;
    }
    clearAllCopyTimers();
    followUpContextRef.current = null;
    setQueuedMessage(null);
    setEditingUserMessageId(null);
    editDraftBackupRef.current = null;
    setHighlightedMessageId(null);
    skipStockRestoreSessionRef.current = sessionId;
    setActiveStockContext(null);
    setActiveStockCode(null);
    requestScrollToBottom('auto');
    setSessionMessagesLoading(true);
    const switchPromise = hasAnchor
      ? switchSession(targetSessionId, { anchorMessageId })
      : switchSession(targetSessionId);
    void Promise.resolve(switchPromise).finally(() => {
      setSessionMessagesLoading(false);
    });
    setSidebarOpen(false);
  }, [requestScrollToBottom, sessionId, switchSession, clearAllCopyTimers]);

  useEffect(() => {
    if (!pendingSessionId || !initialSessionLoaded) return;
    handleSwitchSession(pendingSessionId);
    void loadSessions();
    setPendingSessionId(null);
  }, [pendingSessionId, initialSessionLoaded, handleSwitchSession, loadSessions]);

  const handleSessionItemClick = useCallback((session: ChatSessionItem) => {
    const anchorMessageId = session.match_message_id ?? undefined;
    if (anchorMessageId !== undefined) {
      setPendingMessageJump({
        sessionId: session.session_id,
        messageId: String(anchorMessageId),
      });
    } else {
      setPendingMessageJump(null);
    }
    handleSwitchSession(
      session.session_id,
      anchorMessageId !== undefined ? { anchorMessageId } : undefined,
    );
  }, [handleSwitchSession]);

  const openRenameSession = useCallback((target: { id: string; title: string }) => {
    setPendingRenameSession(target);
    setRenameInput(target.title);
    setRenameError(null);
  }, []);

  const closeRenameSession = useCallback(() => {
    if (renameSaving) return;
    setPendingRenameSession(null);
    setRenameError(null);
  }, [renameSaving]);

  const updateChatSessionRequest = useCallback(
    async (targetSessionId: string, patch: { title?: string | null; pinned?: boolean }) => {
      const api = agentApi as unknown as {
        updateChatSession?: (
          id: string,
          body: { title?: string | null; pinned?: boolean },
        ) => Promise<unknown>;
      };
      if (typeof api.updateChatSession !== 'function') {
        throw new Error(t('chat.sessionActionFailed'));
      }
      return api.updateChatSession(targetSessionId, patch);
    },
    [t],
  );

  const handleTogglePinSession = useCallback(async (session: { session_id: string; title: string; pinned?: boolean }) => {
    try {
      await updateChatSessionRequest(session.session_id, { pinned: !session.pinned });
      if (!isMountedRef.current) return;
      setSessionActionError(null);
      await loadSessions();
    } catch (error: unknown) {
      console.error('Failed to update chat session pin:', error);
      if (!isMountedRef.current) return;
      setSessionActionError(getParsedApiError(error).message || t('chat.sessionActionFailed'));
    }
  }, [loadSessions, t, updateChatSessionRequest]);

  const handleConfirmRenameSession = useCallback(async () => {
    const target = pendingRenameSession;
    if (!target || renameSaving) return;
    const trimmed = renameInput.trim();
    setRenameSaving(true);
    setRenameError(null);
    try {
      await updateChatSessionRequest(target.id, { title: trimmed || null });
      if (!isMountedRef.current) return;
      setPendingRenameSession(null);
      setRenameError(null);
      setSessionActionError(null);
      await loadSessions();
    } catch (error: unknown) {
      console.error('Failed to rename chat session:', error);
      if (!isMountedRef.current) return;
      setRenameError(getParsedApiError(error).message || t('chat.sessionActionFailed'));
    } finally {
      if (isMountedRef.current) {
        setRenameSaving(false);
      }
    }
  }, [loadSessions, pendingRenameSession, renameInput, renameSaving, t, updateChatSessionRequest]);

  const cancelActiveResearch = useCallback(() => {
    const active = researchActiveRef.current;
    if (!active) return;
    researchActiveRef.current = null;
    void agentApi.cancelResearch(active.requestId).catch(() => undefined);
    active.controller.abort();
  }, []);

  const openDeepResearch = useCallback(() => {
    cancelActiveResearch();
    researchRequestIdRef.current += 1;
    setResearchQuestion('');
    setResearchStockCode(activeStockCode ? normalizeStockCode(activeStockCode) : '');
    setResearchResult(null);
    setResearchProgress(null);
    setResearchError(null);
    setResearchLoading(false);
    setResearchCancelling(false);
    setResearchOpen(true);
  }, [activeStockCode, cancelActiveResearch]);

  const closeDeepResearch = useCallback(() => {
    cancelActiveResearch();
    researchRequestIdRef.current += 1;
    setResearchOpen(false);
    setResearchLoading(false);
    setResearchCancelling(false);
    setResearchProgress(null);
  }, [cancelActiveResearch]);

  const handleRunResearch = useCallback(async () => {
    const question = researchQuestion.trim();
    if (!question || researchLoading) return;
    const guardId = ++researchRequestIdRef.current;
    const requestId = `research-${Date.now()}-${guardId}`;
    const controller = new AbortController();
    researchActiveRef.current = { requestId, controller };
    const stockCode = researchStockCode.trim()
      ? normalizeStockCode(researchStockCode.trim())
      : undefined;
    setResearchLoading(true);
    setResearchCancelling(false);
    setResearchError(null);
    setResearchResult(null);
    setResearchProgress(null);
    try {
      const response = await agentApi.researchStream(question, stockCode || undefined, {
        sessionId: sessionId || undefined,
        requestId,
        signal: controller.signal,
        onProgress: (event) => {
          if (!isMountedRef.current || researchRequestIdRef.current !== guardId) return;
          setResearchProgress(event);
        },
      });
      if (!isMountedRef.current || researchRequestIdRef.current !== guardId) return;
      setResearchResult(response);
      if (response.cancelled) {
        setResearchError(null);
      } else if (!response.success) {
        setResearchError(response.error || t('chat.deepResearchFailed'));
      } else if (response.session_id) {
        // 报告已写入当前对话：刷新消息与侧边栏，关闭弹窗后仍可看到并继续追问。
        void refreshSessionDetailAction?.(response.session_id);
        void loadSessions();
      }
    } catch (error: unknown) {
      if (!isMountedRef.current || researchRequestIdRef.current !== guardId) return;
      if (isAbortError(error)) {
        setResearchResult({
          success: false,
          content: '',
          sources: [],
          token_usage: 0,
          error: 'Deep research cancelled',
          cancelled: true,
          request_id: requestId,
        });
        setResearchError(null);
        return;
      }
      setResearchError(getParsedApiError(error).message || t('chat.deepResearchFailed'));
    } finally {
      if (researchActiveRef.current?.requestId === requestId) {
        researchActiveRef.current = null;
      }
      if (isMountedRef.current && researchRequestIdRef.current === guardId) {
        setResearchLoading(false);
        setResearchCancelling(false);
      }
    }
  }, [
    loadSessions,
    researchLoading,
    researchQuestion,
    researchStockCode,
    refreshSessionDetailAction,
    sessionId,
    t,
  ]);

  const handleCancelResearch = useCallback(async () => {
    const active = researchActiveRef.current;
    if (!active || researchCancelling) return;
    setResearchCancelling(true);
    try {
      const response = await agentApi.cancelResearch(active.requestId);
      if (!response.accepted) {
        active.controller.abort();
      }
    } catch {
      // 取消接口不可用时退化为中断本地请求，避免按钮无响应。
      active.controller.abort();
    }
  }, [researchCancelling]);

  useEffect(() => () => {
    cancelActiveResearch();
  }, [cancelActiveResearch]);

  const handleContinueResearch = useCallback(() => {
    const savedSessionId = researchResult?.session_id;
    setResearchOpen(false);
    setResearchLoading(false);
    setResearchCancelling(false);
    setResearchProgress(null);
    if (savedSessionId) {
      void refreshSessionDetailAction?.(savedSessionId);
      void loadSessions();
    }
    // 等 Dialog 的焦点陷阱卸载后再把焦点交给输入框，避免刚聚焦就被恢复逻辑抢走。
    window.setTimeout(() => {
      if (!isMountedRef.current) return;
      const textarea = inputTextareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.scrollIntoView?.({ block: 'nearest' });
    }, 0);
  }, [loadSessions, refreshSessionDetailAction, researchResult]);

  const clearSessionSearch = useCallback(() => {
    setSessionSearchInput('');
    setSessionsQueryAction?.('');
  }, [setSessionsQueryAction]);

  /**
   * 提交一条历史对话的删除。删除是不可逆的，所以入口只有确认框的「删除」按钮：
   * 确认后直接提交，不再有撤销窗口（此前的 6 秒延迟删除会让「已宣告删除」与
   * 「实际还没删」两件事在界面上不一致，且被下一次删除顶替时会静默丢失）。
   */
  const confirmDeleteSession = useCallback(() => {
    const target = pendingDeleteSession;
    setPendingDeleteSession(null);
    if (!target) {
      return;
    }
    agentApi
      .deleteChatSession(target.id)
      .then(() => {
        if (!isMountedRef.current) {
          return;
        }
        setDeleteSessionError(null);
        loadSessions();
        // 删掉的正是当前打开的会话时，右侧对话区不能留着一条已经不存在的会话。
        if (target.id === sessionId) {
          handleStartNewChat();
        }
      })
      .catch((error: unknown) => {
        console.error('Failed to delete chat session:', error);
        if (isMountedRef.current) {
          setDeleteSessionError(getParsedApiError(error).message);
        }
      });
  }, [pendingDeleteSession, sessionId, loadSessions, handleStartNewChat]);

  // Handle follow-up from report page: ?stock=600519&name=贵州茅台&recordId=xxx
  // 只有整页形态负责消费并清空这些参数；悬浮助手可能挂在任意路由上，
  // 让它跑这段会把当前页面的查询串（筛选条件、分页等）一并清掉。
  useEffect(() => {
    if (isDock) return;
    // 站内主动提醒「继续追问」通过 ?session= 打开对应的问股会话。
    const requestedSessionId = (searchParams.get('session') || '').trim().slice(0, 120);
    if (requestedSessionId) {
      setPendingSessionId(requestedSessionId);
      setSearchParams({}, { replace: true });
      return;
    }
    // 设置页「问助手」等入口可以通过 ?prompt= 预填问题，但不自动发送：
    // 用户仍有编辑和确认的机会，避免 URL 参数直接触发一次模型调用。
    const prompt = (searchParams.get('prompt') || '').trim().slice(0, 2000);
    if (prompt) {
      setInput(prompt);
      setSearchParams({}, { replace: true });
      return;
    }
    const stock = sanitizeFollowUpStockCode(searchParams.get('stock'));
    const name = sanitizeFollowUpStockName(searchParams.get('name'));
    const recordId = parseFollowUpRecordId(searchParams.get('recordId'));

    if (!stock) {
      setSearchParams({}, { replace: true });
      return;
    }

    const hydrationToken = ++followUpHydrationTokenRef.current;
    setInput(buildFollowUpPrompt(stock, name));
    setActiveStockCode(stock);
    setActiveStockContext({
      stock_code: stock,
      stock_name: name,
    });
    followUpContextRef.current = {
      stock_code: stock,
      stock_name: name,
    };
    if (recordId !== undefined) {
      setIsFollowUpContextLoading(true);
    }
    void resolveChatFollowUpContext({
      stockCode: stock,
      stockName: name,
      recordId,
    }).then((context) => {
      if (!isMountedRef.current || followUpHydrationTokenRef.current !== hydrationToken) {
        return;
      }
      followUpContextRef.current = context;
    }).finally(() => {
      if (isMountedRef.current && followUpHydrationTokenRef.current === hydrationToken) {
        setIsFollowUpContextLoading(false);
      }
    });
    setSearchParams({}, { replace: true });
  }, [searchParams, setSearchParams, isDock]);

  const showIntroToast = useCallback(() => {
    if (introToastShownRef.current) return;
    introToastShownRef.current = true;
    setIntroToastVisible(true);
  }, []);

  const dismissIntroToast = useCallback(() => {
    setIntroToastVisible(false);
  }, []);

  const handleSend = useCallback(
    async (
      overrideMessage?: string,
      overrideSkillIds?: string[] | null,
      overrideStockContext?: ActiveStockContext,
      options?: {
        queuedImage?: PendingChatImage | null;
        fromQueue?: boolean;
        overrideImage?: PendingChatImage | null;
        replaceAssistantMessageId?: number;
        replaceUserMessageId?: number;
        keepComposer?: boolean;
      },
    ) => {
      const fromQueue = options?.fromQueue === true;
      const keepComposer = options?.keepComposer === true;
      const isComposerSubmission = overrideMessage === undefined && !fromQueue;
      const hasOverrideImage = options !== undefined
        && Object.prototype.hasOwnProperty.call(options, 'overrideImage');
      const msgText = (overrideMessage ?? input).trim();
      const imageForSend = fromQueue
        ? (options?.queuedImage ?? null)
        : hasOverrideImage
          ? (options?.overrideImage ?? null)
          : pendingImage;
      // 只贴图不打字是受支持的一轮（后端为此把 message 改成可选），所以不能在这里用空文本拦掉。
      if ((!msgText && !imageForSend) || loading || !agentAvailable || !agentStatus) return;
      // 悬浮面板已有自己的首屏引导，这条「向 AI 询问个股分析」的整页提示会浮在
      // 页面右上角、盖在面板外面，第一次发送时看起来像是弹错了地方。
      if (!isDock) showIntroToast();
      const replaceUserId = options?.replaceUserMessageId
        ?? (isComposerSubmission && editingUserMessageId
          ? toPersistedMessageId(editingUserMessageId)
          : undefined);
      const usingEditTarget = Boolean(replaceUserId);
      if (!isComposerSubmission && editingUserMessageId !== null) {
        setEditingUserMessageId(null);
        editDraftBackupRef.current = null;
      }
      if (overrideMessage !== undefined && !fromQueue && !keepComposer) {
        setInput(msgText);
      }
      const requestedSkillIds = overrideSkillIds !== undefined
        ? overrideSkillIds
        : sessionSelectedSkillIds;
      const usedSkillIds = normalizeSelectedSkillIds(
        requestedSkillIds ?? selectedSkillIds,
      );
      const usedSkillNames = usedSkillIds.length > 0 ? getSkillNames(usedSkillIds) : ['通用'];
      const codexStockContext = agentStatus?.backend === 'codex_app_server'
        ? overrideStockContext
        : undefined;

      let nextActiveStockContext = codexStockContext ?? activeStockContext;
      let useActiveContextForThisSend = Boolean(codexStockContext);
      const stockResolution = codexStockContext
        ? null
        : resolveActiveStockContextFromMessage(msgText, activeStockContext);
      if (stockResolution) {
        nextActiveStockContext = stockResolution.context;
        useActiveContextForThisSend = stockResolution.useForCurrentSend;
      } else if (!codexStockContext && !overrideStockContext) {
        // 快捷问题自带的 stockContext 仍只走 Codex；其余后端的自由文本才按名称索引解析。
        const nameContext = resolveUniqueStockNameContext(msgText, stockIndex);
        if (nameContext) {
          const currentStockCode = nextActiveStockContext?.stock_code
            ? normalizeStockCode(nextActiveStockContext.stock_code)
            : null;
          const resolvedStockCode = normalizeStockCode(nameContext.stock_code);
          if (currentStockCode && currentStockCode === resolvedStockCode) {
            // 追问同一只股票时不能顶掉已水合的报告上下文，沿用 followUpContextRef。
            nextActiveStockContext = nameContext;
            useActiveContextForThisSend = false;
          } else {
            nextActiveStockContext = nameContext;
            useActiveContextForThisSend = true;
          }
        }
      }
      const contextForSend = useActiveContextForThisSend
        ? nextActiveStockContext
        : followUpContextRef.current ?? nextActiveStockContext ?? undefined;

      const payload = {
        message: msgText,
        session_id: sessionId,
        ...(requestedSkillIds !== null
          ? { skills: normalizeSelectedSkillIds(requestedSkillIds) }
          : {}),
        // 有图才带这两个字段（后端要求成对）
        ...(imageForSend ? { image_base64: imageForSend.base64, image_mime: imageForSend.mime } : {}),
        ...(options?.replaceAssistantMessageId
          ? { replace_assistant_message_id: options.replaceAssistantMessageId }
          : {}),
        ...(replaceUserId
          ? { replace_user_message_id: replaceUserId }
          : {}),
        context: contextForSend ?? undefined,
      };
      // 后端在流开始之前完成读图，所以 accepted 到达即意味着读图阶段结束。
      if (imageForSend) setReadingImage(true);
      await startStream(payload, {
        skillNames: usedSkillNames,
        skillName: usedSkillNames.join('、'),
        // 只走 meta：后端没有这个字段，混进 payload 会被 Pydantic 静默忽略。
        imageDataUrl: imageForSend?.dataUrl,
        onAccepted: () => {
          setReadingImage(false);
          // 后台会话的流被接受时，当前页面可能已经切到别的会话；
          // 此时只能清「读图横幅」，不能清掉另一个会话正在编辑的输入框。
          if (useAgentChatStore.getState().sessionId !== sessionId) {
            return;
          }
          followUpHydrationTokenRef.current += 1;
          followUpContextRef.current = null;
          setIsFollowUpContextLoading(false);
          if (nextActiveStockContext) {
            setActiveStockContext(nextActiveStockContext);
            setActiveStockCode(nextActiveStockContext.stock_code);
            setSessionStockContextAction?.(sessionId, nextActiveStockContext);
          }
          if (usingEditTarget) {
            setEditingUserMessageId(null);
            editDraftBackupRef.current = null;
          }
          if (!fromQueue && !keepComposer) {
            // 回复生成期间输入框保持可编辑：只有输入框里仍然是本轮刚发的内容时才清空，
            // 否则会把用户已经在为下一轮输入的草稿一起擦掉。
            setInput((current) => (current.trim() === msgText ? '' : current));
            // chip 只代表「还没发出去的图」。这一轮已被后端接受（消息气泡里也已经带着这张图），
            // 再留一个缩略图在 composer 里会被读成「还排着队」，所以和清空输入框一起清掉。
            setPendingImage((current) => (current === imageForSend ? null : current));
          }
          setMobileSkillPickerOpen(false);
          requestScrollToBottom('smooth');
        },
      });
    },
    [activeStockContext, agentAvailable, agentStatus, editingUserMessageId, getSkillNames, input, isDock, loading, normalizeSelectedSkillIds, pendingImage, requestScrollToBottom, selectedSkillIds, sessionId, sessionSelectedSkillIds, setSessionStockContextAction, showIntroToast, startStream, stockIndex],
  );

  const handleReplayTurn = useCallback((assistantMessage: Message, userMessage: Message) => {
    if (loading || !agentAvailable || !agentStatus) return;
    const replayImage = getMessageReplayImage(userMessage);
    if (!userMessage.content.trim() && !replayImage) return;
    const replaceAssistantMessageId = toPersistedMessageId(assistantMessage.id);
    void handleSend(userMessage.content, getMessageReplaySkillIds(userMessage), undefined, {
      overrideImage: replayImage,
      keepComposer: true,
      ...(replaceAssistantMessageId ? { replaceAssistantMessageId } : {}),
    });
  }, [agentAvailable, agentStatus, handleSend, loading]);

  const handleQueueMessage = useCallback(() => {
    const msgText = input.trim();
    if ((!msgText && !pendingImage) || !loading || !agentAvailable || !agentStatus || stopping) return;
    if (!isDock) showIntroToast();
    queuedMessageSeqRef.current += 1;
    setQueuedMessage({
      id: queuedMessageSeqRef.current,
      message: msgText,
      skillIds: sessionSelectedSkillIds,
      image: pendingImage,
      sessionId,
    });
    setInput('');
    setPendingImage(null);
    setMobileSkillPickerOpen(false);
    requestScrollToBottom('smooth');
  }, [agentAvailable, agentStatus, input, isDock, loading, pendingImage, requestScrollToBottom, sessionId, sessionSelectedSkillIds, showIntroToast, stopping]);

  const handleStopAnalysis = useCallback(() => {
    // 用户明确点了停止：排队消息不能在这轮结束后自动续发。
    setQueuedMessage(null);
    void stopStream();
  }, [stopStream]);

  const handleCancelQueuedMessage = useCallback(() => {
    const queued = queuedMessage;
    if (!queued) return;
    setQueuedMessage(null);
    // 取消排队时把内容还给输入框，避免用户手滑丢掉刚排好的文字/图片。
    setInput((current) => (current.trim() ? current : queued.message));
    setPendingImage((current) => current ?? queued.image);
  }, [queuedMessage]);

  // 当前一轮正常结束后自动发送排队消息。只在同一会话、agent 仍可用且不是
  // 停止/报错/超时终态时触发；发送前先清空排队状态并用 id 去重，避免重复发送。
  useEffect(() => {
    if (!queuedMessage) return;
    if (queuedMessage.sessionId !== sessionId) {
      setQueuedMessage(null);
      return;
    }
    if (loading || stopping || !agentAvailable || !agentStatus) {
      return;
    }
    if (chatError || terminalStatus) {
      setQueuedMessage(null);
      return;
    }
    if (lastAutoSentQueuedIdRef.current === queuedMessage.id) {
      return;
    }
    lastAutoSentQueuedIdRef.current = queuedMessage.id;
    const queued = queuedMessage;
    setQueuedMessage(null);
    void handleSend(queued.message, queued.skillIds, queued.stockContextOverride, {
      queuedImage: queued.image,
      fromQueue: true,
    });
  }, [agentAvailable, agentStatus, chatError, handleSend, loading, queuedMessage, sessionId, stopping, terminalStatus]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 输入法选词确认的回车不是发送：拼音/假名/韩文候选词上屏时也会带 Enter。
    // Chrome 用 isComposing 标记，Safari 部分版本只有已废弃的 keyCode 229。
    const native = e.nativeEvent as unknown as { isComposing?: boolean; keyCode?: number };
    if (native.isComposing || native.keyCode === 229) {
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (loading) {
        handleQueueMessage();
      } else {
        void handleSend();
      }
    }
  };

  const getQuickQuestionLabel = useCallback((q: QuickQuestion): string => (
    q.labelKey ? t(q.labelKey) : q.label
  ), [t]);

  const handleQuickQuestion = (q: QuickQuestion) => {
    const label = getQuickQuestionLabel(q);
    if (q.skill) {
      setSelectedSkillIds([q.skill]);
      void handleSend(label, [q.skill], q.stockContext);
      return;
    }
    // 站内操作类问题不改变当前策略选择，按当前选择发送。
    void handleSend(label, undefined, q.stockContext);
  };

  const handleEditUserMessage = useCallback((msg: Message) => {
    if (loading || !msg.content.trim()) return;
    // 只有已经落库（数字 id）的消息才能让后端按回合截断替换；其余仅回填输入框。
    if (toPersistedMessageId(msg.id) === undefined) {
      setEditingUserMessageId(null);
      editDraftBackupRef.current = null;
      setInput(msg.content);
      setMobileSkillPickerOpen(false);
      const textarea = inputTextareaRef.current;
      if (textarea) {
        textarea.focus();
        textarea.scrollIntoView?.({ block: 'nearest' });
      }
      return;
    }
    if (editingUserMessageId === null) {
      editDraftBackupRef.current = input;
    }
    setEditingUserMessageId(msg.id);
    setInput(msg.content);
    setMobileSkillPickerOpen(false);
    const textarea = inputTextareaRef.current;
    if (textarea) {
      textarea.focus();
      textarea.scrollIntoView?.({ block: 'nearest' });
    }
  }, [editingUserMessageId, input, loading]);

  const handleCancelEditMessage = useCallback(() => {
    setEditingUserMessageId(null);
    if (editDraftBackupRef.current !== null) {
      setInput(editDraftBackupRef.current);
    }
    editDraftBackupRef.current = null;
    inputTextareaRef.current?.focus();
  }, []);

  // 自动消失的计时交给 AutoDismissToast：同一提示换新时它会重新计时。
  const showSendFeedback = useCallback(
    (nextToast: { type: 'success' | 'error'; title?: string; message: string }, durationMs: number) => {
      setSendToast({ ...nextToast, durationMs });
    },
    [],
  );

  const dismissSendToast = useCallback(() => {
    setSendToast(null);
  }, []);

  // 图片只在这一层预览、暂存在待发送状态里；随 payload 发出去是发送路径的事。
  const handleImageFile = useCallback((file: File, ignoredCount = 0) => {
    if (!CHAT_IMAGE_MIME.includes(file.type)) {
      showSendFeedback({ type: 'error', message: t('chat.imageTypeUnsupported', { type: file.type || '(未知)' }) }, 4000);
      return;
    }
    if (file.size > CHAT_IMAGE_MAX_BYTES) {
      showSendFeedback({ type: 'error', message: t('chat.imageTooLarge', { limit: CHAT_IMAGE_MAX_BYTES / 1024 / 1024 }) }, 4000);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const base64 = dataUrl.split(',', 2)[1] || '';
      const replacedOld = pendingImage !== null;
      setPendingImage({ dataUrl, base64, mime: file.type });
      // 每轮只带 1 张，所以「替换」和「多选丢弃」都得说一声，不能静默。同一 tick 里
      // 只有最后一条提示会留下，因此多选丢弃优先——它是更需要被解释的那个。
      if (ignoredCount > 0) {
        showSendFeedback({ type: 'error', title: t('chat.someImagesIgnoredTitle'), message: t('chat.someImagesIgnoredMessage', { count: ignoredCount }) }, 4000);
      } else if (replacedOld) {
        showSendFeedback({ type: 'success', title: t('chat.imageReplacedTitle'), message: t('chat.imageReplacedMessage') }, 3000);
      }
    };
    reader.readAsDataURL(file);
  }, [pendingImage, showSendFeedback, t]);

  // 打开查看器时先把缩放/旋转复位，免得上一张的视角带到下一张。
  const openImageViewer = useCallback((dataUrl: string) => {
    setViewZoom(1);
    setViewRotation(0);
    setViewImage(dataUrl);
  }, []);

  // 拖放：与附件按钮、隐藏 input 同一套 gate —— 流式期间或 agent 不可用时不能换图，
  // 否则会挂上一个本轮发不出去、却静默作用于下一轮的 chip。取 files[0] 的写法与
  // IntelligentImport.tsx 的 onDrop 相同（那边同样先判 disabled/isLoading 再取文件），
  // 剩下的张数交给 handleImageFile 提示；MIME 也由它按白名单校验。
  const handleImageDrop = useCallback((e: React.DragEvent) => {
    // 先拦默认行为：落点不在 composer 上时，浏览器会直接打开文件、把 SPA 卸载掉。
    e.preventDefault();
    if (loading || !agentAvailable) return;
    const files = e.dataTransfer?.files;
    const f = files?.[0];
    if (f) handleImageFile(f, (files?.length ?? 1) - 1);
  }, [agentAvailable, handleImageFile, loading]);

  // 拖到 composer 之外（消息列表、侧栏）松手会命中浏览器默认行为：直接打开那个文件，
  // SPA 被卸载、已经输入的内容随之丢失。全应用没有 window 级兜底，这里补上。
  // 只 preventDefault，不 stopPropagation —— composer 自己的 onDrop 仍会收到文件。
  useEffect(() => {
    const preventDefaultDrag = (e: DragEvent) => e.preventDefault();
    window.addEventListener('dragover', preventDefaultDrag);
    window.addEventListener('drop', preventDefaultDrag);
    return () => {
      window.removeEventListener('dragover', preventDefaultDrag);
      window.removeEventListener('drop', preventDefaultDrag);
    };
  }, []);

  // 横幅还在 ⟹ 有请求在飞：成功路径在 accepted 那一刻就清了，而那时 loading 仍为 true，
  // 所以这条 effect 不会抢跑（accepted 早于流结束）。
  // 反过来，loading 转 false 说明这一轮已经结束 —— 读图失败、点停止、切会话/新建对话
  // 这三条路径都不一定设 chatError（abort 在 store 里是静默的），只表现为 loading 转 false，
  // 所以横幅必须跟着消失，否则会永久挂在输入框上方。
  useEffect(() => {
    if (!loading) setReadingImage(false);
  }, [loading]);

  const toggleThinking = (msgId: string) => {
    setExpandedThinking((prev) => {
      const next = new Set(prev);
      if (next.has(msgId)) next.delete(msgId);
      else next.add(msgId);
      return next;
    });
  };

  const toggleImageBlock = (msgId: string) => {
    setExpandedImageBlocks((prev) => {
      const next = new Set(prev);
      if (next.has(msgId)) next.delete(msgId);
      else next.add(msgId);
      return next;
    });
  };

  const toggleEvidence = (msgId: string) => {
    setExpandedEvidence((prev) => {
      const next = new Set(prev);
      if (next.has(msgId)) next.delete(msgId);
      else next.add(msgId);
      return next;
    });
  };

  const formatEvidenceTime = (value: string): string => {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  };

  const renderEvidencePanel = (msg: Message) => {
    if (msg.role !== 'assistant') return null;
    const evidence: AgentMessageEvidence | undefined = msg.evidence;
    if (!evidence || (evidence.tools.length === 0 && evidence.dataGaps.length === 0)) return null;
    const isExpanded = expandedEvidence.has(msg.id);
    const summaryParts: string[] = [
      evidence.tools.length > 0
        ? t('chat.evidenceSummary', { count: evidence.tools.length })
        : t('chat.evidenceNoTools'),
    ];
    if (evidence.dataGaps.length > 0) {
      summaryParts.push(t('chat.evidenceMissing', { count: evidence.dataGaps.length }));
    }
    const generatedAtLabel = formatEvidenceTime(evidence.generatedAt);

    return (
      <div
        className="mb-3 mt-2 rounded-xl border border-border/50 bg-surface/25"
        data-testid={`chat-evidence-panel-${msg.id}`}
      >
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => toggleEvidence(msg.id)}
          className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-xl px-3 py-2 text-left text-xs text-secondary-text transition-colors hover:bg-hover/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          <ChevronDown
            className={cn('h-3.5 w-3.5 flex-shrink-0 transition-transform', isExpanded ? 'rotate-180' : '')}
            aria-hidden="true"
          />
          <span className="font-medium text-foreground">{t('chat.evidenceTitle')}</span>
          <span className="text-muted-text">·</span>
          <span>{summaryParts.join(' · ')}</span>
          {generatedAtLabel ? (
            <span className="ml-auto text-[11px] text-muted-text">
              {t('chat.evidenceGeneratedAt', { time: generatedAtLabel })}
            </span>
          ) : null}
        </button>
        {isExpanded ? (
          <div className="space-y-2 border-t border-border/40 px-3 py-2.5">
            {evidence.tools.length > 0 ? (
              <ul className="space-y-1.5">
                {evidence.tools.map((tool, index) => {
                  const failed = !tool.success;
                  const statusLabel = failed
                    ? t(tool.timeout ? 'chat.evidenceToolTimeout' : 'chat.evidenceToolFailed')
                    : t('chat.evidenceToolSuccess');
                  const toolTime = formatEvidenceTime(tool.timestamp);
                  return (
                    <li
                      key={`${tool.tool}-${tool.step}-${index}`}
                      className="flex items-start gap-2 text-xs"
                      data-testid="chat-evidence-tool"
                    >
                      <span
                        className={cn(
                          'mt-1.5 h-1.5 w-1.5 flex-shrink-0 rounded-full',
                          failed ? 'bg-danger' : 'bg-success',
                        )}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="font-medium text-foreground">{tool.displayName}</span>
                          {tool.displayName !== tool.tool ? (
                            <span className="text-[10px] text-muted-text">{tool.tool}</span>
                          ) : null}
                          <span className={failed ? 'text-danger' : 'text-success'}>{statusLabel}</span>
                          {typeof tool.duration === 'number' ? (
                            <span className="text-[11px] text-muted-text">{tool.duration.toFixed(2)}s</span>
                          ) : null}
                          {tool.cached ? (
                            <span className="text-[11px] text-muted-text">{t('chat.evidenceToolCached')}</span>
                          ) : null}
                          {toolTime ? (
                            <span className="ml-auto text-[10px] text-muted-text">{toolTime}</span>
                          ) : null}
                        </div>
                        {tool.argumentsPreview ? (
                          <p className="mt-0.5 break-all text-[11px] leading-relaxed text-muted-text">
                            {t('chat.evidenceArguments')}: {tool.argumentsPreview}
                          </p>
                        ) : null}
                        {tool.error ? (
                          <p className="mt-0.5 break-words text-[11px] leading-relaxed text-danger">{tool.error}</p>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {evidence.dataGaps.length > 0 ? (
              <div className="rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-2">
                <p className="text-xs font-medium text-warning">{t('chat.evidenceDataGaps')}</p>
                <ul className="mt-1 space-y-1">
                  {evidence.dataGaps.map((gap, index) => (
                    <li key={`${gap.type}-${index}`} className="text-[11px] leading-relaxed text-secondary-text">
                      {gap.displayName || gap.stage ? (
                        <span className="font-medium text-foreground">
                          {gap.displayName || gap.stage}：
                        </span>
                      ) : null}
                      {gap.message}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  const getNumericMessageId = (msg: Message): number | null => {
    if (!/^\d+$/.test(msg.id)) return null;
    const numeric = Number(msg.id);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
  };

  const applyMessageFeedback = (msg: Message, feedback: AgentMessageFeedback | null) => {
    const updateFeedback = (chatStore as unknown as {
      updateMessageFeedback?: (messageId: string, next: AgentMessageFeedback | null) => void;
    }).updateMessageFeedback;
    updateFeedback?.(msg.id, feedback);
  };

  const setFeedbackError = (msgId: string, message: string | null) => {
    setFeedbackErrors((prev) => {
      const next = { ...prev };
      if (message) next[msgId] = message;
      else delete next[msgId];
      return next;
    });
  };

  const handleFeedbackClick = async (msg: Message, rating: 'up' | 'down') => {
    const numericId = getNumericMessageId(msg);
    if (!numericId || feedbackSubmittingId) return;
    const current = msg.feedback;
    setFeedbackError(msg.id, null);
    if (rating === 'down') {
      if (feedbackDraftMessageId === msg.id) {
        setFeedbackDraftMessageId(null);
        return;
      }
      setFeedbackDraftMessageId(msg.id);
      setFeedbackReason(current?.rating === 'down' ? current.reasonCode : null);
      setFeedbackComment(current?.rating === 'down' ? current.comment ?? '' : '');
      return;
    }
    setFeedbackDraftMessageId(null);
    if (current?.rating === 'up') {
      setFeedbackSubmittingId(msg.id);
      try {
        await agentApi.deleteMessageFeedback(numericId);
        applyMessageFeedback(msg, null);
      } catch {
        setFeedbackError(msg.id, t('chat.feedbackFailed'));
      } finally {
        setFeedbackSubmittingId(null);
      }
      return;
    }
    setFeedbackSubmittingId(msg.id);
    try {
      const saved = await agentApi.submitMessageFeedback(numericId, { rating: 'up' });
      applyMessageFeedback(msg, saved);
    } catch {
      setFeedbackError(msg.id, t('chat.feedbackFailed'));
    } finally {
      setFeedbackSubmittingId(null);
    }
  };

  const submitDownFeedback = async (msg: Message) => {
    const numericId = getNumericMessageId(msg);
    if (!numericId || feedbackSubmittingId) return;
    setFeedbackSubmittingId(msg.id);
    setFeedbackError(msg.id, null);
    try {
      const saved = await agentApi.submitMessageFeedback(numericId, {
        rating: 'down',
        reasonCode: feedbackReason,
        comment: feedbackComment.trim() || null,
      });
      applyMessageFeedback(msg, saved);
      setFeedbackDraftMessageId(null);
      setFeedbackReason(null);
      setFeedbackComment('');
    } catch {
      setFeedbackError(msg.id, t('chat.feedbackFailed'));
    } finally {
      setFeedbackSubmittingId(null);
    }
  };

  const FEEDBACK_REASON_CODES: AgentFeedbackReasonCode[] = [
    'wrong_data',
    'outdated_data',
    'missing_data',
    'wrong_analysis',
    'misunderstood',
    'tool_error',
    'too_slow',
    'other',
  ];

  const renderFeedbackBar = (msg: Message) => {
    if (msg.role !== 'assistant') return null;
    const numericId = getNumericMessageId(msg);
    if (!numericId) return null;
    const feedback = msg.feedback;
    const submitting = feedbackSubmittingId === msg.id;
    const draftOpen = feedbackDraftMessageId === msg.id;
    const activeClass = 'border-primary/40 bg-primary/15 text-primary';
    const idleClass = 'border-border/60 text-secondary-text hover:bg-hover hover:text-foreground';

    return (
      <div className="mb-2 mt-2" data-testid={`chat-feedback-${msg.id}`}>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label={t('chat.feedbackUp')}
            aria-pressed={feedback?.rating === 'up'}
            disabled={submitting}
            onClick={() => void handleFeedbackClick(msg, 'up')}
            className={cn(
              'inline-flex h-7 w-8 items-center justify-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:opacity-50',
              feedback?.rating === 'up' ? activeClass : idleClass,
            )}
          >
            <ThumbsUp className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={t('chat.feedbackDown')}
            aria-pressed={feedback?.rating === 'down'}
            disabled={submitting}
            onClick={() => void handleFeedbackClick(msg, 'down')}
            className={cn(
              'inline-flex h-7 w-8 items-center justify-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:opacity-50',
              feedback?.rating === 'down' ? activeClass : idleClass,
            )}
          >
            <ThumbsDown className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          {feedback && !draftOpen ? (
            <span className="text-[11px] text-muted-text">{t('chat.feedbackThankYou')}</span>
          ) : null}
          {feedbackErrors[msg.id] ? (
            <span role="alert" className="text-[11px] text-danger">{feedbackErrors[msg.id]}</span>
          ) : null}
        </div>
        {draftOpen ? (
          <div
            className="mt-2 max-w-xl space-y-2 rounded-xl border border-border/60 bg-card/60 p-3"
            data-testid="chat-feedback-reasons"
          >
            <p className="text-xs font-medium text-foreground">{t('chat.feedbackReasonTitle')}</p>
            <div className="flex flex-wrap gap-1.5">
              {FEEDBACK_REASON_CODES.map((code) => (
                <button
                  key={code}
                  type="button"
                  aria-pressed={feedbackReason === code}
                  onClick={() => setFeedbackReason((prev) => (prev === code ? null : code))}
                  className={cn(
                    'rounded-full border px-2.5 py-1 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                    feedbackReason === code ? activeClass : idleClass,
                  )}
                >
                  {t(`chat.feedbackReason.${code}` as UiTextKey)}
                </button>
              ))}
            </div>
            <textarea
              value={feedbackComment}
              onChange={(event) => setFeedbackComment(event.target.value.slice(0, 500))}
              placeholder={t('chat.feedbackCommentPlaceholder')}
              aria-label={t('chat.feedbackCommentPlaceholder')}
              rows={2}
              className="w-full rounded-lg border border-border/60 bg-background/50 px-2.5 py-1.5 text-xs text-foreground"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setFeedbackDraftMessageId(null)}
                className="rounded-lg border border-border/60 px-2.5 py-1 text-[11px] text-secondary-text transition-colors hover:bg-hover hover:text-foreground"
              >
                {t('chat.feedbackCancel')}
              </button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={submitting}
                onClick={() => void submitDownFeedback(msg)}
              >
                {t('chat.feedbackSubmit')}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  // 还原后的带图轮次，内容就是注入块。默认折叠成一行，否则用户会看到一整段
  // `【图片内容】…【用户问题】…`，像是自己敲的。展开才给看原文。
  const renderUserMessageContent = (msg: Message) => {
    const lines = msg.content
      .split('\n')
      .map((line, i) => (
        <p key={i} className="mb-1 last:mb-0 leading-relaxed">
          {line || '\u00A0'}
        </p>
      ));

    if (!msg.content.startsWith(IMAGE_BLOCK_SENTINEL)) {
      return lines;
    }

    const isExpanded = expandedImageBlocks.has(msg.id);
    return (
      <>
        <button
          type="button"
          onClick={() => toggleImageBlock(msg.id)}
          aria-expanded={isExpanded}
          className="flex items-center gap-1.5 text-xs text-muted-text hover:text-secondary-text transition-colors"
        >
          <svg
            className={`w-3 h-3 transition-transform flex-shrink-0 ${isExpanded ? 'rotate-90' : ''}`}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M9 5l7 7-7 7"
            />
          </svg>
          {t('chat.imageBlockCollapsed')}
        </button>
        {isExpanded && <div className="mt-2 animate-fade-in">{lines}</div>}
      </>
    );
  };

  const copyMessageToClipboard = async (msgId: string, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedMessages((prev) => new Set(prev).add(msgId));
      const existingTimer = copyResetTimerRef.current[msgId];
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
      }
      copyResetTimerRef.current[msgId] = window.setTimeout(() => {
        setCopiedMessages((prev) => {
          const next = new Set(prev);
          next.delete(msgId);
          return next;
        });
        delete copyResetTimerRef.current[msgId];
      }, 2000);
    } catch (err) {
      console.error('Copy failed:', err);
    }
  };

  const downloadMessageAsMarkdown = useCallback((msg: Message) => {
    const skillLabel = getMessageSkillLabel(msg);
    const heading = msg.role === 'user' ? '# 用户消息' : `# AI 回复${skillLabel ? ` · ${skillLabel}` : ''}`;
    const content = [heading, '', msg.content].join('\n');
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${msg.role === 'user' ? 'user' : 'assistant'}-message-${msg.id}.md`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  }, []);

  const getCurrentStage = (steps: ProgressStep[]): string => {
    if (steps.length === 0) return t('chat.connecting');
    const last = steps[steps.length - 1];
    if (last.type === 'thinking') return last.message || 'AI 正在思考...';
    if (last.type === 'tool_start')
      return `${last.display_name || last.tool}...`;
    if (last.type === 'tool_done')
      return `${last.display_name || last.tool} 完成`;
    if (last.type === 'stage_start')
      return last.message || `${STAGE_FALLBACK_LABEL}进行中...`;
    if (last.type === 'stage_done')
      return getStageDoneLabel(last);
    if (last.type === 'pipeline_timeout')
      return last.message || `${STAGE_FALLBACK_LABEL}超时`;
    if (last.type === 'pipeline_budget_skipped')
      return getPipelineBudgetSkippedLabel(last);
    if (last.type === 'generating')
      return last.message || '正在生成最终分析...';
    return '处理中...';
  };

  // 等待期间按「阶段」而不是逐条工具展示：技术面 / 情报面 / 风险面各自一行，
  // 完成后显示耗时、信号、置信度和一句结论。长流水线最多保留最近 5 个阶段，
  // 避免把输入框挤走；完整步骤仍在消息提交后进入「思考过程」折叠面板。
  const renderLiveProgress = () => {
    const groups = buildLiveStageGroups(progressSteps).slice(-5);
    if (groups.length === 0) return null;

    return (
      <div className="mt-2 pl-5 border-l border-border/40 space-y-1.5 animate-fade-in">
        {groups.map((group) => {
          const isDone = group.status === 'done';
          const isFailed = group.status === 'failed';
          const signalText = getSignalLabel(group.signal, t);
          const confidenceText = typeof group.confidence === 'number'
            ? `${Math.round(group.confidence * 100)}%`
            : '';
          const summary = toOneLineSummary(group.summary);

          return (
            <div
              key={group.stage}
              className={cn(
                'chat-progress-item',
                isDone
                  ? 'chat-progress-item-success'
                  : isFailed
                    ? 'chat-progress-item-danger'
                    : 'chat-progress-item-thinking',
              )}
            >
              <span className={cn(
                'chat-progress-dot',
                isDone
                  ? 'chat-progress-dot-success'
                  : isFailed
                    ? 'chat-progress-dot-danger'
                    : 'chat-progress-dot-thinking',
              )} />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="leading-relaxed">
                    {group.label}
                    {group.status === 'running' ? ` · ${t('chat.stageRunning')}` : ''}
                  </span>
                  {typeof group.duration === 'number' ? (
                    <span className="text-[0.7rem] opacity-50">{group.duration.toFixed(1)}s</span>
                  ) : null}
                  {signalText ? (
                    <span className="text-[0.7rem] opacity-70">
                      {signalText}{confidenceText ? ` ${confidenceText}` : ''}
                    </span>
                  ) : null}
                </div>
                {summary ? (
                  <span className="mt-0.5 block text-[0.7rem] leading-relaxed opacity-60">
                    {summary}
                  </span>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  const renderThinkingBlock = (msg: Message) => {
    if (!msg.thinkingSteps || msg.thinkingSteps.length === 0) return null;
    const isExpanded = expandedThinking.has(msg.id);
    const toolSteps = msg.thinkingSteps.filter((s) => s.type === 'tool_done');
    const totalDuration = toolSteps.reduce(
      (sum, s) => sum + (s.duration || 0),
      0,
    );
    const summary = `${toolSteps.length} 个工具调用 · ${totalDuration.toFixed(1)}s`;

    return (
      <button
        onClick={() => toggleThinking(msg.id)}
        className="flex items-center gap-2 text-xs text-muted-text hover:text-secondary-text transition-colors mb-2 w-full text-left"
      >
        <svg
          className={`w-3 h-3 transition-transform flex-shrink-0 ${isExpanded ? 'rotate-90' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M9 5l7 7-7 7"
          />
        </svg>
        <span className="flex items-center gap-1.5">
          <span className="opacity-60">{t('chat.thinking')}</span>
          <span className="text-muted-text/50">·</span>
          <span className="opacity-50">{summary}</span>
        </span>
      </button>
    );
  };

  const renderThinkingDetails = (steps: ProgressStep[]) => (
    <div className="mb-3 pl-5 border-l border-border/40 space-y-1.5 animate-fade-in">
      {steps.map((step, idx) => {
        let statusClass = 'chat-progress-item-muted';
        let iconClass = 'chat-progress-dot-muted';
        let text = '';
        if (step.type === 'thinking') {
          text = step.message || `第 ${step.step} 步：思考`;
          statusClass = 'chat-progress-item-thinking';
          iconClass = 'chat-progress-dot-thinking';
        } else if (step.type === 'tool_start') {
          text = `${step.display_name || step.tool}...`;
          statusClass = 'chat-progress-item-tool';
          iconClass = 'chat-progress-dot-tool';
        } else if (step.type === 'tool_done') {
          text = `${step.display_name || step.tool} (${step.duration}s)`;
          statusClass = step.success ? 'chat-progress-item-success' : 'chat-progress-item-danger';
          iconClass = step.success ? 'chat-progress-dot-success' : 'chat-progress-dot-danger';
        } else if (step.type === 'stage_start') {
          text = step.message || `${STAGE_FALLBACK_LABEL}进行中...`;
          statusClass = 'chat-progress-item-thinking';
          iconClass = 'chat-progress-dot-thinking';
        } else if (step.type === 'stage_done') {
          const isSuccess = isStageDoneSuccessful(step.status);
          text = getStageDoneLabel(step);
          statusClass = isSuccess ? 'chat-progress-item-success' : 'chat-progress-item-danger';
          iconClass = isSuccess ? 'chat-progress-dot-success' : 'chat-progress-dot-danger';
        } else if (step.type === 'pipeline_timeout') {
          text = step.message || `${STAGE_FALLBACK_LABEL}超时`;
          statusClass = 'chat-progress-item-danger';
          iconClass = 'chat-progress-dot-danger';
        } else if (step.type === 'pipeline_budget_skipped') {
          text = getPipelineBudgetSkippedLabel(step);
          statusClass = 'chat-progress-item-muted';
          iconClass = 'chat-progress-dot-muted';
        } else if (step.type === 'generating') {
          text = step.message || '生成分析';
          statusClass = 'chat-progress-item-generating';
          iconClass = 'chat-progress-dot-generating';
        } else {
          text = step.message || step.type;
        }
        return (
          <div
            key={idx}
            className={cn('chat-progress-item', statusClass)}
          >
            <span className={cn('chat-progress-dot', iconClass)} />
            <div className="min-w-0">
              <span className="leading-relaxed">{text}</span>
              {step.summary ? (
                <span className="mt-0.5 block text-[0.7rem] leading-relaxed opacity-60">
                  {step.summary}
                </span>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );

  const renderActionProposalCard = (msg: Message, proposal: ActionProposal, index: number) => {
    const cardKey = `${msg.id}#${index}`;
    if (asRuntimeMessage(msg).restored) {
      // 历史还原的操作提案不提供确认/取消：重复提交可能造成二次写入。
      return (
        <div key={cardKey} className="mb-3 mt-2" data-testid={`chat-restored-proposal-${cardKey}`}>
          <InlineAlert
            variant="info"
            title={t('chat.actionProposalRestoredTitle')}
            message={(
              <span className="flex flex-col gap-1">
                <span className="font-medium">{proposal.summary}</span>
                <span className="text-xs text-muted-text">{t('chat.actionProposalRestoredHint')}</span>
              </span>
            )}
          />
        </div>
      );
    }
    const status = actionProposalStatus[cardKey] || 'pending';
    if (status === 'cancelled') return null;

    const applied = status === 'applied';
    const applying = status === 'applying';
    const failed = status === 'error';
    const failureMessage = actionProposalError[cardKey] ?? t('chat.actionProposalFailed');
    const configChanges = getConfigUpdatePreview(proposal);

    return (
      <div key={cardKey} className="mb-3 mt-2">
        <InlineAlert
          variant={applied ? 'success' : failed ? 'danger' : 'info'}
          title={applied ? t('chat.actionProposalApplied') : t('chat.actionProposalTitle')}
          message={(
            <span className="flex flex-col gap-3">
              <span className="font-medium">{proposal.summary}</span>
              {configChanges.length > 0 && (
                <span className="flex flex-col gap-1 rounded-lg border border-border/50 bg-background/35 px-2.5 py-2">
                  <span className="text-[11px] font-medium text-muted-text">
                    {t('chat.actionProposalConfigChanges')}
                  </span>
                  {configChanges.map((change) => (
                    <span key={change.key} className="break-all font-mono text-[11px] leading-5">
                      <span className="text-muted-text">{change.key}</span>
                      {': '}
                      <span>{change.from || t('chat.actionProposalUnset')}</span>
                      <span aria-hidden="true"> → </span>
                      <span className="font-medium text-foreground">
                        {change.to || t('chat.actionProposalUnset')}
                      </span>
                    </span>
                  ))}
                </span>
              )}
              {failed && (
                <span className="text-xs">{failureMessage}</span>
              )}
              {!applied && (
                <span className="flex gap-2">
                  {/* 确认按钮在失败态复用为「重试」：它不可点会让用户彻底卡死——失败态下
                      再没有别的入口能改状态（取消也会让卡片消失），而 409 /「持仓账本正忙」
                      这类必须先改数据才能成功。所以失败态保留它，并把原因显示在上方。 */}
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    isLoading={applying}
                    disabled={applying}
                    loadingText={t('chat.actionProposalApplying')}
                    onClick={() => void handleApplyActionProposal(cardKey, proposal)}
                  >
                    {t('chat.actionProposalConfirm')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger-subtle"
                    disabled={applying}
                    onClick={() => handleCancelActionProposal(cardKey)}
                  >
                    {t('chat.actionProposalCancel')}
                  </Button>
                </span>
              )}
            </span>
          )}
        />
      </div>
    );
  };

  const renderActionExecutionCard = (msg: Message, execution: ActionExecuted, index: number) => (
    <div key={`${msg.id}#exec-${index}`} className="mb-3 mt-2">
      <InlineAlert
        variant="success"
        title={t('chat.actionExecutedTitle')}
        message={(
          <span className="flex flex-col gap-1">
            <span className="font-medium">{execution.summary}</span>
            <span className="text-xs">{t('chat.actionUndoHint', { hint: execution.undoHint })}</span>
            {execution.kind.startsWith('scheduled_task_') ? (
              <span className="mt-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => navigate('/scheduled-tasks')}
                >
                  {t('chat.viewScheduledTasks')}
                </Button>
              </span>
            ) : null}
          </span>
        )}
      />
    </div>
  );

  const renderActionTaskCard = (msg: Message, task: ActionTask, index: number) => (
    <div key={`${msg.id}#task-${index}`} className="mb-3 mt-2">
      <InlineAlert
        variant="info"
        title={t('chat.actionTaskTitle')}
        message={(
          <span className="flex flex-col gap-1">
            <span className="font-medium">{task.summary}</span>
            <span className="text-xs">
              {t('chat.actionTaskStatus', { status: actionTaskStatus[`${msg.id}#${task.taskId}`] ?? t('chat.actionTaskPending') })}
            </span>
          </span>
        )}
      />
    </div>
  );

  const isSessionUnread = (session: { session_id: string; last_active?: string | null }) => {
    if (session.session_id === sessionId || !session.last_active) return false;
    const seenAt = sessionSeenAt[session.session_id];
    if (!seenAt) return true;
    const last = new Date(session.last_active).getTime();
    const seen = new Date(seenAt).getTime();
    return Number.isFinite(last) && (!Number.isFinite(seen) || last > seen);
  };

  const sidebarContent = (
    <>
      <div className="border-b border-subtle px-3 py-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground tracking-tight">
            <svg className="w-4 h-4 flex-shrink-0 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <span className="truncate">{t('chat.historyTitle')}</span>
          </h2>
          <Button variant="ghost" size="sm" onClick={handleStartNewChat} aria-label={t('chat.newChatAria')}>
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
            </svg>
            {t('chat.newChat')}
          </Button>
        </div>
      </div>
      <div className="border-b border-subtle px-3 py-2">
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-text"
            aria-hidden="true"
          />
          <input
            type="search"
            value={sessionSearchInput}
            onChange={(event) => setSessionSearchInput(event.target.value)}
            aria-label={t('chat.searchSessions')}
            placeholder={t('chat.searchSessions')}
            className="h-8 w-full rounded-lg border border-border/60 bg-surface/30 pl-8 pr-8 text-xs text-foreground placeholder:text-muted-text transition-colors focus:border-primary/40 focus:outline-none focus:ring-2 focus:ring-primary/15"
          />
          {sessionSearchInput && (
            <button
              type="button"
              onClick={clearSessionSearch}
              aria-label={t('chat.clearSessionSearch')}
              className="absolute right-1.5 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-md text-muted-text transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={() => navigate('/scheduled-tasks')}
        className="flex items-center gap-2 border-b border-subtle px-3 py-2 text-xs text-secondary-text transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
      >
        <CalendarClock className="h-3.5 w-3.5 flex-shrink-0 text-primary" aria-hidden="true" />
        <span>{t('chat.scheduledTasksShortcut')}</span>
        <ArrowRight className="ml-auto h-3.5 w-3.5 flex-shrink-0 text-muted-text" aria-hidden="true" />
      </button>
      <ScrollArea testId="chat-session-list-scroll" viewportClassName="p-3">
        {sessionsLoading ? (
          <DashboardStateBlock
            loading
            compact
            title={t('chat.sessionsLoading')}
            className="rounded-2xl border border-dashed border-border/50 bg-surface/30"
          />
        ) : sessions.length === 0 ? (
          <DashboardStateBlock
            compact
            title={hasSessionQuery ? t('chat.noSessionMatchesTitle') : t('chat.noSessionsTitle')}
            description={hasSessionQuery ? t('chat.noSessionMatchesDescription') : t('chat.noSessionsDescription')}
            className="rounded-2xl border border-dashed border-border/50 bg-surface/30"
          />
        ) : (
          <div className="space-y-2">
            {sessions.map((s) => {
              const isActive = s.session_id === sessionId;
              const isUnread = isSessionUnread(s);
              const sessionPinned = (s as { pinned?: boolean }).pinned === true;
              const pinLabel = formatUiText(
                t(sessionPinned ? 'chat.unpinSessionAria' : 'chat.pinSessionAria'),
                { title: s.title },
              );
              return (
                <ListItemRow
                  key={s.session_id}
                  wrapperClassName="home-history-item w-full min-w-0 flex-1"
                  buttonClassName={`w-full min-w-0 flex-1 text-left p-2.5 ${
                    isActive ? 'home-history-item-selected' : ''
                  }`}
                  ariaLabel={`切换到对话 ${s.title}`}
                  onClick={() => handleSessionItemClick(s)}
                  pressed={isActive}
                  leading={(
                    <div
                      className={`w-1 h-8 rounded-full flex-shrink-0 ${
                        isActive ? 'bg-primary' : 'bg-subtle'
                      }`}
                      style={isActive ? { boxShadow: '0 0 10px hsl(var(--primary) / 0.4)' } : undefined}
                    />
                  )}
                  title={(
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 truncate text-sm font-semibold text-foreground tracking-tight">
                        {s.title}
                      </span>
                      {sessionPinned && (
                        <Pin
                          data-testid={`session-pinned-indicator-${s.session_id}`}
                          className="h-3 w-3 flex-shrink-0 text-primary"
                          aria-label={t('chat.pinnedLabel')}
                        />
                      )}
                      {isUnread && (
                        <span
                          data-testid={`session-unread-dot-${s.session_id}`}
                          className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-danger shadow-[0_0_8px_hsl(var(--danger)/0.6)]"
                          aria-hidden="true"
                        />
                      )}
                      {isUnread && (
                        <span className="sr-only">{t('chat.unreadUpdate')}</span>
                      )}
                    </span>
                  )}
                  meta={(
                    <>
                      <span className="text-[11px] text-muted-text">
                        {s.message_count} 条对话
                      </span>
                      {s.last_active && (
                        <>
                          <span className="w-1 h-1 rounded-full bg-subtle-hover" />
                          <span className="text-[11px] text-muted-text">
                            {new Date(s.last_active).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })}
                          </span>
                        </>
                      )}
                    </>
                  )}
                  footer={s.match_snippet ? (
                    <p
                      data-testid={`session-match-snippet-${s.session_id}`}
                      className="mt-1.5 line-clamp-2 rounded-md bg-primary/5 px-2 py-1 text-[11px] leading-relaxed text-secondary-text"
                    >
                      {renderSessionMatchSnippet(s.match_snippet, activeSessionQuery)}
                    </p>
                  ) : undefined}
                  extraActions={(
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xsm"
                        className="reveal-on-hover flex h-6 w-6 shrink-0 items-center justify-center p-0"
                        aria-label={pinLabel}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleTogglePinSession({
                            session_id: s.session_id,
                            title: s.title,
                            pinned: sessionPinned,
                          });
                        }}
                      >
                        {sessionPinned
                          ? <PinOff className="h-3.5 w-3.5" aria-hidden="true" />
                          : <Pin className="h-3.5 w-3.5" aria-hidden="true" />}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xsm"
                        className="reveal-on-hover flex h-6 w-6 shrink-0 items-center justify-center p-0"
                        aria-label={formatUiText(t('chat.renameSessionAria'), { title: s.title })}
                        onClick={(e) => {
                          e.stopPropagation();
                          openRenameSession({ id: s.session_id, title: s.title });
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </>
                  )}
                  onDelete={() => setPendingDeleteSession({ id: s.session_id, title: s.title })}
                  deleteAriaLabel={`删除对话 ${s.title}`}
                />
              );
            })}
          </div>
        )}
      </ScrollArea>
    </>
  );

  // 图片查看器转到 90° / 270° 时，视觉上的宽高和布局盒是对调的，布局要跟着换一套。
  const rotated = viewRotation % 180 !== 0;

  const selectedSkillSummary = selectedSkillIds.length > 0
    ? getSkillNames(selectedSkillIds).join('、')
    : t('chat.generalAnalysis');

  const researchProgressPercent = (() => {
    if (!researchProgress) return 8;
    if (researchProgress.phase === 'decompose') return 8;
    if (researchProgress.phase === 'synthesize') return 92;
    if (typeof researchProgress.progress === 'number' && Number.isFinite(researchProgress.progress)) {
      const ratio = Math.max(0, Math.min(1, researchProgress.progress));
      return Math.round(12 + ratio * 78);
    }
    return 30;
  })();
  const researchProgressLabel = (() => {
    if (!researchProgress) return t('chat.deepResearchRunningHint');
    if (researchProgress.phase === 'decompose') return t('chat.deepResearchPhaseDecompose');
    if (researchProgress.phase === 'synthesize') return t('chat.deepResearchPhaseSynthesize');
    if (researchProgress.phase === 'search') {
      if (researchProgress.index && researchProgress.total) {
        return formatUiText(t('chat.deepResearchPhaseSearch'), {
          index: researchProgress.index,
          total: researchProgress.total,
          question: researchProgress.question || '',
        });
      }
      return t('chat.deepResearchPhaseSearchFallback');
    }
    return researchProgress.message || t('chat.deepResearchRunningHint');
  })();

  // 页面级提示统一走全局右上角通道：状态在就弹出，状态清了（或页面卸载）自动撤下。
  // 这些都是持续型状态，不自动消失——带按钮的提示若几秒后自己没了，用户就再也点不到
  // 「去设置」，所以下面只有引导提示和发送结果带 `autoDismissMs`。
  useToastSync('chat-codex-limited', agentStatus?.backend === 'codex_app_server', () => ({
    variant: 'warning',
    title: t('chat.codexLimitedTitle'),
    message: t('chat.codexLimitedMessage'),
    action: (
      <Button variant="action-primary" size="sm" onClick={() => navigate('/settings?category=agent')}>
        {t('chat.codexChangeBackend')}
      </Button>
    ),
  }));
  // 引导提示几秒后自动消失，鼠标悬停或键盘焦点停留在其上时暂停计时。
  useToastSync('chat-intro', introToastVisible, () => ({
    variant: 'info',
    title: t(agentStatus?.backend === 'codex_app_server' ? 'chat.introCodex' : 'chat.introDefault'),
    message: t('chat.introMessage'),
    autoDismissMs: INTRO_TOAST_DURATION_MS,
    onDismiss: dismissIntroToast,
  }));
  useToastSync('chat-error', chatError, (err) => ({ error: err }));
  // 停止要说清楚「为什么还没停」。litellm 后端是协作式取消：正在跑的工具调用不会被中断，
  // 本轮只在它返回后才收尾（实测一次数据源扇出要 90 秒），这段时间里界面既不该报错，
  // 也不该让用户以为卡死了。Codex 后端是真的把进程杀掉，收尾很快，不需要这条说明。
  // 所以这里要求「已经读到后端，且不是 Codex」：后端还没读到时按 Codex 处理——这条说明
  // 只是解释为什么慢，晚几百毫秒再出现没有损失，而先弹一条随即被撤回反而会闪一下。
  useToastSync('chat-stop-waiting', stopping && !!agentStatus && agentStatus.backend !== 'codex_app_server', () => ({
    role: 'status',
    variant: 'info',
    message: t('chat.stopWaitingNotice'),
  }));
  useToastSync('chat-terminal-cancelled', terminalStatus === 'cancelled', () => ({
    role: 'status',
    variant: 'info',
    message: t('chat.analysisStopped'),
  }));
  useToastSync('chat-terminal-timeout', terminalStatus === 'timeout', () => ({
    role: 'status',
    variant: 'warning',
    message: t('chat.analysisTimedOut'),
  }));
  useToastSync('chat-stop-error', stopError, () => ({
    variant: 'warning',
    message: t('chat.stopRequestFailed'),
  }));
  // `agentUnavailableError` 是每次渲染新拼的对象，不能当状态信号——否则提示会被当成
  // 「换了一条新的」反复重弹、用户关不掉。用稳定的 `agentStatus` 表达「确认不可用」。
  useToastSync('chat-agent-unavailable', agentConfirmedUnavailable ? agentStatus : null, () => ({
    error: agentUnavailableError ?? undefined,
    action: (
      <>
        <Button variant="secondary" size="sm" onClick={() => navigate('/settings?category=agent')}>
          {t('chat.openAgentSettings')}
        </Button>
        <Button variant="secondary" size="sm" onClick={() => void loadAgentStatus()}>
          {t('chat.recheckAgentStatus')}
        </Button>
      </>
    ),
  }));
  useToastSync('chat-agent-status-error', agentStatusError, () => ({
    variant: 'warning',
    title: t('chat.statusUnavailableTitle'),
    message: t('chat.statusUnavailableMessage'),
    action: (
      <Button variant="secondary" size="sm" onClick={() => void loadAgentStatus()}>
        {t('chat.recheckAgentStatus')}
      </Button>
    ),
  }));
  useToastSync('chat-follow-up-context-loading', isFollowUpContextLoading, () => ({
    variant: 'info',
    title: t('chat.followUpContextLoadingTitle'),
    message: t('chat.followUpContextLoadingMessage'),
  }));
  useToastSync('chat-compression-save-error', contextCompressionError, (message) => ({
    variant: 'danger',
    title: t('chat.compressionSaveFailedTitle'),
    message,
  }));
  // 发送结果几秒后自动消失；鼠标悬停或键盘焦点停留在其上时暂停计时。
  useToastSync('chat-send-toast', sendToast, (result) => ({
    variant: result.type === 'success' ? 'success' : 'danger',
    title: result.title ?? (result.type === 'success' ? t('chat.sendSuccess') : t('chat.sendFailed')),
    message: result.message,
    autoDismissMs: result.durationMs,
    onDismiss: dismissSendToast,
  }));
  // 删除失败必须说出来：确认框已经关掉、列表里的那条也还在，用户唯一能看到的差别
  // 就是它没消失。只写 console.error 等于把这次失败藏起来。
  useToastSync('chat-delete-error', deleteSessionError, (message) => ({
    variant: 'danger',
    title: t('common.deleteFailed'),
    message,
  }));
  useToastSync('chat-session-action-error', sessionActionError, (message) => ({
    variant: 'danger',
    title: t('chat.sessionActionFailedTitle'),
    message,
  }));

  return (
    <>
    <div
      data-testid="chat-workspace"
      className={cn(
        'flex w-full min-w-0 flex-col overflow-hidden',
        isDock
          ? 'h-full px-2 pb-2'
          : 'h-[calc(100vh-4rem)] px-3 pb-4 sm:h-[calc(100vh-4.5rem)] md:px-4',
      )}
    >
        {/* Top action bar: mobile menu left, external export/send buttons right */}
        {!isDock && (
        <div className="mb-4 flex flex-shrink-0 flex-wrap items-center justify-between gap-2">
          <button
            ref={mobileHistoryButtonRef}
            type="button"
            onClick={() => {
              setMobileSkillPickerOpen(false);
              setSidebarOpen(true);
            }}
            className="lg:hidden p-1.5 -ml-1 rounded-lg hover:bg-hover transition-colors text-secondary-text hover:text-foreground"
            aria-label={t('chat.historyTitle')}
          >
            <svg
              className="w-5 h-5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 6h16M4 12h16M4 18h16"
              />
            </svg>
          </button>
          <div className="ml-auto flex flex-shrink-0 flex-wrap items-center justify-end gap-2">
            <div className="flex flex-shrink-0 flex-wrap items-center justify-end gap-2">
              <Tooltip content={t('chat.deepResearchDescription')}>
                <span className="inline-flex">
                  <Button
                    variant="action-primary"
                    size="sm"
                    disabled={!agentAvailable}
                    onClick={openDeepResearch}
                    aria-label={t('chat.deepResearchAria')}
                  >
                    <Sparkles className="w-4 h-4" aria-hidden="true" />
                    {t('chat.deepResearch')}
                  </Button>
                </span>
              </Tooltip>
              <Tooltip content={t('chat.exportSessionAria')}>
                <span className="inline-flex">
                  <Button
                    variant="action-primary"
                    size="sm"
                    disabled={messages.length === 0}
                    onClick={() => downloadSession(messages)}
                    aria-label={t('chat.exportSessionAria')}
                  >
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
                      />
                    </svg>
                    {t('chat.exportSession')}
                  </Button>
                </span>
              </Tooltip>
              <Tooltip content={t('chat.sendToChannelAria')}>
                <span className="inline-flex">
                  <Button
                    variant="action-primary"
                    size="sm"
                    disabled={sending || messages.length === 0}
                    onClick={async () => {
                      if (sending) return;
                      setSending(true);
                      setSendToast(null);
                      try {
                        const content = formatSessionAsMarkdown(messages);
                        await agentApi.sendChat(content);
                        showSendFeedback({ type: 'success', message: t('chat.sentToChannel') }, 3000);
                      } catch (err) {
                        const parsed = getParsedApiError(err);
                        showSendFeedback({
                          type: 'error',
                          message: parsed.message || t('chat.sendFailed'),
                        }, 5000);
                      } finally {
                        setSending(false);
                      }
                    }}
                    aria-label={t('chat.sendToChannelAria')}
                  >
                    {sending ? (
                      <svg
                        className="w-4 h-4 animate-spin"
                        fill="none"
                        viewBox="0 0 24 24"
                      >
                        <circle
                          className="opacity-25"
                          cx="12"
                          cy="12"
                          r="10"
                          stroke="currentColor"
                          strokeWidth="4"
                        />
                        <path
                          className="opacity-75"
                          fill="currentColor"
                          d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                        />
                      </svg>
                    ) : (
                      <svg
                        className="w-4 h-4"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"
                        />
                      </svg>
                    )}
                    {t('chat.pushToChannel')}
                  </Button>
                </span>
              </Tooltip>
            </div>
          </div>
        </div>
        )}

        {/* Content row: sidebar + main chat */}
        <div className={cn('flex min-h-0 flex-1', isDock ? 'gap-0' : 'gap-4')}>
          {/* Desktop sidebar：768–1023px 宽度下常驻侧栏会把正文挤到 ~460px，
              长回复每行只剩二十来个字；这段宽度改用抽屉，1024px 起才常驻。
              悬浮助手没有历史侧栏，会话切换走整页。 */}
          {!isDock && (
          <div className="hidden w-64 flex-shrink-0 flex-col overflow-hidden rounded-2xl border border-border/50 bg-card lg:flex">
            {sidebarContent}
          </div>
          )}

          {/* Mobile sidebar overlay */}
          {!isDock && sidebarOpen && (
            <div
              className="fixed inset-0 z-40 lg:hidden"
              onClick={() => setSidebarOpen(false)}
            >
              <div className="page-drawer-overlay absolute inset-0" />
              <div
                ref={setMobileSidebarRef}
                role="dialog"
                aria-modal="true"
                aria-label={t('chat.historyTitle')}
                tabIndex={-1}
                className="absolute left-0 top-0 bottom-0 w-72 flex flex-col overflow-hidden border-r border-border/50 bg-card shadow-2xl"
                onClick={(e) => e.stopPropagation()}
              >
                {sidebarContent}
              </div>
            </div>
          )}

          {/* Main chat area */}
          <div className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden">

          <div
            className={cn(
              'relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-border/50 bg-card shadow-soft-card',
              isEmptyView && 'border-border/40 bg-card shadow-none md:overflow-y-auto',
            )}
          >
          {/* Messages */}
          <ScrollArea
            className={cn('relative z-10 flex-1', isEmptyView && 'md:mt-auto md:flex-none')}
            viewportRef={messagesViewportRef}
            onScroll={handleMessagesScroll}
            viewportClassName={cn('space-y-6', isDock ? 'p-3' : 'p-4 md:p-6', isEmptyView && 'md:h-auto')}
            testId="chat-message-scroll"
          >
            {messages.length === 0 && !loading ? (
              sessionMessagesLoading ? (
                <div className="flex h-full items-center justify-center" role="status" aria-live="polite">
                  <div className="h-5 w-5 animate-spin rounded-full border-2 border-cyan/20 border-t-cyan" />
                </div>
              ) : isDock ? (
                // 悬浮面板的空态：整页那套 dashed 卡片在 460px 里会显得空荡，
                // 推荐问题也会散成不齐的几行。这里改成居中的欢迎语 + 单列快捷操作，
                // 与豆包插件助手的首屏一致：先告诉用户「能帮你做什么」，再给可点的入口。
                <div className="flex h-full flex-col items-center justify-center px-2 py-6 text-center">
                  <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-primary to-primary/70 text-white shadow-[0_8px_24px_-6px_hsl(var(--primary)/0.5)] ring-1 ring-white/15">
                    <Sparkles className="h-6 w-6" aria-hidden="true" />
                  </span>
                  <h2 className="mt-4 text-base font-semibold text-foreground">
                    {t('chat.dockEmptyTitle')}
                  </h2>
                  <p className="mt-1.5 max-w-[19rem] text-xs leading-relaxed text-secondary-text">
                    {t('chat.dockEmptyDescription')}
                  </p>
                  <div className="mt-5 flex w-full max-w-[22rem] flex-col gap-2">
                    {DOCK_QUICK_QUESTIONS.map((question) => (
                      <button
                        key={question}
                        type="button"
                        onClick={() => handleSend(question)}
                        disabled={!agentAvailable}
                        className="group flex w-full items-center justify-between gap-3 rounded-xl border border-border/50 bg-surface/30 px-3.5 py-2.5 text-left text-[13px] leading-snug text-secondary-text transition-colors hover:border-primary/30 hover:bg-primary/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <span>{question}</span>
                        <ArrowRight
                          className="h-3.5 w-3.5 flex-shrink-0 text-muted-text transition-transform group-hover:translate-x-0.5 group-hover:text-primary"
                          aria-hidden="true"
                        />
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
              <div className={cn('flex h-full items-center justify-center', isEmptyView && 'md:h-auto')}>
                <EmptyState
                  title={t('chat.startTitle')}
                  description={t(
                    agentStatus?.backend === 'codex_app_server'
                      ? 'chat.emptyDescriptionCodex'
                      : 'chat.emptyDescriptionDefault',
                  )}
                  className="max-w-[52rem] border-0 bg-transparent px-0 py-6 shadow-none xl:max-w-[64rem] 2xl:max-w-[72rem] [&>div:first-child]:text-primary [&>h3]:text-lg"
                  icon={(
                    <svg
                      className="h-8 w-8"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={1.5}
                        d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z"
                      />
                    </svg>
                  )}
                  action={(
                    <div className="w-full space-y-2.5">
                      <div className="px-1 text-left text-xs font-medium text-secondary-text">
                        {t('chat.quickPromptsTitle')}
                      </div>
                      {quickQuestionGroups.map((group) => {
                        const GroupIcon = group.icon;
                        return (
                          <div key={group.id} className="space-y-1.5 text-left">
                            <div className="flex items-center gap-1.5 px-1 text-xs text-muted-text">
                              <GroupIcon className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                              <span>{t(group.labelKey)}</span>
                            </div>
                            <div className="grid gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
                              {group.questions.map((q) => {
                                const questionLabel = getQuickQuestionLabel(q);
                                return (
                                  <button
                                    key={q.label}
                                    type="button"
                                    aria-label={questionLabel}
                                    onClick={() => handleQuickQuestion(q)}
                                    disabled={!agentAvailable}
                                    className="quick-question-btn flex w-full items-center justify-between gap-2 text-left disabled:cursor-not-allowed disabled:opacity-60"
                                  >
                                    <span className="min-w-0 truncate">{questionLabel}</span>
                                    <ArrowRight className="h-3.5 w-3.5 flex-shrink-0 text-muted-text" aria-hidden="true" />
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                />
              </div>
              )
            ) : (
              messages.map((msg, msgIndex) => {
                const skillLabel = getMessageSkillLabel(msg);
                const runtimeMetaParts = msg.role === 'assistant' ? buildRuntimeMetaParts(msg, t) : [];
                const failedReply = isFailedAssistantReply(msg);
                const previousUserMessage = msg.role === 'assistant'
                  ? findPreviousUserMessage(messages, msgIndex)
                  : null;
                const replayableUserMessage = previousUserMessage
                  && (previousUserMessage.content.trim().length > 0
                    || Boolean(getMessageReplayImage(previousUserMessage)));
                const canRegenerate = msg.role === 'assistant'
                  && !failedReply
                  && !msg.research
                  && msgIndex === messages.length - 1
                  && Boolean(replayableUserMessage);
                return (
                <div
                  key={msg.id}
                  data-message-id={msg.id}
                  data-highlighted={highlightedMessageId === msg.id ? 'true' : undefined}
                  className={cn(
                    CHAT_MESSAGE_COLUMN_CLASS,
                    'flex transition-shadow duration-300',
                    msg.role === 'user' ? 'flex-row-reverse' : '',
                    highlightedMessageId === msg.id && 'rounded-xl ring-2 ring-primary/40 ring-offset-4 ring-offset-card',
                  )}
                >
                  {/* 不再渲染头像：一行的两边直接由内容自己交代 —— 用户气泡贴右、
                      AI 回复左侧起排。左右各让出的 48px（32px 头像 + 16px gap）回到正文宽度。
                      AI 回复不是气泡（不收缩到内容宽度、没有内边距），文字与面板内边距对齐。
                      整列对话按视口加宽阅读上限并居中：小屏仍是 52rem，xl 放宽到 64rem、
                      2xl 放宽到 72rem，避免宽屏两侧留下大片空白，同时不会拉出上百字符的长行。
                      用户气泡保持 w-fit + 48rem 上限 + 自己的 chip 内边距。 */}
                  <div
                    className={cn(
                      'group/message min-w-0 overflow-hidden py-3.5 transition-colors',
                      msg.role === 'user'
                        ? 'w-fit max-w-[min(100%,48rem)] px-5 chat-bubble-user'
                        : 'flex-1 chat-message-ai'
                    )}
                  >
                    {msg.role === 'assistant' && (skillLabel || msg.backend || msg.research || msg.proactive) && (
                      <div className="mb-2 flex flex-wrap gap-2">
                        {msg.proactive ? (
                          <Badge
                            variant="warning"
                            className="chat-skill-badge shadow-none"
                            aria-label={t('chat.proactiveBadge')}
                          >
                            <Bell className="w-3 h-3" aria-hidden="true" />
                            {msg.proactive.typeLabel
                              ? `${t('chat.proactiveBadge')} · ${msg.proactive.typeLabel}`
                              : t('chat.proactiveBadge')}
                          </Badge>
                        ) : null}
                        {msg.research ? (
                          <Badge
                            variant="info"
                            className="chat-skill-badge shadow-none"
                            aria-label={t('chat.deepResearchBadge')}
                          >
                            <Sparkles className="w-3 h-3" aria-hidden="true" />
                            {t('chat.deepResearchBadge')}
                          </Badge>
                        ) : null}
                        {skillLabel ? <Badge variant="info" className="chat-skill-badge shadow-none" aria-label={`技能 ${skillLabel}`}>
                          <svg
                            className="w-3 h-3"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M13 10V3L4 14h7v7l9-11h-7z"
                            />
                          </svg>
                          {skillLabel}
                        </Badge> : null}
                        {msg.backend ? (
                          <Badge variant={msg.backend === 'codex_app_server' ? 'warning' : 'history'} size="sm">
                            {t(msg.backend === 'codex_app_server' ? 'chat.codexBackendBadge' : 'chat.defaultBackendBadge')}
                          </Badge>
                        ) : null}
                      </div>
                    )}
                    {msg.role === 'assistant' && runtimeMetaParts.length > 0 && (
                      <p
                        data-testid="chat-runtime-meta"
                        className="mb-2 text-[11px] leading-relaxed text-muted-text/80"
                      >
                        {runtimeMetaParts.join(' · ')}
                      </p>
                    )}
                    {msg.role === 'assistant' && renderThinkingBlock(msg)}
                    {msg.role === 'assistant' &&
                      expandedThinking.has(msg.id) &&
                      msg.thinkingSteps &&
                      renderThinkingDetails(msg.thinkingSteps)}
                    {msg.role === 'assistant' &&
                      msg.actionProposals?.map((proposal, index) =>
                        renderActionProposalCard(msg, proposal, index),
                      )}
                    {msg.role === 'assistant' ? (
                      <>
                      <div className="relative">
                        <div className="chat-message-actions">
                          <button
                            type="button"
                            onClick={() => copyMessageToClipboard(msg.id, msg.content)}
                            className="chat-copy-btn"
                            aria-label={copiedMessages.has(msg.id) ? text.copied : text.copy}
                          >
                            {copiedMessages.has(msg.id) ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                          </button>
                          {/* 悬浮面板里不提供单条导出：整页顶部才有「导出会话」，
                              面板宽度也只够放一个次要操作。 */}
                          {!isDock && (
                            <button
                              type="button"
                              onClick={() => downloadMessageAsMarkdown(msg)}
                              className="chat-copy-btn"
                              aria-label="导出此条消息为 Markdown"
                            >
                              <Download className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                        <div className="chat-prose pr-3 sm:pr-4">
                          <MarkdownBody content={msg.content} />
                        </div>
                      </div>
                      {renderEvidencePanel(msg)}
                      {failedReply && (
                        <div className="mb-2 mt-1 flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              if (previousUserMessage) {
                                handleReplayTurn(msg, previousUserMessage);
                              }
                            }}
                            disabled={!agentAvailable || loading || !replayableUserMessage}
                            aria-label={t('chat.retryLast')}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-surface/30 px-2.5 py-1 text-xs text-secondary-text transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                            {t('common.retry')}
                          </button>
                        </div>
                      )}
                      {canRegenerate && previousUserMessage && (
                        <div className="mb-2 mt-1 flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleReplayTurn(msg, previousUserMessage)}
                            disabled={!agentAvailable || loading || !replayableUserMessage}
                            aria-label={t('chat.regenerateAria')}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-surface/30 px-2.5 py-1 text-xs text-secondary-text transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                            {t('chat.regenerate')}
                          </button>
                        </div>
                      )}
                      {(msg.actionExecutions ?? []).map((execution, index) =>
                        renderActionExecutionCard(msg, execution, index),
                      )}
                      {(msg.actionTasks ?? []).map((task, index) =>
                        renderActionTaskCard(msg, task, index),
                      )}
                      {renderFeedbackBar(msg)}
                      </>
                    ) : (
                      <>
                        {msg.imageDataUrl && (
                          // 图片只在会话内存在（dataUrl 挂在消息上），所以「查看」就是把它放大渲染一遍，
                          // 不涉及任何后端取图。
                          <button
                            type="button"
                            aria-label={t('chat.viewImage')}
                            onClick={() => openImageViewer(msg.imageDataUrl ?? '')}
                            className="mb-2 block cursor-zoom-in rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                          >
                            <img
                              src={msg.imageDataUrl}
                              alt="已发送的图片"
                              className="max-h-40 rounded-lg border border-subtle"
                            />
                          </button>
                        )}
                        {renderUserMessageContent(msg)}
                        <div className="mt-2 flex justify-end">
                          <button
                            type="button"
                            onClick={() => handleEditUserMessage(msg)}
                            disabled={loading}
                            aria-label={t('chat.editMessageAria')}
                            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-text transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <Pencil className="h-3 w-3" aria-hidden="true" />
                            {t('chat.editMessage')}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                </div>
                );
              })
            )}

            {showFollowUpSuggestions && (
              <div
                className={cn(CHAT_MESSAGE_COLUMN_CLASS, 'flex flex-wrap items-center gap-2 pt-1')}
                role="group"
                aria-label={t('chat.followUpTitle')}
                data-testid="chat-follow-up-suggestions"
              >
                {followUpSuggestionKeys.map((key) => {
                  const suggestion = t(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => void handleSend(suggestion)}
                      disabled={!agentAvailable || loading}
                      className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-surface/30 px-3 py-1 text-xs text-secondary-text transition-colors hover:border-primary/30 hover:bg-primary/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {suggestion}
                    </button>
                  );
                })}
              </div>
            )}

            {loading && (
              /* 等待中的占位与 AI 回复同形：没有头像、没有气泡外壳，文字与 AI 回复同一条左边线。 */
              <div className={cn(CHAT_MESSAGE_COLUMN_CLASS, 'py-4')}>
                <div className="flex items-center gap-2.5 text-sm text-secondary-text">
                  <div className="relative w-4 h-4 flex-shrink-0">
                    <div className="absolute inset-0 rounded-full border-2 border-cyan/20" />
                    <div className="absolute inset-0 rounded-full border-2 border-cyan border-t-transparent animate-spin" />
                  </div>
                  <span className="text-secondary-text">
                    {getCurrentStage(progressSteps)}
                  </span>
                </div>
                {/* 流水线要跑几十秒：按阶段实时展示进度与一句结论，
                    用户不必等到最终答复出现才知道分析进行到哪一步。 */}
                {renderLiveProgress()}
              </div>
            )}

            <div ref={messagesEndRef} />
          </ScrollArea>

          {showJumpToBottom && (
            <div className="pointer-events-none absolute bottom-[5.75rem] right-4 z-20 md:bottom-24 md:right-6">
              <button
                type="button"
                className="pointer-events-auto chat-copy-btn shadow-soft-card"
                onClick={() => {
                  requestScrollToBottom('smooth');
                  scrollToBottom('smooth');
                }}
                aria-label="查看最新消息"
              >
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M19 14l-7 7m0 0l-7-7m7 7V3"
                  />
                </svg>
                有新消息
              </button>
            </div>
          )}

          {/* Input area */}
          <div
            className={cn(
              'border-t border-white/6 bg-card relative z-20',
              isDock ? 'p-3' : 'p-4 md:p-6',
              isEmptyView && 'border-t-0 md:mb-auto',
            )}
          >
            <div
              className={cn(CHAT_MESSAGE_COLUMN_CLASS, 'space-y-3')}
              onDrop={handleImageDrop}
              onDragOver={(e) => e.preventDefault()}
            >
              {/* 输入框外壳：上下文压缩、策略和输入行收进同一张卡片，避免输入区上方
                  叠两块独立控件。悬浮助手面板只有 ~400px 宽，这些控件会挤占输入空间，
                  仍只保留给整页形态。 */}
              <div className="rounded-2xl border border-border/50 bg-card p-2 shadow-sm transition-[border-color,box-shadow] focus-within:border-primary/40 focus-within:ring-2 focus-within:ring-primary/15">
              {!isDock && (
              <div className="flex flex-wrap items-center gap-2 px-1 pb-1.5">
                <label
                  className={cn(
                    'inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs transition-colors',
                    contextCompressionLoaded && !contextCompressionSaving
                      ? 'cursor-pointer text-secondary-text hover:bg-hover hover:text-foreground'
                      : 'cursor-not-allowed text-muted-text',
                  )}
                >
                  <input
                    type="checkbox"
                    checked={contextCompressionEnabled}
                    disabled={!contextCompressionLoaded || contextCompressionSaving}
                    onChange={(event) => void updateContextCompressionEnabled(event.target.checked)}
                    className="chat-skill-checkbox"
                  />
                  <span className="font-medium">{t('chat.contextCompression')}</span>
                  <Tooltip content={t('chat.contextCompressionGlobalHint')}>
                    <span className="inline-flex items-center rounded-md border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary">
                      {t('chat.contextCompressionGlobal')}
                    </span>
                  </Tooltip>
                  <span className="text-[11px] text-muted-text">
                    {contextCompressionSaving
                      ? t('chat.compressionSaving')
                      : contextCompressionEnabled
                        ? t('chat.compressionEnabled')
                        : t('chat.compressionDisabled')}
                  </span>
                </label>
                <button
                  type="button"
                  onClick={() => setMemoryDialogOpen(true)}
                  data-testid="chat-memory-button"
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs text-secondary-text transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                >
                  <Brain className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="font-medium">{t('chat.memoryButton')}</span>
                </button>
              {skills.length > 0 && (
                <div ref={skillPickerContainerRef} className="relative min-w-0 flex-1 sm:max-w-sm">
                  {/* 13 个策略勾选项全展开时会铺成 2–3 行，所有宽度统一收进这个「策略 ▾」
                      折叠控件；面板浮在输入框上方，打开时消息区高度不变。 */}
                  <button
                    type="button"
                    className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-white/6 bg-surface/25 px-2.5 text-left text-xs text-foreground transition-colors hover:border-white/12 hover:bg-surface/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                    aria-label={mobileSkillPickerOpen ? '收起策略选择' : '展开策略选择'}
                    aria-expanded={mobileSkillPickerOpen}
                    aria-controls="chat-skill-picker-panel"
                    onClick={() => setMobileSkillPickerOpen((open) => !open)}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <SlidersHorizontal className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
                      <span className="flex-shrink-0 font-medium">{t('chat.strategy')}</span>
                      <span className="truncate text-[11px] text-muted-text">{selectedSkillSummary}</span>
                    </span>
                    <ChevronDown
                      className={cn(
                        'h-3.5 w-3.5 flex-shrink-0 text-muted-text transition-transform',
                        mobileSkillPickerOpen ? 'rotate-180' : '',
                      )}
                      aria-hidden="true"
                    />
                  </button>
                  <div
                    ref={skillPickerLayerRef}
                    id="chat-skill-picker-panel"
                    data-testid="chat-skill-picker-panel"
                    data-esc-layer={mobileSkillPickerOpen ? 'true' : undefined}
                    className={cn(
                      mobileSkillPickerOpen ? 'flex' : 'hidden',
                      'absolute bottom-full left-auto right-0 z-30 mb-2 w-[min(30rem,calc(100vw-3rem))] max-h-[min(16rem,var(--skill-picker-max-h,50vh))] flex-wrap items-start gap-x-5 gap-y-2 overflow-y-auto rounded-xl border border-border/60 bg-card px-3 py-2 shadow-soft-card',
                    )}
                  >
                    <span className="text-xs text-muted-text font-medium uppercase tracking-wider flex-shrink-0 mt-1">
                      策略
                    </span>
                    <label className="flex items-center gap-1.5 text-sm cursor-pointer group mt-0.5">
                      <input
                        type="checkbox"
                        name="general-analysis"
                        value=""
                        checked={selectedSkillIds.length === 0}
                        onChange={() => setSelectedSkillIds([])}
                        className="chat-skill-checkbox"
                      />
                      <span
                        className={`transition-colors text-sm ${selectedSkillIds.length === 0 ? 'text-foreground font-medium' : 'text-secondary-text group-hover:text-foreground'}`}
                      >
                        {t('chat.generalAnalysis')}
                      </span>
                    </label>
                    {skills.map((s) => {
                      const checked = selectedSkillIdSet.has(s.id);
                      const disabled = !checked && skillLimitReached;
                      return (
                        <label
                          key={s.id}
                          className={`flex items-center gap-1.5 cursor-pointer group relative mt-0.5 ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}
                          onMouseEnter={() => setShowSkillDesc(s.id)}
                          onMouseLeave={() => setShowSkillDesc(null)}
                        >
                          <input
                            type="checkbox"
                            name="skills"
                            value={s.id}
                            checked={checked}
                            disabled={disabled}
                            onChange={() => toggleSkillSelection(s.id)}
                            className="chat-skill-checkbox"
                          />
                          <span
                            className={`transition-colors text-sm ${checked ? 'text-foreground font-medium' : 'text-secondary-text group-hover:text-foreground'}`}
                          >
                            {s.name}
                          </span>
                          {showSkillDesc === s.id && s.description && (
                            <div className="skill-desc-tooltip">
                              <p className="skill-title">{s.name}</p>
                              <p>{s.description}</p>
                            </div>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
              </div>
              )}

              {editingUserMessageId && (
                <div className="flex items-center gap-2 px-1 pb-1.5" data-testid="chat-editing-message">
                  <div className="inline-flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-primary/25 bg-primary/10 px-2.5 py-1 text-xs">
                    <Pencil className="h-3 w-3 flex-shrink-0 text-primary" aria-hidden="true" />
                    <span className="flex-shrink-0 font-medium text-primary">{t('chat.editingMessage')}</span>
                    <span className="min-w-0 truncate text-secondary-text">{t('chat.editingMessageHint')}</span>
                  </div>
                  <button
                    type="button"
                    onClick={handleCancelEditMessage}
                    aria-label={t('chat.cancelEditMessage')}
                    className="chat-composer-icon-btn flex-shrink-0 rounded-full"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}

              {queuedMessage && (
                <div className="flex items-center gap-2 px-1 pb-1.5" data-testid="chat-queued-message">
                  <div className="inline-flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-primary/25 bg-primary/10 px-2.5 py-1 text-xs">
                    <span className="flex-shrink-0 font-medium text-primary">{t('chat.queuedMessage')}</span>
                    <span className="min-w-0 truncate text-foreground">
                      {queuedMessage.message || t('chat.pendingImageAlt')}
                    </span>
                    {queuedMessage.image && (
                      <span className="flex-shrink-0 text-[11px] text-muted-text">{t('chat.queuedImage')}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={handleCancelQueuedMessage}
                    aria-label={t('chat.cancelQueued')}
                    className="chat-composer-icon-btn flex-shrink-0 rounded-full"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}

              {pendingImage && (
                <div className="relative w-fit">
                  <img
                    src={pendingImage.dataUrl}
                    alt={t('chat.pendingImageAlt')}
                    className="h-16 w-16 rounded object-cover border border-white/10"
                  />
                  <button
                    type="button"
                    aria-label={t('chat.removeImage')}
                    onClick={() => setPendingImage(null)}
                    className="chat-composer-icon-btn absolute -right-2 -top-2 rounded-full"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}

              {readingImage && (
                <div role="status" className="text-xs text-secondary-text">
                  {t('chat.readingImage')}
                </div>
              )}

              <div className="flex items-end gap-2 px-1 pb-0.5">
                <textarea
                  ref={inputTextareaRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onPaste={(e) => {
                    const files = e.clipboardData?.files;
                    const f = files?.[0];
                    if (f) {
                      // preventDefault 必须留在这个分支里：粘贴纯文字时不能拦，否则文字进不去。
                      e.preventDefault();
                      handleImageFile(f, (files?.length ?? 1) - 1);
                    }
                  }}
                  // 悬浮面板只有 ~400px 宽，整页的长示例会折成三行把输入框撑高。
                  placeholder={isDock ? t('chat.inputPlaceholderDock') : t('chat.inputPlaceholder')}
                  disabled={!agentAvailable}
                  rows={1}
                  className="flex-1 min-h-[44px] max-h-[200px] w-full resize-none rounded-xl border-0 bg-transparent px-3 py-2.5 text-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                  onInput={resizeInputTextarea}
                />
                {loading ? (
                  <div className="flex flex-shrink-0 items-center gap-2">
                    {Boolean(input.trim() || pendingImage) && (
                      <Tooltip content={t('chat.queueSendHint')}>
                        <button
                          type="button"
                          onClick={handleQueueMessage}
                          disabled={stopping || !agentAvailable}
                          aria-label={t('chat.queueSend')}
                          className="inline-flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full border border-border/70 bg-card text-secondary-text transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <ArrowUp className="h-5 w-5" aria-hidden="true" />
                        </button>
                      </Tooltip>
                    )}
                    <button
                      type="button"
                      onClick={handleStopAnalysis}
                      disabled={stopping}
                      aria-label={stopping ? t('chat.stoppingAnalysis') : t('chat.stopAnalysis')}
                      className="inline-flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full border border-danger/40 bg-danger/10 text-danger transition-colors hover:bg-danger/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/50 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {stopping ? (
                        <span
                          className="h-4 w-4 animate-spin rounded-full border-2 border-danger/30 border-t-danger"
                          aria-hidden="true"
                        />
                      ) : (
                        <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleSend()}
                    disabled={(!input.trim() && !pendingImage) || loading || !agentAvailable}
                    aria-label={t('chat.send')}
                    className="inline-flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-primary text-white shadow-[0_6px_16px_-4px_hsl(var(--primary)/0.45)] transition-[background-color,transform] hover:bg-primary/90 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70 focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:pointer-events-none disabled:opacity-40"
                  >
                    <ArrowUp className="h-5 w-5" aria-hidden="true" />
                  </button>
                )}
              </div>
              </div>

              {activeStockCode && (
                <div className="flex flex-wrap items-center gap-2 px-1">
                  <span className="text-xs text-muted-text font-mono">{activeStockCode}</span>
                  {watchlistLoadFailed ? (
                    // 读不到自选列表时既不能断言「不在自选里」，也不该让用户在这个未知状态上增删。
                    <>
                      <Button variant="secondary" size="xsm" disabled className="text-[11px]">
                        自选状态未知
                      </Button>
                      <Button
                        variant="ghost"
                        size="xsm"
                        onClick={() => void loadWatchlist()}
                        className="text-[11px]"
                      >
                        重新加载自选
                      </Button>
                      <span className="text-[11px] text-secondary-text">
                        自选列表加载失败，无法判断该股票是否已加入。
                      </span>
                    </>
                  ) : (
                    <Button
                      variant="secondary"
                      size="xsm"
                      isLoading={isWatchlistActioning}
                      onClick={() => void handleToggleWatchlist(activeStockCode)}
                      className="text-[11px]"
                    >
                      {stockInWatchlist(activeStockCode) ? '从自选删除' : '加入自选'}
                    </Button>
                  )}
                  {watchlistMessage && (
                    <span className="text-[11px] text-secondary-text animate-in fade-in">{watchlistMessage}</span>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
        </div>
      </div>
    </div>
    {/* 点开已发送的图：Esc / 点背景 / 关闭按钮三种关法都复用 Dialog 现成的实现。 */}
    <Dialog
      isOpen={viewImage !== null}
      onClose={() => setViewImage(null)}
      title={t('chat.imagePreviewTitle')}
      ariaLabel={t('chat.imagePreviewTitle')}
      widthClassName="sm:max-w-3xl"
    >
      {viewImage && (
        <div className="flex flex-col items-center gap-4">
          {/* zoom 是布局缩放而不是 transform: scale，所以放大后这个 overflow-auto 容器
              真的能滚，滚动条就充当平移；旋转只做视觉变换。 */}
          <div
            className={cn(
              'w-full overflow-auto',
              // 转过 90° 后图片是绕着自身中心转的，视觉上会超出未旋转的布局盒（transform 又
              // 不算进滚动区，超出去的部分滚不到），所以转起来时改用定高容器 + safe center：
              // 装得下就居中，装不下退回顶部对齐，保证被裁的永远是能被滚到的那一侧。
              rotated
                ? 'flex h-[65vh] items-center-safe justify-center-safe'
                : 'max-h-[65vh]',
            )}
          >
            <img
              src={viewImage}
              alt="已发送的图片"
              style={{ zoom: viewZoom, transform: `rotate(${viewRotation}deg)` }}
              className={cn(
                'w-auto rounded-lg',
                rotated ? 'max-h-[65vh] max-w-[65vh]' : 'mx-auto block max-h-[65vh]',
              )}
            />
          </div>
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              aria-label={t('chat.zoomOut')}
              disabled={viewZoom <= IMAGE_VIEWER_ZOOM_MIN}
              onClick={() =>
                setViewZoom((prev) => Math.max(IMAGE_VIEWER_ZOOM_MIN, Number((prev - IMAGE_VIEWER_ZOOM_STEP).toFixed(2))))
              }
              className={IMAGE_VIEWER_BUTTON_CLASS}
            >
              <ZoomOut aria-hidden="true" className="h-4 w-4" />
            </button>
            <span className="w-12 text-center text-xs tabular-nums text-secondary-text">
              {Math.round(viewZoom * 100)}%
            </span>
            <button
              type="button"
              aria-label={t('chat.zoomIn')}
              disabled={viewZoom >= IMAGE_VIEWER_ZOOM_MAX}
              onClick={() =>
                setViewZoom((prev) => Math.min(IMAGE_VIEWER_ZOOM_MAX, Number((prev + IMAGE_VIEWER_ZOOM_STEP).toFixed(2))))
              }
              className={IMAGE_VIEWER_BUTTON_CLASS}
            >
              <ZoomIn aria-hidden="true" className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label={t('chat.rotateLeft')}
              onClick={() => setViewRotation((prev) => (prev + 270) % 360)}
              className={IMAGE_VIEWER_BUTTON_CLASS}
            >
              <RotateCcw aria-hidden="true" className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label={t('chat.rotateRight')}
              onClick={() => setViewRotation((prev) => (prev + 90) % 360)}
              className={IMAGE_VIEWER_BUTTON_CLASS}
            >
              <RotateCw aria-hidden="true" className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                setViewZoom(1);
                setViewRotation(0);
              }}
              className={IMAGE_VIEWER_BUTTON_CLASS}
            >
              {t('chat.resetViewer')}
            </button>
          </div>
        </div>
      )}
    </Dialog>
    {/* 删除历史对话不可逆，所以点删除按钮只发起确认；确认框里点名是哪条会话，
        避免列表里两条标题相近时删错。 */}
    <ConfirmDialog
      isOpen={pendingDeleteSession !== null}
      title={t('chat.deleteSessionTitle')}
      message={
        pendingDeleteSession
          ? formatUiText(t('chat.deleteSessionMessage'), { title: pendingDeleteSession.title })
          : ''
      }
      confirmText={t('common.delete')}
      cancelText={t('common.cancel')}
      isDanger
      onConfirm={confirmDeleteSession}
      onCancel={() => setPendingDeleteSession(null)}
    />
    <Dialog
      isOpen={researchOpen}
      onClose={closeDeepResearch}
      title={t('chat.deepResearchTitle')}
      ariaLabel={t('chat.deepResearchTitle')}
      widthClassName="sm:max-w-2xl"
    >
      <div className="space-y-4">
        <p className="text-xs leading-relaxed text-secondary-text">
          {t('chat.deepResearchDescription')}
        </p>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void handleRunResearch();
          }}
        >
          <div className="space-y-1.5">
            <label
              htmlFor="chat-deep-research-question"
              className="block text-xs font-medium text-secondary-text"
            >
              {t('chat.deepResearchQuestionLabel')}
            </label>
            <textarea
              id="chat-deep-research-question"
              value={researchQuestion}
              onChange={(event) => setResearchQuestion(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void handleRunResearch();
                }
              }}
              placeholder={t('chat.deepResearchQuestionPlaceholder')}
              disabled={researchLoading}
              rows={3}
              className="w-full resize-y rounded-xl border border-border/60 bg-surface/30 px-3 py-2 text-sm text-foreground placeholder:text-muted-text focus:border-primary/40 focus:outline-none focus:ring-2 focus:ring-primary/15 disabled:opacity-60"
            />
          </div>
          <div className="space-y-1.5">
            <label
              htmlFor="chat-deep-research-stock"
              className="block text-xs font-medium text-secondary-text"
            >
              {t('chat.deepResearchStockLabel')}
            </label>
            <input
              id="chat-deep-research-stock"
              type="text"
              value={researchStockCode}
              onChange={(event) => setResearchStockCode(event.target.value)}
              placeholder={t('chat.deepResearchStockPlaceholder')}
              disabled={researchLoading}
              className="h-10 w-full rounded-xl border border-border/60 bg-surface/30 px-3 text-sm text-foreground placeholder:text-muted-text focus:border-primary/40 focus:outline-none focus:ring-2 focus:ring-primary/15 disabled:opacity-60"
            />
          </div>
          {researchError && (
            <InlineAlert variant="danger" message={researchError} />
          )}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={closeDeepResearch}
            >
              {t('chat.deepResearchClose')}
            </Button>
            {researchLoading && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={researchCancelling}
                onClick={() => void handleCancelResearch()}
              >
                {researchCancelling ? t('chat.deepResearchCancelling') : t('chat.deepResearchStop')}
              </Button>
            )}
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={!researchQuestion.trim() || researchLoading}
              isLoading={researchLoading}
              loadingText={t('chat.deepResearchRunning')}
            >
              {t('chat.deepResearchSubmit')}
            </Button>
          </div>
        </form>
        {researchLoading && (
          <div
            role="status"
            aria-live="polite"
            data-testid="deep-research-progress"
            className="space-y-2 rounded-xl border border-border/60 bg-surface/30 px-3 py-2.5 text-xs text-secondary-text"
          >
            <div className="flex items-start gap-2">
              <span
                className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 animate-spin rounded-full border-2 border-primary/25 border-t-primary"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1 space-y-1.5">
                <p className="leading-relaxed text-secondary-text">{researchProgressLabel}</p>
                <div
                  className="h-1.5 overflow-hidden rounded-full bg-surface-hover"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={researchProgressPercent}
                >
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-500"
                    style={{ width: `${researchProgressPercent}%` }}
                  />
                </div>
              </div>
            </div>
          </div>
        )}
        {researchResult?.cancelled && (
          <div
            role="status"
            className="rounded-xl border border-border/60 bg-surface/30 px-3 py-2 text-xs text-secondary-text"
          >
            {t('chat.deepResearchCancelled')}
          </div>
        )}
        {researchResult?.success && (
          <section
            aria-label={t('chat.deepResearchResultTitle')}
            className="space-y-3 rounded-xl border border-border/60 bg-surface/30 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  {t('chat.deepResearchResultTitle')}
                </h3>
                <span className="text-[11px] text-muted-text">
                  {formatUiText(t('chat.deepResearchTokens'), { tokens: researchResult.token_usage })}
                </span>
                {researchResult.session_id ? (
                  <span className="text-[11px] text-muted-text">
                    {t('chat.deepResearchSaved')}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => void copyMessageToClipboard('deep-research-result', researchResult.content)}
                className="inline-flex items-center gap-1 rounded-lg border border-border/60 bg-card/60 px-2 py-1 text-[11px] text-secondary-text transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
              >
                {copiedMessages.has('deep-research-result') ? (
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {copiedMessages.has('deep-research-result')
                  ? t('chat.deepResearchCopied')
                  : t('chat.deepResearchCopy')}
              </button>
            </div>
            <div className="chat-prose max-h-[42vh] overflow-y-auto pr-1">
              <MarkdownBody content={researchResult.content} />
            </div>
            {researchResult.sources.length > 0 && (
              <div className="space-y-1 border-t border-border/50 pt-3">
                <p className="text-xs font-medium text-secondary-text">
                  {t('chat.deepResearchSourcesTitle')}
                </p>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-text">
                  {researchResult.sources.map((source, index) => (
                    <li key={`${index}-${source}`}>{source}</li>
                  ))}
                </ul>
              </div>
            )}
            {researchResult.session_id && researchResult.session_id === sessionId && (
              <div className="flex justify-end border-t border-border/50 pt-3">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={handleContinueResearch}
                >
                  {t('chat.deepResearchContinue')}
                </Button>
              </div>
            )}
          </section>
        )}
      </div>
    </Dialog>
    <Dialog
      isOpen={pendingRenameSession !== null}
      onClose={closeRenameSession}
      title={t('chat.renameSessionTitle')}
      ariaLabel={t('chat.renameSessionTitle')}
      widthClassName="sm:max-w-md"
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void handleConfirmRenameSession();
        }}
      >
        <div className="space-y-1.5">
          <label
            htmlFor="chat-rename-session-input"
            className="block text-xs font-medium text-secondary-text"
          >
            {t('chat.renameSessionLabel')}
          </label>
          <input
            id="chat-rename-session-input"
            type="text"
            value={renameInput}
            onChange={(event) => setRenameInput(event.target.value)}
            placeholder={t('chat.renameSessionPlaceholder')}
            disabled={renameSaving}
            className="h-10 w-full rounded-xl border border-border/60 bg-surface/30 px-3 text-sm text-foreground placeholder:text-muted-text focus:border-primary/40 focus:outline-none focus:ring-2 focus:ring-primary/15 disabled:opacity-60"
          />
          <p className="text-[11px] text-muted-text">{t('chat.renameSessionHint')}</p>
        </div>
        {renameError && (
          <InlineAlert variant="danger" message={renameError} />
        )}
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={closeRenameSession}
            disabled={renameSaving}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            isLoading={renameSaving}
            loadingText={t('chat.renameSessionSaving')}
          >
            {t('chat.renameSessionSave')}
          </Button>
        </div>
      </form>
    </Dialog>
    <AgentMemoryDialog isOpen={memoryDialogOpen} onClose={() => setMemoryDialogOpen(false)} />
    </>
  );
};

export default ChatPage;
