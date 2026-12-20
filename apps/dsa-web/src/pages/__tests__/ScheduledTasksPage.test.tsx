import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithToastHost as render } from '../../testUtils/renderWithToastHost';
import ScheduledTasksPage from '../ScheduledTasksPage';

const { listTasks, calendar, createTask, updateTask, removeTask, setEnabled, runNow, runs } = vi.hoisted(() => ({
  listTasks: vi.fn(),
  calendar: vi.fn(),
  createTask: vi.fn(),
  updateTask: vi.fn(),
  removeTask: vi.fn(),
  setEnabled: vi.fn(),
  runNow: vi.fn(),
  runs: vi.fn(),
}));

vi.mock('../../api/scheduledTasks', () => ({
  scheduledTasksApi: {
    list: listTasks,
    calendar,
    create: createTask,
    update: updateTask,
    remove: removeTask,
    setEnabled,
    runNow,
    runs,
  },
}));

const agentTask = {
  id: 1,
  name: '每 1 小时模拟盘评估',
  taskType: 'agent_task' as const,
  payload: {
    template: 'paper_review',
    prompt: '关注仓位风险',
    autonomy: 'advisory',
    lookback_days: 7,
    notify: false,
    inbox: true,
  },
  weekdays: [0, 1, 2, 3, 4, 5, 6],
  timeOfDay: '00:00',
  scheduleMode: 'interval' as const,
  intervalMinutes: 60,
  nextRunAt: '2026-11-09T10:00:00',
  enabled: true,
  tradingDayOnly: true,
  createdAt: '2026-11-09T08:00:00',
  updatedAt: null,
  lastRunAt: '2026-11-09T09:00:00',
  lastStatus: 'success',
  lastMessage: '当前模拟盘无新增有效信号。',
};

const fixedTask = {
  id: 2,
  name: '每日盘前自选',
  taskType: 'stock_analysis' as const,
  payload: { stocks: [], reportType: 'detailed' },
  weekdays: [0, 1, 2, 3, 4],
  timeOfDay: '08:30',
  scheduleMode: 'fixed' as const,
  intervalMinutes: null,
  nextRunAt: '2026-11-10T08:30:00',
  enabled: true,
  tradingDayOnly: true,
  createdAt: '2026-11-09T08:00:00',
  updatedAt: null,
  lastRunAt: null,
  lastStatus: null,
  lastMessage: null,
};

describe('ScheduledTasksPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listTasks.mockResolvedValue([agentTask, fixedTask]);
    createTask.mockResolvedValue(agentTask);
    runs.mockResolvedValue([]);
  });

  it('renders the task list with cycle, next run and last status instead of a calendar', async () => {
    render(<ScheduledTasksPage />);

    await waitFor(() => expect(listTasks).toHaveBeenCalled());
    expect(await screen.findByText('每 1 小时模拟盘评估')).toBeInTheDocument();
    expect(screen.getByText('每日盘前自选')).toBeInTheDocument();
    expect(screen.getByText('每 1 小时')).toBeInTheDocument();
    expect(screen.getByText('周一、周二、周三、周四、周五 08:30')).toBeInTheDocument();
    expect(screen.getByText('当前模拟盘无新增有效信号。')).toBeInTheDocument();
    expect(calendar).not.toHaveBeenCalled();
  });

  it('shows an empty-state hint with a create action when no tasks exist', async () => {
    listTasks.mockResolvedValue([]);

    render(<ScheduledTasksPage />);

    expect(await screen.findByText('还没有定时任务')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '新建任务' }).length).toBeGreaterThanOrEqual(2);
  });

  it('creates an Agent cycle task with a configurable interval', async () => {
    render(<ScheduledTasksPage />);

    fireEvent.click(await screen.findByRole('button', { name: '新建任务' }));
    fireEvent.change(await screen.findByLabelText('任务名称'), { target: { value: '每 30 分钟提醒' } });
    fireEvent.change(screen.getByLabelText('循环周期'), { target: { value: '30' } });
    fireEvent.click(screen.getByLabelText('单位'));
    fireEvent.click(await screen.findByRole('option', { name: '分钟' }));
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => expect(createTask).toHaveBeenCalled());
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      name: '每 30 分钟提醒',
      taskType: 'agent_task',
      scheduleMode: 'interval',
      intervalMinutes: 30,
      payload: expect.objectContaining({
        template: 'reminder_digest',
        autonomy: 'advisory',
        inbox: true,
        timeout_seconds: 180,
        max_steps: 10,
      }),
    }));
  });

  it('opens run history with budget, tools, and message details', async () => {
    runs.mockResolvedValueOnce([
      {
        id: 9,
        taskId: 1,
        triggerSource: 'manual',
        status: 'success',
        message: '## 评估结果\n暂无需要操作的变化。',
        scheduledFor: null,
        createdAt: '2026-12-20T10:00:00',
        finishedAt: '2026-12-20T10:00:03',
        taskQueueId: 'scheduled-task-1-run-abc',
        summary: {
          budget: { timeoutSeconds: 45, maxSteps: 3 },
          toolCalls: 2,
          totalTokens: 321,
          tools: ['get_portfolio_snapshot', 'get_daily_history'],
        },
      },
    ]);
    render(<ScheduledTasksPage />);

    const card = await screen.findByTestId('scheduled-task-1');
    fireEvent.click(within(card).getByRole('button', { name: /运行历史/ }));

    expect(await screen.findByTestId('scheduled-task-run-9')).toBeInTheDocument();
    expect(runs).toHaveBeenCalledWith(1, 50);
    expect(screen.getByText(/暂无需要操作的变化/)).toBeInTheDocument();
    expect(screen.getByText('预算：超时 45s / 最多 3 步')).toBeInTheDocument();
    expect(screen.getByText('工具调用 2')).toBeInTheDocument();
    expect(screen.getByText('Tokens 321')).toBeInTheDocument();
    expect(screen.getByText(/scheduled-task-1-run-abc/)).toBeInTheDocument();
  });

  it('shows type-specific fields when changing task type', async () => {
    render(<ScheduledTasksPage />);

    fireEvent.click(await screen.findByRole('button', { name: '新建任务' }));
    expect(await screen.findByLabelText('任务类型')).toBeInTheDocument();
    expect(screen.getByLabelText('Agent 模板')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('任务类型'));
    fireEvent.click(await screen.findByRole('option', { name: '模拟盘自动交易' }));
    expect(await screen.findByText('信号回看天数')).toBeInTheDocument();
    expect(screen.getByText(/只处理最近 N 天内创建且仍有效的信号/)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('任务类型'));
    fireEvent.click(await screen.findByRole('option', { name: '数据刷新（选股 + 热点）' }));
    expect(await screen.findByText('选股策略')).toBeInTheDocument();
    expect(screen.getByText(/执行选股并刷新热点缓存/)).toBeInTheDocument();
  });

  it('shows paper review autonomy fields for the Agent paper review template', async () => {
    render(<ScheduledTasksPage />);

    fireEvent.click(await screen.findByRole('button', { name: '新建任务' }));
    fireEvent.click(await screen.findByLabelText('Agent 模板'));
    fireEvent.click(await screen.findByRole('option', { name: '模拟盘周期评估' }));

    expect(await screen.findByLabelText('执行权限')).toBeInTheDocument();
    expect(screen.getByText(/自动交易仅限模拟盘/)).toBeInTheDocument();
  });
});
