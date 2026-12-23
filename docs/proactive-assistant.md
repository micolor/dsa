# 主动助手总览

DSA 的主动助手由以下能力组成，结果统一写入主动提醒收件箱，并按需推送通知：

| 能力 | 会话 | 触发 | 文档 |
| --- | --- | --- | --- |
| 助手日报 | `助手日报` | 盘前/盘后（默认 08:30/15:30） | [proactive-brief.md](proactive-brief.md) |
| 事件提醒 | `事件提醒` | 盘中告警/浮亏/大幅波动/放量/跌破 MA20 | [event-driven-agent.md](event-driven-agent.md) |
| 每周复盘 | `每周复盘` | 每周五 15:30（可配置） | [risk-profile-and-weekly-review.md](risk-profile-and-weekly-review.md) |
| 机会扫描 | `机会扫描` | 默认 08:45/15:45 | [opportunity-scan.md](opportunity-scan.md) |
| 监控计划 | `监控计划` | 自然语言创建，按周期检查条件 | [scheduled-tasks.md](scheduled-tasks.md#自然语言监控计划) |

## 站内消息

主动提醒、周期复盘、机会扫描、定时任务与监控计划结果统一汇总到「站内消息」模块（侧栏「消息」/ 顶部铃铛），不再占用问股会话：

- 顶部铃铛下拉只展示未读新消息（最多 8 条），点击消息或「查看全部消息」都会跳转到独立的 `/inbox` 消息页，不再使用全屏抽屉或详情弹窗；
- `/inbox` 顶部提供「消息概览」：全部 / 未读总数与按类型（事件 / 监控计划 / 机会 / 定时任务 / 周复盘 / 日报）统计，可直接点击卡片筛选；
- 消息列表按时间倒序展示类型、标题、摘要、时间与未读状态，支持「全部 / 只看未读」切换、类型筛选与分页；
- 消息列表整页展示；点击消息在右侧详情抽屉中展示完整 Markdown，并自动标记已读，可标记未读；事件与监控计划中带股票代码的消息可一键「加入自选」；场外基金消息以 `fund:<6位代码>` 识别并写入自选，正文中的行业词等非标的括号内容不会被误当成代码。查看全部/消息列表不再使用全屏弹窗，仅消息详情使用侧边抽屉；
- 已读状态保存在服务端表 `proactive_inbox_reads`，换浏览器/设备保持一致；铃铛与方法列表共享未读数轮询（每 60 秒一次）；
- 推送里的站内深链（`AGENT_PROACTIVE_NOTIFY_BASE_URL`）会带上 `?inbox=<id>`，打开后自动跳转到 `/inbox?message=<id>` 并定位到对应消息；页面自身也支持 `/inbox?message=<id>` 深链；
- 文案与入口上明确区分：站内消息承载主动提醒与任务结果，规则触发式「告警」仍在「告警」页管理。

主动消息仍以 `proactive_messages` 为源保存，默认不直接写入问股历史；用户点击「继续追问」时按消息 ID 幂等创建/复用 `proactive_chat:<id>` 会话，并在同一个 SQLite 写事务中写入带 `proactive` 元数据的助手消息、metadata、会话标题与活跃股票上下文，失败时整体回滚且重复调用不覆盖已有会话状态，从而让后续追问携带完整上下文。

接口：

```text
GET  /api/v1/inbox/messages?type=&unread_only=&page=&page_size=&id=  # 返回 items / total / unread_count / counts（总量、未读与按类型分布）
GET  /api/v1/inbox/unread-count
POST /api/v1/inbox/read
POST /api/v1/inbox/unread
POST /api/v1/inbox/read-all
POST /api/v1/inbox/messages/{id}/chat            # 创建/复用问股会话并写入这条主动提醒，返回 session_id
```

## 共用能力

- **风险画像**：`AGENT_RISK_PROFILE_*`，问股/事件/周复盘都会遵守；
- **推送策略**：各能力有独立 `*_NOTIFY` 开关；`AGENT_PROACTIVE_NOTIFY_MIN_SEVERITY` 控制最低等级，`AGENT_PROACTIVE_NOTIFY_ROUTE` 指定路由类型，`AGENT_PROACTIVE_NOTIFY_RETRIES` 控制重试，`AGENT_PROACTIVE_NOTIFY_BASE_URL` 附加站内深链；
- **免打扰**：`AGENT_PROACTIVE_QUIET_HOURS=22:00-08:00` 时只写入收件箱、不推送；
- **设置页**：所有主动助手配置已接入「系统设置 → Agent 设置」，可直接开关与调整；
- **机会扫描刷新**：`AGENT_OPPORTUNITY_SCAN_REFRESH=true` 时，快照缺失或过期会先重跑一次选股；
- **按账户画像**：`AGENT_RISK_PROFILE_ACCOUNTS_JSON` 可按 account_id 覆盖周复盘的集中度检查；
- **交易日守卫**：`AGENT_PROACTIVE_MARKET_GUARD=true`（默认）时只在 A 股交易日运行主动任务，事件分析额外限制在盘中与收盘后一小时内；
- **成本护栏**：`AGENT_EVENT_ANALYSIS_MAX_PER_DAY=20` 限制每日事件分析 LLM 调用次数，0 表示不限制，手动触发不受限；
- **状态查询**：`GET /api/v1/agent/proactive/status` 返回每个主动任务的启用状态、上次运行、下次运行；
- **保留策略**：`AGENT_PROACTIVE_RETENTION_DAYS=90` 清理过期的运行记录和已读标记，0 表示永久保留；
- **独立数据刷新**：`AGENT_DATA_REFRESH_ENABLED=true` 时在 08:40/15:40 刷新选股快照与热点缓存，机会扫描可直接使用新数据；
- **并发扫描**：`AGENT_PROACTIVE_SCAN_CONCURRENCY=4` 控制日报/事件扫描读取行情与日线的线程数；
- **事件新闻**：`AGENT_EVENT_ANALYSIS_NEWS_ENABLED=true` 时事件分析附带最多 3 条真实新闻；
- **收件箱动作**：事件详情可直接「加入自选」；场外基金按 `fund:<6位代码>` 加入自选，加入失败时会提示错误并保留重试入口；
- **去重**：日报/机会扫描按日期 + 时间槽，周复盘按 ISO 周，事件按事件 key；
- **审计**：日报/机会扫描记录在 `proactive_brief_runs`，事件记录在 `event_agent_runs`。

## 运行要求

- 自动任务依赖运行时调度器：使用 `main.py --serve` 或 `--schedule`；
- `--serve-only` 只起 Web 服务、不启动调度器，此时可用各手动接口生成；
- 手动接口统一在 `/api/v1/agent/proactive/*` 下：
  - `brief/preview|run`
  - `events/preview|run`
  - `weekly/preview|run`
  - `opportunity/preview|run`

## 安全边界

- 所有内容都是辅助信息，不构成投资建议；
- 不自动交易，不自动修改持仓、告警或配置；
- 高风险写操作仍然只生成确认提案，必须由用户确认；
- 数据源/模型失败只降级对应区块，不阻断主流程；
- 数据过期会显式标注（选股快照、热点缓存）。
