export type ScheduledTaskType =
  | 'stock_analysis'
  | 'market_review'
  | 'screening'
  | 'data_refresh'
  | 'paper_auto_trade'
  | 'backtest'
  | 'agent_prompt'
  | 'agent_task';

export type ScheduledTaskScheduleMode = 'fixed' | 'interval';

export type ScheduledTaskRunStatus =
  | 'submitted'
  | 'success'
  | 'failed'
  | 'skipped'
  | 'missed'
  | 'scheduled'
  | 'running';

export interface ScheduledTask {
  id: number;
  name: string;
  taskType: ScheduledTaskType;
  payload: Record<string, unknown>;
  weekdays: number[];
  timeOfDay: string;
  scheduleMode: ScheduledTaskScheduleMode;
  intervalMinutes: number | null;
  nextRunAt: string | null;
  enabled: boolean;
  tradingDayOnly: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastMessage: string | null;
}

export interface ScheduledTaskOccurrence {
  task: ScheduledTask;
  scheduledFor: string;
  status: ScheduledTaskRunStatus;
  message?: string | null;
}

export interface ScheduledTaskCalendar {
  start: string;
  end: string;
  generatedAt: string;
  occurrences: ScheduledTaskOccurrence[];
}

export interface ScheduledTaskRunSummary {
  taskType?: string;
  timeoutSeconds?: number;
  maxSteps?: number;
  budget?: {
    timeoutSeconds?: number;
    maxSteps?: number;
  };
  model?: string;
  provider?: string;
  backend?: string;
  errorCode?: string;
  totalSteps?: number;
  totalTokens?: number;
  toolCalls?: number;
  tools?: string[];
  inboxMessageId?: number;
  durationMs?: number;
  error?: string;
  [key: string]: unknown;
}

export interface ScheduledTaskRun {
  id: number;
  taskId: number;
  triggerSource: string;
  status: string;
  message: string | null;
  scheduledFor: string | null;
  createdAt: string | null;
  finishedAt: string | null;
  taskQueueId?: string | null;
  summary?: ScheduledTaskRunSummary | null;
}

export interface ScheduledTaskInput {
  name: string;
  taskType: ScheduledTaskType;
  payload: Record<string, unknown>;
  weekdays: number[];
  timeOfDay: string;
  scheduleMode?: ScheduledTaskScheduleMode;
  intervalMinutes?: number | null;
  enabled: boolean;
  tradingDayOnly: boolean;
}
