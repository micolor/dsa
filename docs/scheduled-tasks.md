# 定时任务与任务列表

定时任务用于把「按周期或固定时间要执行的自动任务」交给系统执行。Web 端使用**任务列表**管理任务，不再用月历查看：每张任务卡展示名称、类型、循环周期、下次执行时间、上次运行状态与结果摘要，并支持立即执行、启停、编辑和删除。

入口：左侧导航「定时任务」（`/scheduled-tasks`），或直接让问股助手创建/修改。

## 支持的任务类型

| 类型 | 说明 | 主要参数 |
| --- | --- | --- |
| `agent_task` | Agent 周期任务：由通用单 Agent 读取真实数据后总结、归纳并写入提醒 | `template`（`reminder_digest` / `paper_review` / `custom`）、`prompt`、`autonomy`（`advisory` / `auto_paper`）、`lookback_days`、`timeout_seconds`、`max_steps`、`notify`、`inbox` |
| `stock_analysis` | 个股 / 自选 / 场外基金分析 | `stocks`（留空使用当前自选；场外基金写 `fund:005827`）、`report_type`、`force_refresh`、`mode`（standard/quick）、`notify` |
| `market_review` | 大盘复盘 | `region`（cn/hk/us）、`notify` |
| `screening` | 选股 | `strategy`、`market`、`max_results` |
| `data_refresh` | 数据刷新：选股 + 热点缓存 | `strategy`、`market`、`max_results` |
| `paper_auto_trade` | 模拟盘自动消费有效信号（确定性执行） | `lookback_days`（1-365，默认 7） |
| `backtest` | 回测评估 | `code`（留空全量）、`force`、`limit` |
| `agent_prompt` | 自定义助手指令（兼容保留） | `prompt`（5-2000 字）、`timeout_seconds`、`max_steps`、`notify` |

### Agent 周期任务

`agent_task` 在每次到期时调用现有通用单 Agent（`build_general_chat_executor`，不进入多智能体股票流水线），Agent 可以通过站点/行情工具读取真实数据后再归纳：

- `reminder_digest`：检查持仓、自选、近期有效信号、告警和相关市场/事件信息，输出一句话结论与最多 5 条要点；只提醒，不调用交易/修改类工具。
- `paper_review`：评估模拟盘账户、持仓、近期信号与风险。
  - `autonomy=advisory`（默认）：只分析给建议，不调用任何交易/修改类工具。
  - `autonomy=auto_paper`：允许 Agent 在存在明确有效信号且符合上下文判断时调用 `run_paper_auto_trade` 触发一次**模拟盘**自动交易；实际成交仍由现有 `PaperService` 的信号/风控/幂等逻辑执行，不涉及真实交易。
- `custom`：执行自定义指令（5-2000 字）；同样只开放只读工具。

安全上，`reminder_digest` / `custom` / `paper_review` 的 `advisory` 模式在执行器中只开放 `policy.read_only=true` 的工具；只有 `paper_review` 且 `autonomy=auto_paper` 额外开放 `run_paper_auto_trade`，不依赖模型是否遵守提示词。

`agent_task` 与 `agent_prompt` 会提交到共享后台任务队列执行，不阻塞调度线程。payload 支持预算字段：`timeout_seconds`（10–1800 秒，默认 180）限制整轮 Agent 执行时间，`max_steps`（1–30，默认 10）限制工具调用轮次。执行结果写入定时任务运行记录；`inbox=true` 时写入主动提醒收件箱（消息类型 `scheduled`，中文标签「定时任务」），`notify=true` 时复用现有主动推送的静默时段、严重级别和失败降级逻辑。

## 调度语义

- 调度模式分为 `interval`（按周期循环）和 `fixed`（固定时间，兼容已有任务）：
  - `interval`：配置 `interval_minutes`（1-43200 分钟，Web 表单支持按分钟/小时/天输入）。创建或修改周期、重新启用时从当前时间计算 `next_run_at`；到期执行一次后按当前时间顺延到下一个周期，**不补跑**错过的时间段。时间统一按 `Asia/Shanghai`。
  - `fixed`：继续使用 `weekdays`（`0=周一 ... 6=周日`）+ `time_of_day`（`HH:MM`，`Asia/Shanghai`）的固定时间模式；旧的 `GET /api/v1/scheduled-tasks/calendar` 接口为兼容保留，但 Web 端不再调用。
- `trading_day_only=true` 时，非交易日到期会跳过并记录「已跳过」。
- 调度器每 60 秒检查一次到期任务；同一任务同一时间槽通过 `slot_key` 唯一键只执行一次（fixed 精确到分钟，interval 精确到秒）。
- 服务重启不会补跑历史时间槽；手动「立即执行」不影响原有 `next_run_at` 周期。
- 任务提交到现有后台任务队列执行（`stock_analysis` / `market_review` / `screening` / `data_refresh` / `backtest` / `agent_prompt` / `agent_task`）；`paper_auto_trade` 仍在调度线程内同步执行。
- `data_refresh` 与 `screening` 都会在选股完成后触发模拟盘自动买入（如果 `PAPER_SCREENING_AUTO_BUY_ENABLED=true` 且已有 active 模拟账户）。
- 默认只在 `main.py --serve` / `--schedule` 启动调度器时执行；`--serve-only` 只提供页面与手动「立即执行」。

## 快速模式

`stock_analysis` 的 `payload.mode="quick"` 只拉实时行情与最近 30 个日线，计算 MA5/10/20、5 日涨跌、量比和相对 MA20 位置，生成每个标的一行摘要（场外基金用最新净值与区间收益/回撤），不运行完整分析流水线、也不进入多 Agent。适合「每天开盘前给我看一眼自选」。

- 更快、可重复、不消耗多阶段 LLM；
- 结果写入定时任务运行记录，勾选 `notify` 时同时推送通知；
- 不生成完整分析报告/历史报告；
- 数据源失败只影响对应标的。

## 页面

- 任务列表展示名称、类型徽章、循环周期、下次执行、上次执行、最近状态和结果摘要；按任务状态与启用状态操作。
- 支持启用/停用、编辑、删除和立即执行；空态可直接新建任务。
- 新建/编辑表单先选择调度方式（按周期循环 / 固定时间），再按任务类型展示对应字段；`agent_task` 可选择模板、执行权限、回看天数、附加指令、预算（超时上限 / 最大步数）、是否写入收件箱与是否推送通知。
- 每张任务卡提供「运行历史」弹窗：展示每次运行的状态、触发来源、开始/结束时间、耗时、结果正文、预算、工具调用数、Tokens 与队列任务 ID；运行中的记录每 2.5 秒自动刷新。

## 助手能力

问股助手提供工具：

- `get_scheduled_tasks_view`：读取任务列表、周期、下次执行与最近状态（不再返回日历）；
- `create_scheduled_task`：创建任务（必须先征得用户明确同意），支持 `schedule_mode=interval` + `interval_minutes` 或 `fixed` + `weekdays` + `time_of_day`；
- `update_scheduled_task`：修改名称、调度方式/周期/固定时间/重复日、参数或启停状态；
- `set_scheduled_task_enabled`：启用/停用；
- `run_scheduled_task_now`：立即在后台执行一次；
- `propose_scheduled_task_delete`：生成删除确认提案，删除仍需用户确认。

删除任务也可以在任务列表页面直接操作。

## 在问股里直接创建

可以直接对问股助手说：

- 「每 30 分钟检查一次我的持仓并提醒我重要变化，创建一个定时任务」
- 「每个交易日 16:30 做一次模拟盘评估，只提醒不要自动交易」
- 「每周一分析当前持仓风险并列出三个观察点」

包含「定时任务 / 周期 / 每小时 / 每天 / 每周 / 提醒我」等调度措辞的消息会走通用单 Agent，从而能调用定时任务工具；纯个股分析问题仍走多智能体或按当前意图分流。

## 配置

```env
# 总开关；关闭后不再注册 60 秒轮询任务
SCHEDULED_TASKS_ENABLED=true
```

### 与内置后台任务的关系

以下两项是内置后台任务，不在定时任务列表里；如果已经用定时任务接管对应节奏，应关闭内置项，避免重复执行：

| 内置开关 | 内置行为 | 定时任务替代类型 |
| --- | --- | --- |
| `AGENT_DATA_REFRESH_ENABLED` | 按 `AGENT_DATA_REFRESH_TIMES`（默认 08:40/15:40）跑选股 + 热点刷新 | `data_refresh` |
| `PAPER_AUTO_TRADE_ENABLED` | 每个交易日 16:30 后消费一次有效信号 | `paper_auto_trade` |

`data_refresh` 会同时刷新选股快照和热点缓存，因此比单独创建 `screening` 任务更接近原来的内置行为。

## 接口

```text
GET    /api/v1/scheduled-tasks
POST   /api/v1/scheduled-tasks
PATCH  /api/v1/scheduled-tasks/{id}
DELETE /api/v1/scheduled-tasks/{id}
POST   /api/v1/scheduled-tasks/{id}/enabled
POST   /api/v1/scheduled-tasks/{id}/run
GET    /api/v1/scheduled-tasks/{id}/runs
GET    /api/v1/scheduled-tasks/calendar?start=YYYY-MM-DD&end=YYYY-MM-DD  # 兼容保留，Web 不再使用
```

任务对象新增/返回 `schedule_mode`、`interval_minutes`、`next_run_at` 字段；创建/更新请求支持对应字段。

运行记录 `GET /api/v1/scheduled-tasks/{id}/runs` 的每条记录在原有字段外追加 `task_queue_id` 与 `summary`（包含 `budget.timeout_seconds` / `budget.max_steps`、`duration_ms`、`tool_calls`、`tools`、`model`、`total_tokens` 等）。

## 限制与安全边界

- 日历范围最多 92 天（兼容接口）。
- `agent_task` / `agent_prompt` 会消耗 LLM 调用；成本与问股对话相同。
- `agent_task` 的 `autonomy=auto_paper` 只允许触发模拟盘自动交易；不会执行真实交易、不会自动修改真实持仓或告警配置。其余任务类型除既有的模拟盘买入流程外也不会自动交易。
- 任务执行失败只记录在运行记录与任务列表，不影响其他任务。
- 多进程部署时依赖数据库唯一键去重；同一时间槽仍只执行一次。
- `agent_prompt` / `agent_task` 会在内部 `scheduled:` 会话中保留上下文，不会出现在问股历史列表。
