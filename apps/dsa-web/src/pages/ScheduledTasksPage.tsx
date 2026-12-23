import type React from 'react';
import { useCallback, useEffect, useState } from 'react';
import { Clock, History, Pencil, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { getParsedApiError, type ParsedApiError } from '../api/error';
import { scheduledTasksApi } from '../api/scheduledTasks';
import {
  ApiErrorAlert,
  AppPage,
  Button,
  ConfirmDialog,
  Dialog,
  Loading,
  Select,
} from '../components/common';
import { useUiLanguage } from '../contexts/UiLanguageContext';
import { SCHEDULED_TASKS_TEXT } from '../locales/featureText';
import type {
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskRun,
  ScheduledTaskScheduleMode,
  ScheduledTaskType,
} from '../types/scheduledTasks';
import { cn } from '../utils/cn';

const TYPE_OPTIONS: ScheduledTaskType[] = [
  'agent_task',
  'paper_auto_trade',
  'stock_analysis',
  'market_review',
  'screening',
  'data_refresh',
  'backtest',
  'agent_prompt',
  'monitor_plan',
];

const STATUS_TONE: Record<string, string> = {
  scheduled: 'text-secondary-text',
  submitted: 'text-primary',
  success: 'text-success',
  degraded: 'text-warning',
  failed: 'text-danger',
  skipped: 'text-muted-text',
  missed: 'text-warning',
  running: 'text-cyan',
};

type CycleUnit = 'minute' | 'hour' | 'day';
type AgentTemplate = 'custom' | 'paper_review' | 'reminder_digest';
type AgentAutonomy = 'advisory' | 'auto_paper';
type MonitorTargetScope = 'single_symbol' | 'watchlist' | 'portfolio_holdings';
type MonitorMatchMode = 'any' | 'all';
const MONITOR_CONDITIONS_EXAMPLE = '[{"alert_type":"price_cross","parameters":{"direction":"below","price":180}}]';

type FormState = {
  name: string;
  taskType: ScheduledTaskType;
  scheduleMode: ScheduledTaskScheduleMode;
  cycleValue: string;
  cycleUnit: CycleUnit;
  timeOfDay: string;
  weekdays: number[];
  tradingDayOnly: boolean;
  enabled: boolean;
  stocksText: string;
  analysisMode: 'standard' | 'quick';
  quickNotify: boolean;
  reportType: 'brief' | 'detailed';
  forceRefresh: boolean;
  region: 'cn' | 'hk' | 'us';
  notify: boolean;
  inbox: boolean;
  strategy: string;
  market: 'cn' | 'hk' | 'us';
  maxResults: string;
  lookbackDays: string;
  code: string;
  limit: string;
  prompt: string;
  template: AgentTemplate;
  autonomy: AgentAutonomy;
  timeoutSeconds: string;
  maxSteps: string;
  monitorDescription: string;
  monitorTargetScope: MonitorTargetScope;
  monitorTarget: string;
  monitorConditionsJson: string;
  monitorMatchMode: MonitorMatchMode;
  monitorCooldownMinutes: string;
};

const DEFAULT_FORM: FormState = {
  name: '',
  taskType: 'agent_task',
  scheduleMode: 'interval',
  cycleValue: '1',
  cycleUnit: 'hour',
  timeOfDay: '08:30',
  weekdays: [0, 1, 2, 3, 4],
  tradingDayOnly: true,
  enabled: true,
  stocksText: '',
  analysisMode: 'standard',
  quickNotify: false,
  reportType: 'detailed',
  forceRefresh: false,
  region: 'cn',
  notify: false,
  inbox: true,
  strategy: 'capital_heat',
  market: 'cn',
  maxResults: '20',
  lookbackDays: '7',
  code: '',
  limit: '200',
  prompt: '',
  template: 'reminder_digest',
  autonomy: 'advisory',
  timeoutSeconds: '180',
  maxSteps: '10',
  monitorDescription: '',
  monitorTargetScope: 'single_symbol',
  monitorTarget: '',
  monitorConditionsJson: MONITOR_CONDITIONS_EXAMPLE,
  monitorMatchMode: 'any',
  monitorCooldownMinutes: '240',
};

function cycleForTask(task: ScheduledTask): Pick<FormState, 'cycleValue' | 'cycleUnit'> {
  const minutes = task.intervalMinutes ?? 60;
  if (minutes > 0 && minutes % 1440 === 0) {
    return { cycleValue: String(minutes / 1440), cycleUnit: 'day' };
  }
  if (minutes > 0 && minutes % 60 === 0) {
    return { cycleValue: String(minutes / 60), cycleUnit: 'hour' };
  }
  return { cycleValue: String(Math.max(1, minutes)), cycleUnit: 'minute' };
}

function buildForm(task?: ScheduledTask): FormState {
  if (!task) return { ...DEFAULT_FORM };
  const payload = task.payload || {};
  const asText = (value: unknown) => (Array.isArray(value) ? value.join(', ') : String(value ?? ''));
  const template = (['custom', 'paper_review', 'reminder_digest'].includes(String(payload.template))
    ? payload.template
    : 'custom') as AgentTemplate;
  const cycle = cycleForTask(task);
  return {
    name: task.name,
    taskType: task.taskType,
    scheduleMode: task.scheduleMode === 'interval' ? 'interval' : 'fixed',
    cycleValue: cycle.cycleValue,
    cycleUnit: cycle.cycleUnit,
    timeOfDay: task.timeOfDay || '08:30',
    weekdays: task.weekdays?.length ? task.weekdays : [0, 1, 2, 3, 4],
    tradingDayOnly: task.tradingDayOnly,
    enabled: task.enabled,
    stocksText: asText(payload.stocks),
    analysisMode: payload.mode === 'quick' ? 'quick' : 'standard',
    quickNotify: Boolean(payload.notify),
    reportType: (payload.report_type === 'brief' ? 'brief' : 'detailed'),
    forceRefresh: Boolean(payload.force_refresh),
    region: (['cn', 'hk', 'us'].includes(String(payload.region)) ? payload.region : 'cn') as FormState['region'],
    notify: Boolean(payload.notify),
    inbox: payload.inbox === undefined ? true : Boolean(payload.inbox),
    strategy: String(payload.strategy || 'capital_heat'),
    market: (['cn', 'hk', 'us'].includes(String(payload.market)) ? payload.market : 'cn') as FormState['market'],
    maxResults: String(payload.max_results ?? 20),
    lookbackDays: String(payload.lookback_days ?? 7),
    code: String(payload.code ?? ''),
    limit: String(payload.limit ?? 200),
    prompt: String(payload.prompt ?? ''),
    template,
    autonomy: payload.autonomy === 'auto_paper' ? 'auto_paper' : 'advisory',
    timeoutSeconds: String(payload.timeout_seconds ?? 180),
    maxSteps: String(payload.max_steps ?? 10),
    monitorDescription: String(payload.description ?? ''),
    monitorTargetScope: (['single_symbol', 'watchlist', 'portfolio_holdings'].includes(String(payload.target_scope))
      ? payload.target_scope
      : 'single_symbol') as MonitorTargetScope,
    monitorTarget: String(payload.target ?? ''),
    monitorConditionsJson: JSON.stringify(Array.isArray(payload.conditions) ? payload.conditions : [], null, 2),
    monitorMatchMode: payload.match_mode === 'all' ? 'all' : 'any',
    monitorCooldownMinutes: String(payload.cooldown_minutes ?? 240),
  };
}

function parseMonitorConditions(raw: string): { conditions: unknown[] | null; error: boolean } {
  try {
    const parsed: unknown = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) return { conditions: null, error: true };
    return { conditions: parsed, error: false };
  } catch {
    return { conditions: null, error: true };
  }
}

function buildPayload(form: FormState): Record<string, unknown> {
  if (form.taskType === 'monitor_plan') {
    const parsed = parseMonitorConditions(form.monitorConditionsJson);
    return {
      description: form.monitorDescription.trim(),
      target_scope: form.monitorTargetScope,
      target: form.monitorTarget.trim(),
      conditions: parsed.conditions ?? [],
      match_mode: form.monitorMatchMode,
      cooldown_minutes: Number(form.monitorCooldownMinutes) || 240,
      inbox: form.inbox,
      notify: form.notify,
    };
  }
  if (form.taskType === 'agent_task') {
    return {
      template: form.template,
      prompt: form.prompt.trim(),
      autonomy: form.template === 'paper_review' ? form.autonomy : 'advisory',
      lookback_days: Number(form.lookbackDays) || 7,
      notify: form.notify,
      inbox: form.inbox,
      timeout_seconds: Number(form.timeoutSeconds) || 180,
      max_steps: Number(form.maxSteps) || 10,
    };
  }
  if (form.taskType === 'stock_analysis') {
    return {
      stocks: form.stocksText.split(/[\s,，;；]+/).map((code) => code.trim()).filter(Boolean),
      report_type: form.reportType,
      force_refresh: form.forceRefresh,
      mode: form.analysisMode,
      notify: form.analysisMode === 'quick' ? form.quickNotify : false,
    };
  }
  if (form.taskType === 'market_review') {
    return { region: form.region, notify: form.notify };
  }
  if (form.taskType === 'screening' || form.taskType === 'data_refresh') {
    return {
      strategy: form.strategy.trim() || 'capital_heat',
      market: form.market,
      max_results: Number(form.maxResults) || 20,
    };
  }
  if (form.taskType === 'paper_auto_trade') {
    return { lookback_days: Number(form.lookbackDays) || 7 };
  }
  if (form.taskType === 'backtest') {
    return {
      code: form.code.trim().toUpperCase() || null,
      force: form.forceRefresh,
      limit: Number(form.limit) || 200,
    };
  }
  return {
    prompt: form.prompt.trim(),
    notify: form.notify,
    timeout_seconds: Number(form.timeoutSeconds) || 180,
    max_steps: Number(form.maxSteps) || 10,
  };
}

function formatDateTime(value: string | null, language: 'zh' | 'en'): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

const ScheduledTasksPage: React.FC = () => {
  const { language } = useUiLanguage();
  const text = SCHEDULED_TASKS_TEXT[language];
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ParsedApiError | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<ScheduledTask | null>(null);
  const [form, setForm] = useState<FormState>(DEFAULT_FORM);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<ScheduledTask | null>(null);
  const [busyTask, setBusyTask] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [historyTask, setHistoryTask] = useState<ScheduledTask | null>(null);
  const [historyRuns, setHistoryRuns] = useState<ScheduledTaskRun[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyRefreshing, setHistoryRefreshing] = useState(false);
  const [historyError, setHistoryError] = useState<ParsedApiError | null>(null);

  useEffect(() => {
    document.title = text.documentTitle;
  }, [text.documentTitle]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const taskItems = await scheduledTasksApi.list();
      setTasks(taskItems);
      setError(null);
    } catch (loadError) {
      setError(getParsedApiError(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const typeLabel = (type: ScheduledTaskType): string => {
    if (type === 'agent_task') return text.typeAgentTask;
    if (type === 'stock_analysis') return text.typeStockAnalysis;
    if (type === 'market_review') return text.typeMarketReview;
    if (type === 'screening') return text.typeScreening;
    if (type === 'data_refresh') return text.typeDataRefresh;
    if (type === 'paper_auto_trade') return text.typePaperAutoTrade;
    if (type === 'backtest') return text.typeBacktest;
    if (type === 'monitor_plan') return text.typeMonitorPlan;
    return text.typeAgentPrompt;
  };

  const monitorScopeLabel = (scope: MonitorTargetScope): string => {
    if (scope === 'watchlist') return text.monitorScopeWatchlist;
    if (scope === 'portfolio_holdings') return text.monitorScopePortfolio;
    return text.monitorScopeSingle;
  };

  const monitorPlanSummary = (task: ScheduledTask): string => {
    const payload = task.payload || {};
    const scope = (['single_symbol', 'watchlist', 'portfolio_holdings'].includes(String(payload.target_scope))
      ? payload.target_scope
      : 'single_symbol') as MonitorTargetScope;
    const target = scope === 'single_symbol' ? String(payload.target || '').trim() : '';
    const scopeText = target ? `${monitorScopeLabel(scope)} ${target}` : monitorScopeLabel(scope);
    const conditionCount = Array.isArray(payload.conditions) ? payload.conditions.length : 0;
    return text.monitorPlanSummary
      .replace('{scope}', scopeText)
      .replace('{count}', String(conditionCount));
  };

  const templateLabel = (template: AgentTemplate): string => {
    if (template === 'paper_review') return text.templatePaperReview;
    if (template === 'reminder_digest') return text.templateReminderDigest;
    return text.templateCustom;
  };

  const statusLabel = (status: string): string => {
    const map: Record<string, string> = {
      scheduled: text.statusScheduled,
      submitted: text.statusSubmitted,
      success: text.statusSuccess,
      degraded: text.statusDegraded,
      failed: text.statusFailed,
      skipped: text.statusSkipped,
      missed: text.statusMissed,
      running: text.statusRunning,
    };
    return map[status] ?? status;
  };

  const cycleLabel = (task: ScheduledTask): string => {
    if (task.scheduleMode === 'interval') {
      const minutes = task.intervalMinutes ?? 0;
      if (minutes > 0 && minutes % 1440 === 0) {
        return text.cycleEvery.replace('{value}', String(minutes / 1440)).replace('{unit}', text.unitDay);
      }
      if (minutes > 0 && minutes % 60 === 0) {
        return text.cycleEvery.replace('{value}', String(minutes / 60)).replace('{unit}', text.unitHour);
      }
      return text.cycleEvery.replace('{value}', String(minutes)).replace('{unit}', text.unitMinute);
    }
    const days = task.weekdays?.length ? task.weekdays : [];
    if (days.length === 7) {
      return `${text.everyDay} ${task.timeOfDay}`;
    }
    const separator = language === 'en' ? ', ' : '、';
    const names = days.map((day) => {
      const label = text.weekdays[day] ?? '';
      return language === 'zh' && label ? `周${label}` : label;
    }).filter(Boolean).join(separator);
    return `${names || text.everyDay} ${task.timeOfDay}`;
  };

  const openCreate = () => {
    setEditing(null);
    setForm({ ...DEFAULT_FORM });
    setNotice('');
    setDialogOpen(true);
  };

  const openEdit = (task: ScheduledTask) => {
    setEditing(task);
    setForm(buildForm(task));
    setNotice('');
    setDialogOpen(true);
  };

  const save = async () => {
    const input: ScheduledTaskInput = {
      name: form.name.trim(),
      taskType: form.taskType,
      payload: buildPayload(form),
      weekdays: form.weekdays,
      timeOfDay: form.timeOfDay,
      scheduleMode: form.scheduleMode,
      intervalMinutes: form.scheduleMode === 'interval'
        ? Math.round(Number(form.cycleValue) * (form.cycleUnit === 'day' ? 1440 : form.cycleUnit === 'hour' ? 60 : 1))
        : null,
      enabled: form.enabled,
      tradingDayOnly: form.tradingDayOnly,
    };
    if (!input.name) {
      setNotice(language === 'en' ? 'Task name is required' : '任务名称不能为空');
      return;
    }
    if (form.scheduleMode === 'interval') {
      const interval = Number(input.intervalMinutes);
      if (!Number.isFinite(interval) || interval < 1 || interval > 43200) {
        setNotice(language === 'en' ? 'Cycle must be between 1 minute and 30 days' : '循环周期需在 1 分钟到 30 天之间');
        return;
      }
    } else if (!form.weekdays.length) {
      setNotice(language === 'en' ? 'Select at least one weekday' : '请至少选择一个重复日');
      return;
    }
    if (
      (input.taskType === 'agent_prompt' || (input.taskType === 'agent_task' && form.template === 'custom'))
      && String(input.payload.prompt || '').trim().length < 5
    ) {
      setNotice(language === 'en' ? 'Prompt must be at least 5 characters' : '助手指令至少 5 个字符');
      return;
    }
    if (input.taskType === 'monitor_plan') {
      if (form.monitorTargetScope === 'single_symbol' && !form.monitorTarget.trim()) {
        setNotice(text.monitorTargetRequired);
        return;
      }
      const parsed = parseMonitorConditions(form.monitorConditionsJson);
      if (parsed.error || !parsed.conditions || parsed.conditions.length === 0) {
        setNotice(text.monitorConditionsInvalid);
        return;
      }
      const cooldown = Number(form.monitorCooldownMinutes);
      if (!Number.isFinite(cooldown) || cooldown < 1 || cooldown > 10080) {
        setNotice(text.monitorCooldownHint);
        return;
      }
      if (!form.inbox && !form.notify) {
        setNotice(text.monitorRequiredHint);
        return;
      }
      input.payload = buildPayload(form);
    }
    setSaving(true);
    try {
      if (editing) await scheduledTasksApi.update(editing.id, input);
      else await scheduledTasksApi.create(input);
      setDialogOpen(false);
      await load();
    } catch (saveError) {
      setError(getParsedApiError(saveError));
    } finally {
      setSaving(false);
    }
  };

  const toggleTask = async (task: ScheduledTask) => {
    setBusyTask(task.id);
    try {
      await scheduledTasksApi.setEnabled(task.id, !task.enabled);
      await load();
    } catch (toggleError) {
      setError(getParsedApiError(toggleError));
    } finally {
      setBusyTask(null);
    }
  };

  const runTask = async (task: ScheduledTask) => {
    setBusyTask(task.id);
    try {
      await scheduledTasksApi.runNow(task.id);
      setNotice(text.runSubmitted);
      window.setTimeout(() => void load(), 1200);
    } catch (runError) {
      setError(getParsedApiError(runError));
    } finally {
      setBusyTask(null);
    }
  };

  const loadRunHistory = useCallback(async (task: ScheduledTask, background = false) => {
    if (background) setHistoryRefreshing(true);
    else setHistoryLoading(true);
    try {
      const runs = await scheduledTasksApi.runs(task.id, 50);
      setHistoryRuns(runs);
      setHistoryError(null);
    } catch (historyLoadError) {
      setHistoryError(getParsedApiError(historyLoadError));
    } finally {
      setHistoryLoading(false);
      setHistoryRefreshing(false);
    }
  }, []);

  const openRunHistory = (task: ScheduledTask) => {
    setHistoryTask(task);
    setHistoryRuns([]);
    setHistoryError(null);
    void loadRunHistory(task);
  };

  useEffect(() => {
    if (!historyTask) return undefined;
    const hasRunning = historyRuns.some((run) => run.status === 'running');
    if (!hasRunning) return undefined;
    const timer = window.setInterval(() => {
      void loadRunHistory(historyTask, true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [historyTask, historyRuns, loadRunHistory]);

  const confirmDelete = async () => {
    if (!deleting) return;
    setBusyTask(deleting.id);
    try {
      await scheduledTasksApi.remove(deleting.id);
      setDeleting(null);
      await load();
    } catch (deleteError) {
      setError(getParsedApiError(deleteError));
    } finally {
      setBusyTask(null);
    }
  };

  const updateForm = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const cycleUnitOptions = [
    { value: 'minute' as const, label: text.unitMinute },
    { value: 'hour' as const, label: text.unitHour },
    { value: 'day' as const, label: text.unitDay },
  ];
  const agentTemplateOptions = (['reminder_digest', 'paper_review', 'custom'] as AgentTemplate[]).map(
    (value) => ({ value, label: templateLabel(value) }),
  );

  return (
    <AppPage className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-3xl text-sm text-secondary-text">{text.description}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="primary" onClick={openCreate}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {text.newTask}
          </Button>
        </div>
      </div>

      {notice ? (
        <p className="rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">{notice}</p>
      ) : null}
      {error ? <ApiErrorAlert error={error} onDismiss={() => setError(null)} /> : null}

      {!loading && tasks.length === 0 ? (
        <div className="glass-card !border-transparent flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between md:p-5">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-foreground">{text.noTasks}</p>
            <p className="mt-1 text-xs leading-6 text-secondary-text">{text.noTasksHint}</p>
          </div>
          <Button type="button" variant="primary" size="sm" onClick={openCreate}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {text.newTask}
          </Button>
        </div>
      ) : null}

      {tasks.length > 0 ? (
        <section className="glass-card !border-transparent p-4 md:p-5">
          <div className="mb-4 flex items-center gap-2">
            <Clock className="h-4 w-4 text-primary" aria-hidden="true" />
            <h2 className="text-base font-semibold text-foreground">{text.taskList}</h2>
            <span className="text-sm text-secondary-text">{tasks.length}</span>
          </div>
          <div className="space-y-2">
            {tasks.map((task) => (
              <article
                key={task.id}
                data-testid={`scheduled-task-${task.id}`}
                className={cn(
                  'rounded-xl border border-border/50 bg-card/40 p-3',
                  !task.enabled && 'opacity-75',
                )}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="truncate text-sm font-semibold text-foreground">{task.name}</h3>
                      <span className="rounded-full border border-border/60 px-1.5 py-0.5 text-[10px] text-secondary-text">
                        {typeLabel(task.taskType)}
                      </span>
                      <span className="rounded-full border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
                        {cycleLabel(task)}
                      </span>
                      <span className={cn('text-[10px]', task.enabled ? 'text-success' : 'text-muted-text')}>
                        {task.enabled ? text.enabled : text.disabled}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-secondary-text">
                      <span>
                        {text.nextRun}: {task.enabled && task.nextRunAt
                          ? formatDateTime(task.nextRunAt, language)
                          : text.noNextRun}
                      </span>
                      <span>
                        {text.lastRun}: {task.lastRunAt
                          ? formatDateTime(task.lastRunAt, language)
                          : text.neverRun}
                      </span>
                      {task.lastStatus ? (
                        <span className={STATUS_TONE[task.lastStatus] ?? 'text-secondary-text'}>
                          {statusLabel(task.lastStatus)}
                        </span>
                      ) : null}
                    </div>
                    {task.taskType === 'monitor_plan' ? (
                      <p className="mt-1.5 text-[11px] leading-relaxed text-secondary-text">
                        {monitorPlanSummary(task)}
                        {task.payload?.description ? ` · ${String(task.payload.description)}` : ''}
                      </p>
                    ) : null}
                    {task.lastMessage ? (
                      <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-muted-text">
                        {task.lastMessage}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={!task.enabled}
                      onClick={() => void runTask(task)}
                      isLoading={busyTask === task.id}
                    >
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                      {text.runNow}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => openRunHistory(task)}
                    >
                      <History className="h-3.5 w-3.5" aria-hidden="true" />
                      {text.history}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => void toggleTask(task)}
                      disabled={busyTask === task.id}
                    >
                      {task.enabled ? text.disable : text.enable}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={text.edit}
                      onClick={() => openEdit(task)}
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={text.delete}
                      onClick={() => setDeleting(task)}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-danger" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      <Dialog
        isOpen={dialogOpen}
        onClose={() => setDialogOpen(false)}
        title={editing ? text.editTask : text.newTask}
        ariaLabel={editing ? text.editTask : text.newTask}
        eyebrow={text.calendar}
        widthClassName="sm:max-w-2xl"
      >
        <div className="space-y-4">
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-foreground">{text.name}</span>
            <input
              value={form.name}
              onChange={(event) => updateForm('name', event.target.value)}
              placeholder={text.taskNamePlaceholder}
              className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Select
              label={text.type}
              value={form.taskType}
              options={TYPE_OPTIONS.map((type) => ({ value: type, label: typeLabel(type) }))}
              onChange={(value) => {
                const next = value as ScheduledTaskType;
                setForm((current) => ({
                  ...current,
                  taskType: next,
                  ...(next === 'monitor_plan' ? { notify: true, inbox: true } : {}),
                }));
              }}
            />
            <Select
              label={text.scheduleMode}
              value={form.scheduleMode}
              options={[
                { value: 'interval', label: text.scheduleInterval },
                { value: 'fixed', label: text.scheduleFixed },
              ]}
              onChange={(value) => updateForm('scheduleMode', value as ScheduledTaskScheduleMode)}
            />
          </div>

          {form.scheduleMode === 'interval' ? (
            <div className="space-y-2">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  <span className="mb-1 block font-medium text-foreground">{text.intervalValue}</span>
                  <input
                    type="number"
                    min={1}
                    max={43200}
                    value={form.cycleValue}
                    onChange={(event) => updateForm('cycleValue', event.target.value)}
                    className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                  />
                </label>
                <Select
                  label={text.intervalUnit}
                  value={form.cycleUnit}
                  options={cycleUnitOptions}
                  onChange={(value) => updateForm('cycleUnit', value as CycleUnit)}
                />
              </div>
              <p className="text-[11px] leading-relaxed text-muted-text">{text.intervalHint}</p>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  <span className="mb-1 block font-medium text-foreground">{text.time}</span>
                  <input
                    type="time"
                    value={form.timeOfDay}
                    onChange={(event) => updateForm('timeOfDay', event.target.value)}
                    className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                  />
                  <span className="mt-1 block text-[11px] text-muted-text">{text.timeHint}</span>
                </label>
              </div>
              <div>
                <span className="mb-1.5 block text-sm font-medium text-foreground">{text.repeat}</span>
                <div className="flex flex-wrap gap-1.5">
                  {text.weekdays.map((label, index) => {
                    const active = form.weekdays.includes(index);
                    return (
                      <button
                        key={label}
                        type="button"
                        aria-pressed={active}
                        onClick={() => updateForm(
                          'weekdays',
                          active
                            ? form.weekdays.filter((day) => day !== index)
                            : [...form.weekdays, index].sort((a, b) => a - b),
                        )}
                        className={cn(
                          'h-8 min-w-9 rounded-lg border px-2 text-xs transition-colors',
                          active
                            ? 'border-primary/30 bg-primary/15 text-primary'
                            : 'border-border/60 text-secondary-text hover:bg-hover',
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          <label className="flex items-center gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              checked={form.tradingDayOnly}
              onChange={(event) => updateForm('tradingDayOnly', event.target.checked)}
            />
            {text.tradingDayOnly}
          </label>

          {form.taskType === 'agent_task' ? (
            <div className="space-y-3">
              <Select
                label={text.template}
                value={form.template}
                options={agentTemplateOptions}
                onChange={(value) => updateForm('template', value as AgentTemplate)}
              />
              {form.template === 'paper_review' ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Select
                    label={text.autonomy}
                    value={form.autonomy}
                    options={[
                      { value: 'advisory', label: text.autonomyAdvisory },
                      { value: 'auto_paper', label: text.autonomyAutoPaper },
                    ]}
                    onChange={(value) => updateForm('autonomy', value as AgentAutonomy)}
                  />
                  <label className="block text-sm">
                    <span className="mb-1 block font-medium text-foreground">{text.lookbackDays}</span>
                    <input
                      type="number"
                      min={1}
                      max={365}
                      value={form.lookbackDays}
                      onChange={(event) => updateForm('lookbackDays', event.target.value)}
                      className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                    />
                  </label>
                </div>
              ) : null}
              {form.template === 'paper_review' ? (
                <p className="text-[11px] leading-relaxed text-muted-text">{text.autonomyHint}</p>
              ) : null}
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-foreground">{text.prompt}</span>
                <textarea
                  value={form.prompt}
                  onChange={(event) => updateForm('prompt', event.target.value)}
                  placeholder={form.template === 'custom' ? text.promptHint : text.agentPromptExtraHint}
                  rows={3}
                  className="w-full rounded-lg border border-border/60 bg-background/50 px-3 py-2 text-sm text-foreground"
                />
                <span className="mt-1 block text-[11px] text-muted-text">
                  {form.template === 'custom' ? text.agentPromptHint : text.templateHint}
                </span>
              </label>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  <span className="mb-1 block font-medium text-foreground">{text.timeoutSeconds}</span>
                  <input
                    type="number"
                    min={10}
                    max={1800}
                    value={form.timeoutSeconds}
                    onChange={(event) => updateForm('timeoutSeconds', event.target.value)}
                    className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                  />
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block font-medium text-foreground">{text.maxSteps}</span>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    value={form.maxSteps}
                    onChange={(event) => updateForm('maxSteps', event.target.value)}
                    className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                  />
                </label>
                <p className="text-[11px] leading-relaxed text-muted-text sm:col-span-2">{text.budgetHint}</p>
              </div>
              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input
                    type="checkbox"
                    checked={form.inbox}
                    onChange={(event) => updateForm('inbox', event.target.checked)}
                  />
                  {text.inbox}
                </label>
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input
                    type="checkbox"
                    checked={form.notify}
                    onChange={(event) => updateForm('notify', event.target.checked)}
                  />
                  {text.notify}
                </label>
              </div>
            </div>
          ) : null}

          {form.taskType === 'monitor_plan' ? (
            <div className="space-y-3">
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-foreground">{text.monitorDescription}</span>
                <input
                  value={form.monitorDescription}
                  onChange={(event) => updateForm('monitorDescription', event.target.value)}
                  placeholder={text.monitorDescription}
                  className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                />
              </label>
              <Select
                label={text.monitorTargetScope}
                value={form.monitorTargetScope}
                options={[
                  { value: 'single_symbol', label: text.monitorScopeSingle },
                  { value: 'watchlist', label: text.monitorScopeWatchlist },
                  { value: 'portfolio_holdings', label: text.monitorScopePortfolio },
                ]}
                onChange={(value) => updateForm('monitorTargetScope', value as MonitorTargetScope)}
              />
              {form.monitorTargetScope !== 'watchlist' ? (
                <label className="block text-sm">
                  <span className="mb-1 block font-medium text-foreground">{text.monitorTarget}</span>
                  <input
                    value={form.monitorTarget}
                    onChange={(event) => updateForm('monitorTarget', event.target.value)}
                    placeholder={form.monitorTargetScope === 'single_symbol' ? '600519 / AAPL / HK00700' : 'all'}
                    className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                  />
                  <span className="mt-1 block text-[11px] text-muted-text">{text.monitorTargetHint}</span>
                </label>
              ) : null}
              <Select
                label={text.monitorMatchMode}
                value={form.monitorMatchMode}
                options={[
                  { value: 'any', label: text.monitorMatchAny },
                  { value: 'all', label: text.monitorMatchAll },
                ]}
                onChange={(value) => updateForm('monitorMatchMode', value as MonitorMatchMode)}
              />
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-foreground">{text.monitorConditions}</span>
                <textarea
                  value={form.monitorConditionsJson}
                  onChange={(event) => updateForm('monitorConditionsJson', event.target.value)}
                  placeholder={text.monitorConditionsExample}
                  rows={5}
                  className="w-full rounded-lg border border-border/60 bg-background/50 px-3 py-2 font-mono text-xs text-foreground"
                />
                <span className="mt-1 block text-[11px] text-muted-text">{text.monitorConditionsHint}</span>
              </label>
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-foreground">{text.monitorCooldown}</span>
                <input
                  type="number"
                  min={1}
                  max={10080}
                  value={form.monitorCooldownMinutes}
                  onChange={(event) => updateForm('monitorCooldownMinutes', event.target.value)}
                  className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                />
                <span className="mt-1 block text-[11px] text-muted-text">{text.monitorCooldownHint}</span>
              </label>
              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input
                    type="checkbox"
                    checked={form.inbox}
                    onChange={(event) => updateForm('inbox', event.target.checked)}
                  />
                  {text.inbox}
                </label>
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input
                    type="checkbox"
                    checked={form.notify}
                    onChange={(event) => updateForm('notify', event.target.checked)}
                  />
                  {text.notify}
                </label>
              </div>
            </div>
          ) : null}

          {form.taskType === 'stock_analysis' ? (
            <div className="space-y-3">
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-foreground">{text.stocks}</span>
                <textarea
                  value={form.stocksText}
                  onChange={(event) => updateForm('stocksText', event.target.value)}
                  placeholder="600519, AAPL, hk00700"
                  rows={2}
                  className="w-full rounded-lg border border-border/60 bg-background/50 px-3 py-2 text-sm text-foreground"
                />
                <span className="mt-1 block text-[11px] text-muted-text">{text.stocksHint}</span>
              </label>
              <Select
                label={text.mode}
                value={form.analysisMode}
                options={[
                  { value: 'standard', label: text.modeStandard },
                  { value: 'quick', label: text.modeQuick },
                ]}
                onChange={(value) => updateForm('analysisMode', value as FormState['analysisMode'])}
              />
              {form.analysisMode === 'quick' ? (
                <div className="space-y-2">
                  <p className="text-[11px] text-muted-text">{text.quickHint}</p>
                  <label className="flex items-center gap-2 text-sm text-foreground">
                    <input
                      type="checkbox"
                      checked={form.quickNotify}
                      onChange={(event) => updateForm('quickNotify', event.target.checked)}
                    />
                    {text.notify}
                  </label>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Select
                    label={text.reportType}
                    value={form.reportType}
                    options={[
                      { value: 'brief', label: text.brief },
                      { value: 'detailed', label: text.detailed },
                    ]}
                    onChange={(value) => updateForm('reportType', value as FormState['reportType'])}
                  />
                  <label className="flex items-center gap-2 pt-6 text-sm text-foreground">
                    <input
                      type="checkbox"
                      checked={form.forceRefresh}
                      onChange={(event) => updateForm('forceRefresh', event.target.checked)}
                    />
                    {text.forceRefresh}
                  </label>
                </div>
              )}
            </div>
          ) : null}

          {form.taskType === 'market_review' ? (
            <div className="space-y-3">
              <Select
                label={text.region}
                value={form.region}
                options={[
                  { value: 'cn', label: 'A 股' },
                  { value: 'hk', label: '港股' },
                  { value: 'us', label: '美股' },
                ]}
                onChange={(value) => updateForm('region', value as FormState['region'])}
              />
              <label className="flex items-center gap-2 text-sm text-foreground">
                <input type="checkbox" checked={form.notify} onChange={(event) => updateForm('notify', event.target.checked)} />
                {text.notify}
              </label>
            </div>
          ) : null}

          {form.taskType === 'screening' || form.taskType === 'data_refresh' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="block text-sm sm:col-span-1">
                <span className="mb-1 block font-medium text-foreground">{text.strategy}</span>
                <input
                  value={form.strategy}
                  onChange={(event) => updateForm('strategy', event.target.value)}
                  className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                />
              </label>
              <Select
                label={text.market}
                value={form.market}
                options={[
                  { value: 'cn', label: 'A 股' },
                  { value: 'hk', label: '港股' },
                  { value: 'us', label: '美股' },
                ]}
                onChange={(value) => updateForm('market', value as FormState['market'])}
              />
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-foreground">{text.maxResults}</span>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={form.maxResults}
                  onChange={(event) => updateForm('maxResults', event.target.value)}
                  className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                />
              </label>
              {form.taskType === 'data_refresh' ? (
                <p className="text-xs leading-relaxed text-muted-text sm:col-span-3">
                  {text.dataRefreshHint}
                </p>
              ) : null}
            </div>
          ) : null}

          {form.taskType === 'paper_auto_trade' ? (
            <label className="block max-w-xs text-sm">
              <span className="mb-1 block font-medium text-foreground">{text.lookbackDays}</span>
              <input
                type="number"
                min={1}
                max={365}
                value={form.lookbackDays}
                onChange={(event) => updateForm('lookbackDays', event.target.value)}
                className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
              />
              <span className="mt-1 block text-[11px] text-muted-text">{text.lookbackDaysHint}</span>
            </label>
          ) : null}

          {form.taskType === 'backtest' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-foreground">{text.stocks}</span>
                <input
                  value={form.code}
                  onChange={(event) => updateForm('code', event.target.value)}
                  placeholder="600519"
                  className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                />
              </label>
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-foreground">Limit</span>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  value={form.limit}
                  onChange={(event) => updateForm('limit', event.target.value)}
                  className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                />
              </label>
              <label className="flex items-center gap-2 text-sm text-foreground sm:col-span-2">
                <input
                  type="checkbox"
                  checked={form.forceRefresh}
                  onChange={(event) => updateForm('forceRefresh', event.target.checked)}
                />
                {text.forceRefresh}
              </label>
            </div>
          ) : null}

          {form.taskType === 'agent_prompt' ? (
            <div className="space-y-3">
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-foreground">{text.prompt}</span>
                <textarea
                  value={form.prompt}
                  onChange={(event) => updateForm('prompt', event.target.value)}
                  placeholder={text.promptHint}
                  rows={4}
                  className="w-full rounded-lg border border-border/60 bg-background/50 px-3 py-2 text-sm text-foreground"
                />
              </label>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  <span className="mb-1 block font-medium text-foreground">{text.timeoutSeconds}</span>
                  <input
                    type="number"
                    min={10}
                    max={1800}
                    value={form.timeoutSeconds}
                    onChange={(event) => updateForm('timeoutSeconds', event.target.value)}
                    className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                  />
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block font-medium text-foreground">{text.maxSteps}</span>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    value={form.maxSteps}
                    onChange={(event) => updateForm('maxSteps', event.target.value)}
                    className="h-10 w-full rounded-lg border border-border/60 bg-background/50 px-3 text-sm text-foreground"
                  />
                </label>
                <p className="text-[11px] leading-relaxed text-muted-text sm:col-span-2">{text.budgetHint}</p>
              </div>
              <label className="flex items-center gap-2 text-sm text-foreground">
                <input type="checkbox" checked={form.notify} onChange={(event) => updateForm('notify', event.target.checked)} />
                {text.notify}
              </label>
            </div>
          ) : null}

          <div className="flex justify-end gap-2 border-t border-border/50 pt-4">
            <Button type="button" variant="secondary" onClick={() => setDialogOpen(false)}>{text.cancel}</Button>
            <Button type="button" variant="primary" isLoading={saving} loadingText={text.saving} onClick={() => void save()}>
              {editing ? text.save : text.create}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        isOpen={Boolean(historyTask)}
        onClose={() => setHistoryTask(null)}
        title={historyTask ? text.historyTitle.replace('{name}', historyTask.name) : text.history}
        ariaLabel={text.history}
        widthClassName="sm:max-w-3xl"
      >
        <div className="space-y-3">
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={historyLoading || historyRefreshing || !historyTask}
              onClick={() => historyTask && void loadRunHistory(historyTask)}
            >
              <RefreshCw className={cn('h-3.5 w-3.5', historyRefreshing && 'animate-spin')} aria-hidden="true" />
              {text.historyRefresh}
            </Button>
          </div>
          {historyError ? <ApiErrorAlert error={historyError} onDismiss={() => setHistoryError(null)} /> : null}
          {historyLoading && historyRuns.length === 0 ? (
            <p className="py-6 text-center text-sm text-secondary-text">{text.historyLoading}</p>
          ) : historyRuns.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-text">{text.historyEmpty}</p>
          ) : (
            <ul className="space-y-2">
              {historyRuns.map((run) => {
                const started = run.createdAt ? new Date(run.createdAt).getTime() : NaN;
                const finished = run.finishedAt ? new Date(run.finishedAt).getTime() : NaN;
                const elapsedMs = Number.isFinite(started) && Number.isFinite(finished)
                  ? Math.max(0, finished - started)
                  : null;
                const durationText = elapsedMs !== null
                  ? (elapsedMs >= 1000 ? `${(elapsedMs / 1000).toFixed(1)}s` : `${elapsedMs}ms`)
                  : (typeof run.summary?.durationMs === 'number'
                    ? (run.summary.durationMs >= 1000
                      ? `${(run.summary.durationMs / 1000).toFixed(1)}s`
                      : `${run.summary.durationMs}ms`)
                    : null);
                const budgetTimeout = run.summary?.budget?.timeoutSeconds ?? run.summary?.timeoutSeconds;
                const budgetSteps = run.summary?.budget?.maxSteps ?? run.summary?.maxSteps;
                const triggerLabel = run.triggerSource === 'schedule' ? text.triggerSchedule : text.triggerManual;
                const monitorPlan = run.summary?.monitorPlan;
                const monitorIssueCount = monitorPlan
                  ? (monitorPlan.skipped ?? 0)
                    + (monitorPlan.degraded ?? 0)
                    + (monitorPlan.failed ?? 0)
                    + (monitorPlan.timeouts ?? 0)
                    + (monitorPlan.overflow ?? 0)
                  : 0;
                return (
                  <li
                    key={run.id}
                    className="rounded-xl border border-border/50 bg-card/40 p-3"
                    data-testid={`scheduled-task-run-${run.id}`}
                  >
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className={cn('font-medium', STATUS_TONE[run.status] ?? 'text-secondary-text')}>
                        {statusLabel(run.status)}
                      </span>
                      <span className="rounded-full border border-border/60 px-1.5 py-0.5 text-[10px] text-secondary-text">
                        {triggerLabel}
                      </span>
                      {durationText ? (
                        <span className="text-[11px] text-muted-text">{text.historyDuration} {durationText}</span>
                      ) : null}
                      <span className="ml-auto text-[11px] text-muted-text">
                        {text.historyStarted}: {formatDateTime(run.createdAt, language)}
                        {run.finishedAt ? ` · ${text.historyFinished}: ${formatDateTime(run.finishedAt, language)}` : ''}
                      </span>
                    </div>
                    {run.message ? (
                      <p className="mt-2 whitespace-pre-wrap break-words text-xs leading-relaxed text-secondary-text">
                        {run.message}
                      </p>
                    ) : (
                      <p className="mt-2 text-xs text-muted-text">{text.historyNoDetail}</p>
                    )}
                    <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-text">
                      {typeof budgetTimeout === 'number' || typeof budgetSteps === 'number' ? (
                        <span>
                          {text.historyBudget
                            .replace('{timeout}', String(budgetTimeout ?? '—'))
                            .replace('{steps}', String(budgetSteps ?? '—'))}
                        </span>
                      ) : null}
                      {monitorPlan ? (
                        <span>
                          {text.historyMonitorSummary
                            .replace('{evaluated}', String(monitorPlan.evaluated ?? 0))
                            .replace('{triggered}', String(monitorPlan.triggered ?? 0))
                            .replace('{suppressed}', String(monitorPlan.suppressed ?? 0))}
                        </span>
                      ) : null}
                      {monitorPlan && monitorIssueCount > 0 ? (
                        <span className="text-warning">
                          {text.historyMonitorIssues
                            .replace('{skipped}', String(monitorPlan.skipped ?? 0))
                            .replace('{degraded}', String(monitorPlan.degraded ?? 0))
                            .replace('{failed}', String(monitorPlan.failed ?? 0))
                            .replace('{timeouts}', String(monitorPlan.timeouts ?? 0))}
                        </span>
                      ) : null}
                      {monitorPlan && (monitorPlan.overflow ?? 0) > 0 ? (
                        <span className="text-warning">
                          {text.historyMonitorOverflow.replace(
                            '{count}',
                            String(monitorPlan.overflow ?? 0),
                          )}
                        </span>
                      ) : null}
                      {typeof run.summary?.toolCalls === 'number' ? (
                        <span>{text.historyTools.replace('{count}', String(run.summary.toolCalls))}</span>
                      ) : null}
                      {typeof run.summary?.totalTokens === 'number' && run.summary.totalTokens > 0 ? (
                        <span>{text.historyTokens.replace('{count}', String(run.summary.totalTokens))}</span>
                      ) : null}
                      {run.taskQueueId ? (
                        <span>{text.historyQueueId.replace('{id}', run.taskQueueId)}</span>
                      ) : null}
                    </div>
                    {Array.isArray(run.summary?.tools) && run.summary.tools.length > 0 ? (
                      <p className="mt-1 break-all text-[11px] text-muted-text">
                        {run.summary.tools.join(' · ')}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Dialog>

      <ConfirmDialog
        isOpen={Boolean(deleting)}
        title={text.delete}
        message={deleting ? text.confirmDelete.replace('{name}', deleting.name) : ''}
        confirmText={text.delete}
        cancelText={text.cancel}
        isDanger
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleting(null)}
      />

      {loading && tasks.length === 0 ? <Loading label={text.loading} /> : null}
    </AppPage>
  );
};

export default ScheduledTasksPage;
