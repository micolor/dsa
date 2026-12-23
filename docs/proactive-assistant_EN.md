# Proactive Assistant Overview

The DSA proactive assistant consists of the following capabilities. Their output goes to the
proactive inbox in the top-right bell and is optionally pushed through the
configured notification channels:

| Capability | Inbox type | Trigger | Docs |
| --- | --- | --- | --- |
| Daily brief | `daily_brief` | Pre/post market (default 08:30/15:30) | [proactive-brief_EN.md](proactive-brief_EN.md) |
| Event alerts | `event` | Alerts / floating loss / large moves / volume spikes / MA20 breakdown | [event-driven-agent_EN.md](event-driven-agent_EN.md) |
| Weekly review | `weekly` | Every Friday 15:30 (configurable) | [risk-profile-and-weekly-review_EN.md](risk-profile-and-weekly-review_EN.md) |
| Opportunity scan | `opportunity` | Default 08:45/15:45 | [opportunity-scan_EN.md](opportunity-scan_EN.md) |
| Monitor plan | `monitor` | Natural-language condition monitoring on a schedule | [scheduled-tasks.md](scheduled-tasks.md#自然语言监控计划) |

## Messages

Proactive alerts, periodic reviews, opportunity scans, scheduled task and monitor plan results
are unified in the Messages module (sidebar "Messages" / top-right bell), without
using chat sessions:

- The bell dropdown shows only unread messages (up to 8); selecting a message or
  "View all messages" navigates to the dedicated `/inbox` page instead of opening
  a full-screen drawer or detail dialog;
- `/inbox` starts with an overview showing total/unread counts and per-type
  (events / monitor plans / opportunities / scheduled / weekly / daily brief) cards that act as
  filters;
- The list is ordered by time with type, title, preview, time and unread state,
  with all/unread toggle, type filters and pagination;
- The list uses the full page width; selecting a message opens a right-side
  detail drawer with the full Markdown, marks it read automatically and allows
  marking it unread; the detail view offers "Continue in chat", which seeds a
  deduplicated Ask-stock conversation (`proactive_chat:<id>`, title "Proactive
  alert · <title>") with the message as an assistant turn plus proactive
  metadata, evidence and stock context, then navigates to `/chat?session=...`;
  event and monitor-plan messages with a stock code offer one-click "Add to watchlist"; OTC fund messages are recognized as `fund:<6-digit code>` and
  added to the watchlist under that marker, while unrelated parenthetical terms
  in the body are not mistaken for symbols. The full list is no longer a
  full-screen modal; only the message detail uses a side drawer;
- Read state is stored server-side in `proactive_inbox_reads`; the bell and list
  share one 60-second unread polling loop;
- Notification deep links (`AGENT_PROACTIVE_NOTIFY_BASE_URL`) carry
  `?inbox=<id>`, which redirects to `/inbox?message=<id>` and opens the matching
  message; `/inbox?message=<id>` is also supported directly;
- Rule-based alert triggers remain on the Alerts page, while proactive reminders
  and task results live in Messages.

Proactive messages stay stored in `proactive_messages` and are not written into chat sessions automatically. Clicking "Continue in chat" idempotently creates or reuses a `proactive_chat:<id>` conversation, writing the assistant turn, metadata, session title and active-stock context in a single SQLite write transaction (all-or-nothing, without overwriting existing session state on retries) so follow-up questions keep the full context.

API:

```text
GET  /api/v1/inbox/messages?type=&unread_only=&page=&page_size=&id=  # returns items / total / unread_count / counts (total, unread, per-type)
GET  /api/v1/inbox/unread-count
POST /api/v1/inbox/read
POST /api/v1/inbox/unread
POST /api/v1/inbox/read-all
POST /api/v1/inbox/messages/{id}/chat            # create/reuse an Ask-stock session seeded with this message
```

## Shared capabilities

- **Risk profile**: `AGENT_RISK_PROFILE_*`; respected by chat, event analysis
  and weekly review;
- **Notification policy**: each capability has its own `*_NOTIFY` switch;
  `AGENT_PROACTIVE_NOTIFY_MIN_SEVERITY` sets the minimum severity,
  `AGENT_PROACTIVE_NOTIFY_ROUTE` selects the route type,
  `AGENT_PROACTIVE_NOTIFY_RETRIES` controls retries, and
  `AGENT_PROACTIVE_NOTIFY_BASE_URL` appends the in-app deep link;
- **Quiet hours**: with `AGENT_PROACTIVE_QUIET_HOURS=22:00-08:00` messages are
  still stored in the inbox but not pushed;
- **Settings page**: all proactive assistant options are available under
  "System settings → Agent settings";
- **Opportunity scan refresh**: when `AGENT_OPPORTUNITY_SCAN_REFRESH=true`, a
  missing or stale snapshot triggers a screening re-run first;
- **Per-account profiles**: `AGENT_RISK_PROFILE_ACCOUNTS_JSON` can override the
  concentration check per `account_id` for the weekly review;
- **Trading-day guard**: with `AGENT_PROACTIVE_MARKET_GUARD=true` (default),
  proactive tasks only run on A-share trading days; event analysis is further
  limited to trading hours plus one hour after close;
- **Cost guard**: `AGENT_EVENT_ANALYSIS_MAX_PER_DAY=20` caps daily event
  analysis LLM calls; 0 means unlimited, manual runs are not capped;
- **Retention**: `AGENT_PROACTIVE_RETENTION_DAYS=90` prunes expired run records
  and read markers; 0 keeps them forever;
- **Independent data refresh**: with `AGENT_DATA_REFRESH_ENABLED=true`, the
  screening snapshot and hotspot cache are refreshed at 08:40/15:40 so the
  opportunity scan can use fresh data;
- **Concurrent scans**: `AGENT_PROACTIVE_SCAN_CONCURRENCY=4` controls how many
  threads read quotes and daily bars for the brief/event scans;
- **Event news**: with `AGENT_EVENT_ANALYSIS_NEWS_ENABLED=true`, event analysis
  includes up to 3 real news items;
- **Inbox actions**: event details can add the stock to the watchlist; OTC funds are added as `fund:<6-digit code>`, and failures surface an error while keeping the action retryable;
- **Dedup**: daily brief and opportunity scan use date + time slot; weekly
  review uses ISO week; events use the event key;
- **Audit**: daily brief and opportunity scan runs are recorded in
  `proactive_brief_runs`; events in `event_agent_runs`.

## Requirements

- Scheduled tasks need the runtime scheduler: run `main.py --serve` or
  `main.py --schedule`;
- `--serve-only` starts only the web service without the scheduler; use the
  manual endpoints in that mode;
- Manual endpoints live under `/api/v1/agent/proactive/*`:
  - `brief/preview|run`
  - `events/preview|run`
  - `weekly/preview|run`
  - `opportunity/preview|run`

## Safety boundaries

- All content is auxiliary information, not investment advice;
- No automatic trading, no automatic changes to positions, alerts or config;
- High-risk writes still produce a confirmation proposal that the user must
  approve;
- Data source or model failures only degrade the affected section, never the
  main flow;
- Stale data is labelled explicitly (screening snapshot, hotspot cache).
