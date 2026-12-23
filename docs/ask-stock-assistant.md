# 问股助手：回答依据、长期记忆与反馈

本文说明问股（Ask-stock）可靠性相关的四项能力：回答依据面板、用户长期记忆、回答反馈与失败归因，以及黄金问题集回归。它们都只追加字段或新表，不改变现有聊天、会话与定时任务接口的既有字段语义。

## 回答依据面板

每次助手回答会从本轮工具调用日志与流水线事件中构建 `evidence`，随助手消息元数据持久化，并出现在流式 `done` 事件中（SSE 事件说明见 [agent-stream-events.md](agent-stream-events.md)）。Web 端在助手回复下方提供「回答依据」折叠面板：

- **工具来源**：工具原始名、中文展示名、参数预览、成功/失败/超时状态、耗时、是否命中缓存、调用时间戳；多 Agent 流水线还会记录阶段失败等缺失提示。
- **数据缺失提示**：工具失败/超时、`pipeline_timeout`、`pipeline_budget_skipped` 以及失败阶段会汇总为 `data_gaps`，前端以醒目提示展示。
- **脱敏**：参数中键名包含 `password`、`secret`、`token`、`api_key`、`authorization`、`cookie`、`credential` 等的值会被替换为 `[已脱敏]`；参数预览与错误文本均截断到 240 字符左右。
- **兼容性**：`evidence` 是附加元数据；历史旧消息没有该字段时不展示面板。`done` 事件中的 `evidence` 缺失或为空时前端直接忽略。

持久化位置为 `conversation_message_metadata.metadata_json.evidence`，结构：

```json
{
  "generated_at": "2026-12-20T10:00:00+08:00",
  "tools": [
    {
      "step": 1,
      "tool": "get_realtime_quote",
      "display_name": "获取实时行情",
      "arguments": "{\"stock_code\":\"600519\"}",
      "success": true,
      "duration": 0.23,
      "cached": false,
      "timestamp": "2026-12-20T09:59:58+08:00"
    }
  ],
  "data_gaps": [
    {"type": "tool_timeout", "tool": "search_stock_news", "display_name": "搜索股票新闻", "message": "工具调用超时，相关数据可能缺失"}
  ]
}
```

## 用户长期记忆

用户可以在问股输入区工具栏点击「记忆」，查看、添加、编辑、删除或一键清除长期偏好与常用背景。也可以在接口层直接管理：

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/v1/agent/memories` | GET | 列出长期记忆（最多 50 条） |
| `/api/v1/agent/memories` | POST | 新增一条记忆：`category` 为 `preference` / `context`，`content` 1–500 字符 |
| `/api/v1/agent/memories/{id}` | PATCH | 修改 `category` / `content` |
| `/api/v1/agent/memories/{id}` | DELETE | 删除单条记忆 |
| `/api/v1/agent/memories` | DELETE | 清除全部记忆；可选 `category` 只清除一类 |

- 存储表：`agent_user_memories`（`id`、`category`、`content`、`created_at`、`updated_at`），由 `Base.metadata.create_all` 自动创建，无需手工迁移。
- 提示词注入：`prepare_agent_chat` 会在系统提示词中追加「用户长期记忆」段落（最多约 3000 字符），明确说明记忆由用户维护，若与当前明确指令、事实或数据冲突，以当前指令和真实数据为准。单 Agent、按意图路由后的单 Agent 与定时任务使用的通用单 Agent 都会生效。
- 记忆读取失败或数据库尚未初始化时采用 fail-open：不注入记忆段落，不影响正常对话。

## 回答反馈与失败归因

每条助手回复下方提供赞 / 踩反馈。点「没有帮助」会展开失败归因面板，可选择原因并填写补充说明，再提交给后端：

- 允许的 `reason_code`：`wrong_data`（数据错误）、`outdated_data`（数据过期）、`missing_data`（数据缺失）、`wrong_analysis`（分析有误）、`misunderstood`（没理解问题）、`tool_error`（工具调用失败）、`too_slow`（响应过慢）、`other`（其他）。
- 接口：`PUT /api/v1/agent/messages/{message_id}/feedback`，请求体 `{ "rating": "up" | "down", "reason_code": "...", "comment": "..." }`；`DELETE /api/v1/agent/messages/{message_id}/feedback` 清除反馈。
- 只允许对助手消息反馈；`rating=up` 时 `reason_code` 会归一化为 `null`；`comment` 最长 500 字符。
- 存储表：`agent_message_feedback`（`message_id` 主键、`session_id`、`rating`、`reason_code`、`comment`、时间戳）。会话详情接口 `GET /api/v1/agent/chat/sessions/{session_id}` 的消息项会附带 `feedback` 字段，刷新后可恢复用户反馈状态。
- 重复提交同一消息会覆盖旧反馈；删除反馈为幂等操作。

## Agent 定时任务联动

周期任务与问股使用同一套长期记忆与工具日志能力：

- `agent_task` / `agent_prompt` 会提交到后台任务队列执行，不再阻塞调度线程；每次运行记录 `task_queue_id`、耗时与结构化 `summary`（预算、模型、工具调用数、tokens 等）。
- 任务 payload 新增预算字段 `timeout_seconds`（10–1800，默认 180）和 `max_steps`（1–30，默认 10），会写入执行器的时间/步数预算。
- 任务列表每张卡片提供「运行历史」，可查看每次运行的状态、触发来源、开始/结束时间、耗时、结果正文、预算、工具调用数与队列任务 ID。
- 自然语言监控计划复用 `create_scheduled_task`（`task_type=monitor_plan`）：问股根据用户句意抽取监控范围、目标、条件、检查周期、冷却与提醒方式，命中后写入站内消息「监控计划」并按需推送；监控评估是确定性条件检查，不消耗 LLM。价格/涨跌幅按当前阈值判断，技术指标默认穿越触发，用户描述“当前低于/一直在下方”等持续状态时设置 `trigger_mode:"state"`；空目标、数据不可用或超时会明确标记为跳过/部分完成。详见 [scheduled-tasks.md](scheduled-tasks.md#自然语言监控计划)。
- 详见 [scheduled-tasks.md](scheduled-tasks.md)。

## 黄金问题集回归

`tests/fixtures/agent_golden_questions.json` 定义了问股的黄金问题集，覆盖报价、技术面、完整个股分析、多股对比、持仓、自选、大盘、资讯、自选操作、定时任务、模拟盘、混合持仓+个股、上下文追问与闲聊等典型提问。`tests/test_agent_golden_questions.py` 对每条问题断言：

1. `classify_chat_intent` 的意图分层结果；
2. `route_chat_intent(..., agent_arch="multi")` 的单 Agent / 多 Agent 路由；
3. `allowed_tool_names_for_intent` 必须包含、必须排除或精确匹配的工具集合。

调整意图关键词、路由或工具裁剪规则后应先运行：

```bash
python -m pytest tests/test_agent_golden_questions.py \
  tests/test_chat_intent_router.py tests/test_chat_intent_tool_pruning.py
```

新增典型问题时，在 JSON 中按 `id` / `question` / `intent` / `route` 以及工具断言字段追加一条即可，无需修改测试代码。

## 主动提醒转入问股

站内消息详情中的「继续追问」会调用 `POST /api/v1/inbox/messages/{message_id}/chat`，按消息 ID 幂等创建或复用 `proactive_chat:<message_id>` 会话，并把该条主动提醒（日报 / 事件 / 周复盘 / 机会 / 定时任务 / 监控计划）作为助手消息写入会话：

- 助手消息、metadata、会话标题 `主动提醒 · <原标题>` 与识别出的股票/基金活跃标上下文在同一 SQLite 写事务中原子写入；重复调用不会覆盖已有会话状态；
- 助手消息元数据包含 `proactive`（`message_id` / `type` / `type_label` / `title` / `created_at`）以及一条来源型 `evidence`，Web 端显示「主动提醒」徽标和回答依据面板；
- 后续追问沿用普通问股历史链路，模型可读取这条主动提醒内容与用户问题，不会重复创建会话或重复写入消息；
- 站内消息主表 `proactive_messages` 保持不变，继续作为消息列表与未读状态的源。

## 验证与回滚

建议验证命令：

```bash
python -m pytest tests/test_agent_evidence_memory_feedback.py \
  tests/test_agent_golden_questions.py tests/test_scheduled_task_service.py
cd apps/dsa-web
npm test -- src/pages/__tests__/ChatPage.test.tsx \
  src/pages/__tests__/ScheduledTasksPage.test.tsx \
  src/stores/__tests__/agentChatStore.test.ts \
  src/api/__tests__/agent.test.ts src/utils/__tests__/agentInsights.test.ts
```

回滚方式：

- 功能层：隐藏前端「记忆」入口、回答依据面板与反馈按钮即可停止产生新数据；后端接口可随版本回退。
- 数据层：新增表与元数据均为追加式，保留不影响旧版本读取；如需彻底清理，可删除 `agent_user_memories`、`agent_message_feedback` 两张表及 `conversation_message_metadata` 中的 `evidence` 键。
- 定时任务运行记录新增列 `task_queue_id` / `summary_json` 通过幂等 `ALTER TABLE` 添加，回滚代码后旧列数据仍可保留或手工忽略。
