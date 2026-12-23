# 定时任务与任务列表

定时任务用于把「按周期或固定时间要执行的自动任务」交给系统执行。Web 端使用**任务列表**管理任务，不再用月历查看：每张任务卡展示名称、类型、循环周期、下次执行时间、上次运行状态与结果摘要，并支持立即执行、启停、编辑和删除。

入口：左侧导航「定时任务」（`/scheduled-tasks`），或直接让问股助手创建/修改。

## 支持的任务类型

| 类型 | 说明 | 主要参数 |
| --- | --- | --- |
| `agent_task` | Agent 周期任务：由通用单 Agent 读取真实数据后总结、归纳并写入提醒 | `template`（`reminder_digest` / `paper_review` / `custom`）、`prompt`、`autonomy`（`advisory` / `auto_paper`）、`lookback_days`、`timeout_seconds`、`max_steps`、`notify`、`inbox` |
| `monitor_plan` | 自然语言监控计划：按周期检查价格、涨跌幅、技术指标或事件条件，命中后写入站内消息并可推送 | `description`、`target_scope`（`single_symbol` / `watchlist` / `portfolio_holdings`）、`target`、`conditions`、`match_mode`（`any` / `all`）、`cooldown_minutes`、`inbox`、`notify` |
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

### 自然语言监控计划

`monitor_plan` 用于把用户用自然语言表达的“盯盘”需求收敛为可重复执行的确定性条件监控，不调用 LLM：

- **监控范围**：`single_symbol`（单只股票，`target` 填代码如 `600519` / `AAPL` / `HK00700`）、`watchlist`（当前自选股，`target` 留空或 `default`）、`portfolio_holdings`（当前持仓，`target` 填 `all` 或账户 ID）。
- **条件**：`conditions` 为非空数组（最多 6 个），每项 `{alert_type, parameters, severity}`，`alert_type` 与告警规则同一套定义，支持 `price_cross`、`price_change_percent`、`volume_spike`、`ma_price_cross`、`rsi_threshold`、`macd_cross`、`kdj_cross`、`cci_threshold`、`event_dragon_tiger`、`event_capital_flow`、`event_announcement`。`parameters` 会在创建/更新时按告警规则同样的规则归一化与校验。
  - `price_cross` 与 `price_change_percent` 按当前价/当前涨跌幅是否达到阈值判断（不是必须穿越）；例如当前价已高于阈值时会立即命中。
  - 技术指标 `ma_price_cross` / `rsi_threshold` / `macd_cross` / `kdj_cross` / `cci_threshold` 默认 `trigger_mode="cross"`，仅在最新 K 线穿越阈值、均线或零轴时触发；需要判断“当前 RSI 低于 30”“当前收盘价在 MA20 下方”等持续状态时，在对应 `parameters` 中传 `trigger_mode="state"`。问股提示词与工具说明会区分这两种语义。
- **匹配方式**：`match_mode=any`（默认，任一条件命中）或 `all`（同一目标需同时命中全部条件）。`cooldown_minutes` 默认 240 分钟（1–10080）；同一任务、条件、目标在冷却期内不会重复写入消息或推送，冷却状态保存在新表 `monitor_plan_states`。发送前通过数据库写事务原子抢占冷却状态，避免并发运行重复投递；投递失败会释放占位，下一次运行可重试。
- **评估与提醒**：评估复用 `AlertService.evaluate_definition`（不写入 `alert_rules`），命中后写入 `proactive_messages`（`message_type=monitor`，站内消息类型「监控计划」），`notify=true` 时复用主动推送的严重级别、静默时段与失败降级逻辑；`inbox` 与 `notify` 至少需开启一个。命中状态、错误与目标明细写入定时任务运行记录的 `summary.monitor_plan`。
- **状态语义**：只有所有条件完成评估且未触发时才返回 `success`（“监控正常”）：
  - 没有可监控目标（自选/持仓为空、行情不可用导致全部跳过）返回 `skipped`，不再显示“正常”；
  - 评估超时、数据降级或仅部分目标可用时返回 `degraded`，消息明确写出超时/跳过/降级数量与原因；
  - 全部条件评估失败返回 `failed`。
  - 命中提醒时若同时有部分条件异常，仍写入命中消息，但任务状态记为 `degraded` 并附异常说明。
  - 自选/持仓超过配置的单次展开上限（`ALERT_EXPANDED_TARGET_LIMIT`，默认 300，最大 1000）时，超出部分会作为降级项进入结果与摘要，不再静默截断；`summary.monitor_plan.overflow` 记录超出上限的目标数量。上限内的目标会按 100 个目标分批评估，并共享 60 秒总预算，预算耗尽后剩余目标标记为超时跳过。
  - `summary.monitor_plan` 额外包含 `usable`、`skipped`、`degraded`、`failed`、`timeouts`、`overflow`、`skipped_conditions`、`degraded_conditions` 与 `status_reason`；运行历史页会以警示样式展示跳过/降级/失败/超时与目标超限统计。
- **自然语言创建**：问股助手在用户明确同意后调用 `create_scheduled_task`（`task_type=monitor_plan`，通常 `schedule_mode=interval`），例如“每 15 分钟监控宁德时代，跌破 180 或单日跌超 5% 提醒我，2 小时内不要重复提醒”“监控我的持仓，任何股票放量 3 倍或 RSI 低于 30 时提醒”。用户描述持续状态（“当前 RSI 低于 30”“一直在 MA20 下方”）时，助手会为技术指标条件设置 `trigger_mode="state"`；也可在定时任务页编辑条件 JSON、监控范围与冷却时间。修改 payload 或删除任务会清理对应的冷却状态；每次评估后会自动清理已不在当前自选/持仓范围内的旧目标冷却记录。

## 调度语义

- 调度模式分为 `interval`（按周期循环）和 `fixed`（固定时间，兼容已有任务）：
  - `interval`：配置 `interval_minutes`（1-43200 分钟，Web 表单支持按分钟/小时/天输入）。创建或修改周期、重新启用时从当前时间计算 `next_run_at`；到期执行一次后按当前时间顺延到下一个周期，**不补跑**错过的时间段。时间统一按 `Asia/Shanghai`。
  - `fixed`：继续使用 `weekdays`（`0=周一 ... 6=周日`）+ `time_of_day`（`HH:MM`，`Asia/Shanghai`）的固定时间模式；旧的 `GET /api/v1/scheduled-tasks/calendar` 接口为兼容保留，但 Web 端不再调用。
- `trading_day_only=true` 时，非交易日到期会跳过并记录「已跳过」；`monitor_plan` 的单股任务会按股票代码推断市场（A 股/港股/美股等）选择交易日历。
- 调度器每 60 秒检查一次到期任务；同一任务同一时间槽通过 `slot_key` 唯一键只执行一次（fixed 精确到分钟，interval 精确到秒）。
- 服务重启不会补跑历史时间槽；手动「立即执行」不影响原有 `next_run_at` 周期。
- 任务提交到现有后台任务队列执行（`stock_analysis` / `market_review` / `screening` / `data_refresh` / `backtest` / `agent_prompt` / `agent_task` / `monitor_plan`）；`paper_auto_trade` 仍在调度线程内同步执行。`monitor_plan` 不调用 LLM，但技术指标/事件条件可能触发外部数据源重试，因此与 Agent 任务一样进入共享后台队列并记录队列任务 ID；评估总预算 60 秒，剩余预算会传入单个条件的评估超时，超时会明确标记为 skipped/degraded 而不是阻塞调度线程。同一计划内多个条件共享实时行情、日线与持仓快照缓存。同一监控计划有运行中记录时会跳过重叠触发（手动与定时共用保护），超过 30 分钟的陈旧运行会在下一次触发时自动标记失败；避免队列延迟或连续手动执行导致重复提醒。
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
- 新建/编辑表单先选择调度方式（按周期循环 / 固定时间），再按任务类型展示对应字段；`agent_task` 可选择模板、执行权限、回看天数、附加指令、预算（超时上限 / 最大步数）、是否写入收件箱与是否推送通知；`monitor_plan` 可配置说明、监控范围、目标、条件 JSON、冷却时间、站内消息与推送开关，任务卡会展示监控范围与条件数量。
- 每张任务卡提供「运行历史」弹窗：展示每次运行的状态（含 `部分完成`）、触发来源、开始/结束时间、耗时、结果正文、预算、工具调用数、Tokens 与队列任务 ID；监控计划额外展示检查次数、命中数、冷却抑制数，以及跳过/降级/失败/超时统计；运行中的记录每 2.5 秒自动刷新。

## 助手能力

问股助手提供工具：

- `get_scheduled_tasks_view`：读取任务与监控计划列表（含 `payload` 条件）、周期、下次执行与最近状态（不再返回日历）；
- `create_scheduled_task`：创建任务或自然语言监控计划（必须先征得用户明确同意），支持 `schedule_mode=interval` + `interval_minutes` 或 `fixed` + `weekdays` + `time_of_day`；`task_type=monitor_plan` 时按工具说明传入 `target_scope` / `target` / `conditions` / `match_mode` / `cooldown_minutes` / `inbox` / `notify`；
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
- 「每 15 分钟监控宁德时代，跌破 180 或单日跌超 5% 提醒我」
- 「盯着我的持仓，任何股票放量 3 倍或 RSI 低于 30 时提醒」

包含「定时任务 / 周期 / 每小时 / 每天 / 每周 / 提醒我 / 监控 / 盯盘 / 盯着」等调度或监控措辞的消息会走通用单 Agent，从而能调用定时任务与监控计划工具；纯个股分析问题仍走多智能体或按当前意图分流。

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

运行记录 `GET /api/v1/scheduled-tasks/{id}/runs` 的每条记录在原有字段外追加 `task_queue_id` 与 `summary`（包含 `budget.timeout_seconds` / `budget.max_steps`、`duration_ms`、`tool_calls`、`tools`、`model`、`total_tokens` 等）；`monitor_plan` 的 `summary.monitor_plan` 包含 `conditions`、`evaluated`、`usable`、`skipped`、`degraded`、`failed`、`timeouts`、`overflow`、`skipped_conditions`、`degraded_conditions`、`failed_conditions`、`triggered`、`suppressed`、`status_reason`、`inbox_message_id`、`notified` 与命中 `items`。

## 限制与安全边界

- 日历范围最多 92 天（兼容接口）。
- `agent_task` / `agent_prompt` 会消耗 LLM 调用；成本与问股对话相同；`monitor_plan` 为确定性条件检查，不消耗 LLM。
- `agent_task` 的 `autonomy=auto_paper` 只允许触发模拟盘自动交易；不会执行真实交易、不会自动修改真实持仓或告警配置。其余任务类型除既有的模拟盘买入流程外也不会自动交易。
- 任务执行失败只记录在运行记录与任务列表，不影响其他任务。
- 多进程部署时依赖数据库唯一键去重；同一时间槽仍只执行一次。
- `agent_prompt` / `agent_task` 会在内部 `scheduled:` 会话中保留上下文，不会出现在问股历史列表。
