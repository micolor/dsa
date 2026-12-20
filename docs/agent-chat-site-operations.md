# 问股全站操作助手

问股页面（`/chat`）在原有问答与分析能力之上，可以读取全站数据、直接执行低风险可逆操作、
提交长任务，并对高风险写操作生成确认卡片。开关：`AGENT_CHAT_SITE_OPERATIONS_ENABLED`
（默认 `true`）。关闭后回到功能上线前的工具集（含既有持仓录入与告警规则提案卡片），
本功能新增的只读视图、直执行、后台任务与提案工具全部移除；同时对话系统提示词会追加
一段停用说明，明确告知模型这些工具不可调用、不得声称操作已执行。工具注册表带缓存，
需重启服务后生效。

运行前提：`AGENT_ARCH=single`（默认值）时，所有问股消息都走通用单 Agent，站点工具始终可用。
`AGENT_ARCH=multi` 时问股按意图分层分流：只有 `full` 完整个股分析走多智能体分析流水线
（支持代码与本地股票索引名称/别名）；`quote` 快速报价、`technical` 技术面/量价、`compare` 多股对比（额外保留新闻、综合情报与回测汇总工具）、
`site` 站点查询/操作/大盘/基金以及通用问答走单 Agent，因此本页的站点工具仍然可用。
单 Agent 会按意图裁剪工具集并注入回答模式提示词；`site` 模式会按子意图进一步裁剪站点工具：
定时任务、基金、自选、告警、持仓、历史、大盘、情报、系统各自只暴露相关读写、任务与提案工具
（持仓 / 基金 / 定时任务保留核心行情读取工具）；问题里带股票引用时（如「我的持仓里的中芯国际怎么样」）
持仓 / 自选 / 历史 / 大盘还会扩展混合查询工具；纯大盘 / 情报 / 系统查询不再附带持仓等核心股票工具；
无法识别的站点操作会回退到完整站点工具集，避免写操作能力静默丢失。分流由 `AGENT_CHAT_INTENT_ROUTING_ENABLED`（默认 `true`）控制；关闭后所有问题都走多智能体流水线，
此时流水线按个股分析阶段固定编排，不读取本页的对话规则，也不会调度这些站点操作工具。

## 执行语义

| 模式 | 含义 | 用户看到 |
| --- | --- | --- |
| `none` | 只读 | 无卡片 |
| `direct` | 立即执行 | 「已执行」卡片 + 撤销方式 |
| `task` | 提交后台任务 | 任务卡片 + 状态轮询 |
| `proposal` | 生成确认卡片 | 确认/取消，确认后由浏览器调用既有 REST 写接口 |

## 只读视图

`get_*_view` 系列工具只读数据库或进程内状态，不产生卡片。主要视图：

- `get_history_view`：历史列表、单条详情；传 `record_id` 时可再用 `part` 选择
  `detail`（默认）/`news`（原始情报）/`markdown`（报告原文）。
- `get_alert_view`：规则、触发记录、通知记录；通知记录按 `trigger_id` 过滤。
- `get_config_view`：非敏感配置项（`config`）、LLM 用量（`usage`，支持
  `period=today|month|all`）、数据质量差异（`data_quality`）、通知投递记录
  （`notifications`）。密钥、Token、密码类字段永远不会返回。
- `get_screening_view`：策略（`strategies`）、运行状态（`status`）、历史摘要
  （`history`，传 `run_id` 返回单次完整结果）、热点（`hotspots`，可传 `topic`）与
  数据源历史（`source_history`）。选股关闭或数据库不可用时返回结构化错误，不抛出异常。
  运行选股前先读策略 ID 与状态；`start_screening` 只接受已存在的策略 ID。
- `get_signal_view`：AI 建议 / 决策信号视图。`signals` 支持 `stock_code`、`status`、
  `action`、`market`、`market_phase`、`source_type`、`source_report_id`、`trace_id`、
  `trigger_source`、`decision_profile`、`created_from`、`created_to`、`holding_only`、
  `account_id` 与分页；`status` 省略返回全部状态，查当前有效或待处理信号需传
  `status=active`，并结合 `action` 与 `plan_quality` 判断可执行性。其余视图：
  `latest_active`（可传 `market`）、`outcomes`（支持 `signal_id`、`horizon`、
  `eval_status`、`outcome`、`market`、`action`、`anchor_from`、`anchor_to`）、
  `feedback`（需 `signal_id`）、`stats`（仅支持 `status`/`horizon` 过滤，其他筛选
  会返回 `unsupported_filters_for_stats`）、`skill_stats`（可按 `skill_id`/`horizon`
  过滤，与回测汇总不是同一口径）。
- `get_fund_review_view`：基金净值复盘台账、统计，以及净值区间序列
  （`nav_range`，需 `fund_code`、`start_date`、`end_date`）。
- `get_inbox_view`：读取主动提醒收件箱（日报/事件/周复盘/机会扫描），返回未读数与
  消息列表；默认不返回完整正文，`include_content=true` 时截断到 4000 字符。
- `get_backtest_view`：回测页评估的是历史个股分析报告（方向准确率、止盈止损、
  模拟成交）。`summary` 支持 `overall`/`stock` 以及 `eval_window_days`、
  `analysis_date_from`、`analysis_date_to`、`analysis_phase`；`recent` 支持股票、
  窗口、日期、阶段、分页与条数（最大 100）。`skill`/`strategy` 维度当前没有持久化
  回测摘要，会返回 `supported=false` 说明；技能意见历史胜率请用
  `get_signal_view(view="skill_stats")`，不要从回测汇总推断。
- 其余：`get_analysis_task_view`、`get_paper_view`、
  `get_portfolio_ledger_view`、`get_intelligence_view`、`get_scheduler_view`、
  `get_scheduled_tasks_view`、`get_usage_view`、`get_data_quality_view`、
  `get_notification_delivery_view`。

以下前端能力刻意不暴露为 agent 读取工具：历史页的诊断/流程视图，以及选股任务详情
`screen/tasks/{id}`；助手只能读到已有的任务列表/详情与历史运行结果。

## 直接执行（低风险）

`manage_watchlist`、`set_alert_rule_enabled`、`dry_run_alert_rule`、`refresh_fx_rates`、
`refresh_paper_valuation`、`test_intelligence_source`、`test_llm_channel`、
`create_scheduled_task` / `update_scheduled_task` / `set_scheduled_task_enabled` /
`run_scheduled_task_now`。已执行动作统一返回「已执行」卡片与撤销提示。这些操作可逆、
不涉及资金、不修改密钥；其中 `test_llm_channel` 的密钥只在服务端读取，不会进入对话或事件。

## 后台任务

个股分析、大盘复盘、回测（`run_backtest` 支持 `code`、`force`、`limit`、
`eval_window_days`、`min_age_days`、`analysis_date_from`、`analysis_date_to`，与 Web
回测页参数对齐）、选股（`start_screening`）、情报抓取、基金复盘补录/评估、信号后验、模拟盘回填、
模拟盘自动交易（`run_paper_auto_trade`）、主动助手手动触发（助手日报 / 事件提醒 /
每周复盘 / 机会扫描 / 主动数据刷新，`run_proactive_*`）。主动类任务沿用现有通知配置，
可能按配置推送。
基金复盘评估与信号后验评估不设条数上限：任务按 400/500 条分批循环，直到没有可处理行。
任务状态统一查询 `GET /api/v1/analysis/status/{task_id}`。

## 研究页与问股口径

- 研究模块三块职责不同：选股是策略从全市场筛选候选；AI 建议是结构化决策信号及其
  待处理队列、后验与反馈；回测是历史个股分析报告的表现校验。问股回答研究页问题时
  应分别调用 `get_screening_view`、`get_signal_view`、`get_backtest_view`，不要混用
  统计口径。
- “AI 建议 / AI 信号 / AI 选股 / AI 回测”等功能词不会再被当成美股代码 `AI`
  （C3.ai）；包含这些词的消息会进入站点意图并暴露研究相关读取与提案工具。裸 `AI`
  或“分析 AI”仍按美股代码处理。研究页“问助手”使用 SPA 跳转到 `/chat?prompt=...`，
  预填内容指向当前 Tab 的读取工具（不自动发送）。
- 历史报告来源信号仍通过 AI 建议列表的 `source_report_id` 精确查询；问股
  `get_signal_view(view="signals", source_type="analysis", source_report_id=...)`
  与 Web 页面保持同一后端精确查询语义。

## 提案（高风险）

告警规则增删改、持仓交易增删/资金/公司行动/账户变更、决策信号、模拟盘重置、历史删除、
情报源创建、系统配置修改、立即调度、通知渠道测试、删除定时任务。提案不会直接写入；用户确认后由浏览器
以当前会话调用既有 REST 接口，AI 不持有写权限。删除类操作使用普通确认卡片，不要求输入文本。
系统配置提案会附带只读的逐项 old → new 预览（长值截断）；`preview` 只用于前端展示，提交前会被剥离，
不会进入 `/system/config/update` 请求体。预览读取失败时提案仍可生成，卡片退回只显示摘要。

## 明确排除

- 登录、登出、会话、API Key 等认证与密钥操作。
- 配置 schema 中 `is_sensitive=true` 的字段（`propose_config_update` 会拒绝并提示到设置页修改）。
- 配置 schema 中 `is_editable=false` 的字段（例如 `ADMIN_AUTH_ENABLED`）；API 配置更新与 Agent 提案都会拒绝，避免绕过设置页认证边界。
- 配置导入/导出、CSV 文件导入（需要本地文件选择，属于纯 UI 操作）。
- 情报源更新/删除：当前后端没有对应 REST 端点，助手只支持创建情报源与创建默认源。

## 审计与回滚

- 每次直接执行、提案、任务提交都会写入一条 `[AgentAction]` 结构化日志
  （`agent_action=<...> tool=<...> kind=<...> success=<true|false>`）；
  载荷缺失或非法时记录 `agent_action=action_rejected` 且 `success=false`。
  无进度回调的后台执行同样写日志。
- 直接执行在卡片上展示撤销方式；提案在用户确认前不产生任何副作用。
- 关闭 `AGENT_CHAT_SITE_OPERATIONS_ENABLED` 并重启服务后，本功能新增的全部站点读写工具会被收回，工具集回到功能上线前（含既有持仓录入与告警规则提案卡片），原有问答不受影响。

## 前端入口

- `/chat` 是完整形态：历史会话、导出、推送到通知渠道、策略选择。回复生成期间输入框仍可编辑并排队下一条消息；上下文压缩在输入区标记为全局设置。
- 其余页面右下角常驻悬浮助手（`apps/dsa-web/src/components/layout/AssistantDock.tsx`）。
  展开后复用同一个 `ChatPage` 的 `dock` 形态，即同一份消息渲染、同一个 `agentChatStore`
  会话：悬浮层里的提问会出现在 `/chat` 的历史里，反之亦然。悬浮层隐藏历史侧栏、
  导出/发送工具栏与策略控件（宽度不足），保留消息流、操作确认卡片与输入框；窄屏铺满全屏。
  空会话时首屏给出站点操作向的推荐问法（持仓、自选、加自选、资讯），点击即发送；
  输入框在桌面端展开后自动聚焦，发送/停止收为图标按钮，触屏不自动弹软键盘。
- 离开 `/chat` 时仍在流式输出的回复由 store 继续接收，结束后入口按钮显示未读红点，
  打开面板即清除；在整页阅读完回复则不会留下红点。
- 悬浮层不消费、也不清空当前页面的查询串（`?stock=` 等跟进参数只由整页形态处理），
  也不会改写当前页面标题。面板打开期间 Esc 归最上面那层：先关确认卡片 / 策略浮层，再收面板。
- 前置条件与整页相同：需要 `AGENT_ARCH=single` 才会调度站点操作工具。
