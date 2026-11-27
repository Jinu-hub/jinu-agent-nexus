# jinu-agent-nexus — Architecture Overview

> **For whom:** Project owner and collaborators who want to understand *what
> exists* and *how data flows* without reading every source file.
>
> **For implementation details:** see `CLAUDE.md` (LLM dev guide),
> `README.md` / `README.eng.md` (setup & deploy), `ROUTING.md` (HTTP/FE tree),
> and `INSTANCE_DATA.md` (**shared vs personal** Durable Object / Vectorize data).

---

## What this system is

A **multi-instance-ready AI chat agent** on Cloudflare (Phase 1: per-browser guest):

- **Frontend** — React app (chat + side panels)
- **Backend** — one **ChatAgent** DO + one **MyMemory** DO per instance name (`guest_*` or future `userId`; system `"default"` for shared/cron)
- **AI** — Workers AI by default; optional AI Gateway for production
- **Storage** — DO SQLite (chat, personal prefs), R2 (skills, PDFs, voice),
  Vectorize (**shared** market/PDF embeddings), Supabase (shared Market Memory catalog)

**Data boundary:** personal = interests / chat / UI settings; shared = embeddings /
report chips / `topic_labels`. See [`INSTANCE_DATA.md`](./INSTANCE_DATA.md).

---

## UI layout

DAMI warm paper (cream + orange accent) is global — shell and report pages share `src/index.css` tokens.

```
┌────────────┬──────────────────────────┬──────────────────────────┐
│  Ask rail  │  DAMI chat               │  [Market][Memory]…       │
│  Topics +  │  • message list          │  One panel at a time     │
│  prompts   │  • input                 │  (dock lg+; drawer below)│
│  (xl+ dock)│                          │                          │
└────────────┴──────────────────────────┴──────────────────────────┘
 ChatHelperRail     src/chat/Chat.tsx         src/panels/*.tsx
                    ↑                           ↑
                    └──── useAgent (WebSocket + RPC) ────┘
                                    src/App.tsx
```

---

## End-to-end request flow

```mermaid
flowchart TB
  subgraph Browser["Browser (React)"]
    App["App.tsx"]
    Chat["Chat.tsx"]
    Helper["ChatHelperRail"]
    Panels["Panels (9 tabs)"]
    App --> Chat
    App --> Helper
    App --> Panels
  end

  subgraph Worker["Cloudflare Worker"]
    Index["worker/index.ts"]
    Route{"Path?"}
    Upload["POST /api/upload"]
    Screenshots["GET /screenshots/*"]
    AgentRouter["routeAgentRequest"]
  end

  subgraph DO["Durable Object: ChatAgent"]
    Think["Think (chat + workspace + session)"]
    Tools["getTools()"]
    Refresh["refreshAll() → state"]
    Think --> Tools
    Think --> Refresh
  end

  subgraph External["Cloudflare services"]
    R2["R2: boilerplate-bucket"]
    VDB["Vectorize: pdf-vectorstore"]
    MVDB["Vectorize: market-memory-vectorstore"]
    AI["Workers AI / AI Gateway"]
    Browser["Browser Rendering"]
  end

  Chat -->|"WebSocket + RPC"| AgentRouter
  Panels -->|"RPC (@callable)"| AgentRouter
  App --> AgentRouter

  Index --> Route
  Route -->|PDF| Upload --> DO
  Route -->|image| Screenshots --> R2
  Route -->|/agents/*| AgentRouter --> DO

  DO --> R2
  DO --> VDB
  DO --> MVDB
  DO --> AI
  DO --> Browser
  Refresh -->|"state sync"| Panels
```

---

## One chat turn (simplified)

```mermaid
sequenceDiagram
  participant U as User
  participant C as Chat.tsx
  participant A as ChatAgent (DO)
  participant M as Model (Workers AI / Gateway)
  participant T as Tools

  U->>C: Send message
  C->>A: WebSocket (agents SDK)
  A->>M: streamText + tool definitions
  loop Agentic loop (max 3 steps)
    M-->>A: tool call?
    A->>T: execute tool (server) or defer (client)
    T-->>A: result
    A->>M: continue with tool output
  end
  M-->>A: assistant text (stream)
  A-->>C: streamed chunks
  A->>A: refreshAll() — update panel state
  A-->>C: state broadcast
  C-->>U: rendered reply
```

**Client-side tools** (e.g. timezone): model asks → browser runs in
`Chat.tsx` `onToolCall` → result sent back to agent.

**Approval tools** (e.g. notifications): model asks → user clicks Approve/Reject
in `Message.tsx` → then server `execute` runs.

---

## Feature map

| Feature | UI (panel) | Main code | Where data lives |
|---------|------------|-----------|------------------|
| Chat | Chat (center) | `worker/chat-agent/`, `src/chat/` | DO SQLite (messages) |
| Memory | Memory | session context block `"memory"` | DO SQLite (session) |
| Skills | Skills | R2 skill provider, `skills/*.md` | R2 `skills/` |
| Workspace files | Files | Think workspace tools (`read`, `write`, …) | DO SQLite |
| Tool list | Tools | `getTools()` + extension/MCP merge | In-memory snapshot in `state` |
| PDF / RAG | Sources | `uploadPdf`, `recall.ts`, `ingest.ts` | R2 `pdfs/`, Vectorize, DO `chunks` |
| My Market Notes | (API only) | `worker/notes.ts` | Workers KV (`NOTES`) |
| My Market Memory | (API only) | `worker/my-memory.ts` | DO SQLite (`MyMemory`) |
| Market Pulse poll | `/live` page | `worker/live-market-room.ts`, `src/live/` | DO state + SQLite (`LiveMarketRoomAgent`) |
| Supabase (prep) | `GET /api/supabase/health` | `worker/supabase.ts` | External Postgres (Market Memory) |
| Content briefs | `GET /api/briefs/today`, `GET /api/briefs/latest-date` | `worker/content-briefs.ts`, `market-date.ts` | Supabase `content_briefs` |
| Full reports | `GET /api/reports/today` | `worker/item-contents.ts` | Supabase `item_contents` via `content_briefs.target_id`; localize via `item_content_i18n` when `lang` ≠ primary |
| Market vectors | `POST /api/market-vector/ingest` · `/query` · `/clear` · `/cron/run` | `worker/market-vector.ts` + `market-vector-cron.ts` + `market-item-resolve.ts`; ingest batch = Settings ON series → mmi → item_contents (§21); Cron UTC 00:05/01:05 + Sunday 03:05 ko,en (§29 / §58) | Chunk+embed / chat search / clear → `MARKET_VECTOR_DB` (§14) |
| Topic labels | `POST /api/market-labels/resolve` · `/memory/topic-labels` | `worker/market-labels.ts` + MyMemory | Body-grounded Tags/Keywords display (B안); post-ingest |
| Report series catalog | Settings → Market Content; `GET /api/report-series` | `worker/report-series.ts`; opt-out in ChatAgent `disabled_report_series` | Supabase `report_series` |
| Market day (multi-series) | `GET /api/market/day`, `/api/market/latest-date`, `/api/market/adjacent-date` | `worker/market-day.ts` — `market_memory_items` + enabled `series_id` | Same-day tabs in Market panel when 2+ slots; chevrons jump to nearest published day |
| Market panel | Market tab | `src/panels/MarketPanel.tsx`, `ReportReader.tsx`, `src/lib/market-fetch.ts`, `use-market-day-data.ts`, `use-market-preferences.ts`, `market-suggestions.ts` | Home slim card (`SHOW_MARKET_WORKBENCH=false`): pulse/takeaway + brief body + report blurb + voice + reading CTA; Topics/Ask on helper rail; day/prefs/browse-date shared with that rail; full Brief/Voice/Report behind flag |
| Report page | `/daily-market-issues`, `/weekly-ai-issues` | `src/reports/ReportSurface.tsx`, `ReportForYou.tsx`, `ReportFullText.tsx`, `ReportChat.tsx`, `src/lib/report-pages.ts`, `src/lib/brief-format.ts` | Full-frame reader on `/api/market/day`; three depth tabs (`?tab=` brief / `for-you` / `full`) with the voice player above them; brief template reads `metadata` (`pulse` / `highlights` / `market_reaction` / `takeaway`); daily page may include weekly-market companion tabs; side chat scoped via `market_focus_series_id` |
| Report "For you" | `POST /api/market/for-you` | `worker/market-for-you.ts` + `for_you_summaries` in `worker/my-memory.ts` | Saved interests ∩ report keys by **target** (Tag OpenAI ↔ Company OpenAI); passages ≤5 → grounded LLM (What/Detail/Why); cached on (item, lang, interest-set + prompt-version hash) |
| Browser | Browser | `navigate.ts`, `screenshot.ts`, Puppeteer | Remote browser session + R2 screenshots |
| Schedules | Schedules | `setReminder.ts`, DO alarms | DO schedule store |
| Runtime tools | Extensions | `load_extension`, `worker_loaders` | Sandboxed worker per extension |
| MCP | MCP | `connectMcpServer`, etc. | External MCP servers |

---

## Custom tools (examples)

All live under `worker/tools/` and register in `getTools()` inside
`chat-agent.ts`.

| Tool file | Purpose | Runs on |
|-----------|---------|---------|
| `getCurrentTime.ts` | Current UTC time | Server |
| `getWeather.ts` | Weather via Open-Meteo | Server |
| `getUserTimezone.ts` | Browser timezone | **Client** (`Chat.tsx`) |
| `sendNotification.ts` | Browser notification | Server + **approval** |
| `setReminder.ts` | Schedule a reminder | Server (DO alarm) |
| `recall.ts` | RAG search over PDFs | Server (Vectorize + SQL) |
| `navigate.ts` | Open URL in browser | Server |
| `screenshot.ts` | Capture page → R2 | Server |
| `getTodayMarketBrief.ts` | Market-issue brief; `lang` = Settings `content_lang`. Chat often uses `beforeTurn` prefetch instead of a tool call | Server (Supabase) |
| `getTodayMarketVoice.ts` | Voice meta + play URL; listen UI = Market panel; same prefetch path | Server (Supabase + R2) |
| `getTodayMarketReport.ts` | Full report grounding (summary/excerpt/highlights + compact keywords); UI = Market panel Report; Topics = home helper rail | Server (Supabase) |

Built-in **Think** tools (not in `worker/tools/`): `read`, `write`, `edit`,
`list`, `find`, `grep`, `delete`, `set_context`, `load_context`,
`unload_context`, `load_extension`, …

---

## Backend layers

> Full path tree (single source): [`ROUTING.md`](./ROUTING.md). Summary below.

```
worker/index.ts          HTTP entry — routes only, thin
    │
    ├── /notes, /notes/:key  → Workers KV (My Market Notes)
    ├── /memory/*            → MyMemory DO SQLite (preferences / events / weights)
    ├── POST /api/upload     → ChatAgent.uploadPdf()
    ├── GET  /screenshots/*  → stream from R2
    ├── GET  /api/supabase/health → Supabase reachability probe
    ├── GET  /api/briefs/today → content_briefs (Seoul market_date)
    ├── GET  /api/briefs/latest-date → newest market_date with final brief
    ├── GET  /api/reports/today → item_contents (+ item_content_i18n by lang) via brief.target_id
    ├── POST /api/market-vector/ingest → item_contents → MARKET_VECTOR_DB
    ├── POST /api/market-vector/query → interest search (+ filters)
    ├── POST /api/market-vector/clear → delete report Vectorize chunks
    ├── POST /api/market-vector/cron/run → daily ingest Cron once
    ├── POST /api/market-labels/resolve → body-grounded topic labels
    ├── GET  /api/report-series → report_series catalog (Settings Content)
    ├── GET  /api/market/day → enabled series slots (brief/voice/report)
    ├── GET  /api/market/latest-date → newest market_date for enabled series
    ├── GET  /api/market/adjacent-date → nearest published day (prev|next)
    ├── /api/audio/* → content_audio Voice pipeline (+ GET /api/audio/today)
    ├── /agents/live-market-room-agent/market-pulse → poll room WS + RPC
    └── /agents/ChatAgent/default  → WebSocket + RPC
              │
worker/chat-agent/
    ChatAgent.ts           Class — Think config, lifecycle, @callable RPC
    configure-session.ts   Prompt + memory + skills context blocks
    tools-registry.ts      getTools() registration
    refresh-state.ts       Panel state → this.state
    rag.ts                 PDF ingest, delete sources
    browser.ts             Puppeteer session, Live View URL
    reminders.ts           Scheduled reminder callback
    panel-ops.ts           clear workspace, reset session
    types.ts               State + panel view types (shared with React)
    constants.ts           Initial state, static tool lists

worker/notes.ts          KV note API (personalization seed)
worker/my-memory.ts      MyMemory DO — preferences, events, weights
worker/memory-routes.ts  HTTP → MyMemory RPC
worker/ai.ts             Model routing (@cf/ vs AI Gateway)
worker/ingest.ts         Markdown chunking for RAG
worker/tools/*.ts        One tool per file
worker/chat-agent.ts     Re-export shim (legacy import path)
```

---

## Panel state sync

Panels do **not** fetch their own data. Flow:

1. `ChatAgent.refreshAll()` reads workspace, session, SQL, schedules, tools, …
2. Writes one object to `this.state` (`State` type in `chat-agent.ts`)
3. Agents SDK broadcasts state to all connected tabs
4. `App.tsx` passes `agent.state` into each panel component

Called after: cold start, every chat turn, and most `@callable` mutations.

---

## Cloudflare bindings (current)

| Binding | Resource name | Used for |
|---------|---------------|----------|
| `ChatAgent` | DO class | Stateful agent instance |
| `MyMemory` | DO class | Personalization SQLite (preferences / events / weights; prefs PK includes `category`) |
| `LiveMarketRoomAgent` | DO class | Market Pulse poll room — synced state + vote log |
| `NOTES` | Workers KV | My Market Notes (`/notes`) — personalization seed |
| `BUCKET` | `boilerplate-bucket` | Skills, PDFs, screenshots |
| `PDF_VECTOR_DB` | `pdf-vectorstore` (768-dim) | PDF Sources RAG |
| `MARKET_VECTOR_DB` | `market-memory-vectorstore` (768-dim) | Market report interest search (§14) |
| `AI` | Workers AI | Default models + PDF→markdown |
| `BROWSER` | Browser Rendering (remote) | Navigate / screenshot / Live View |
| `LOADER` | worker_loaders | Runtime extensions |

**Vars** (`wrangler.jsonc`): `ACCOUNT_ID`, `AI_GATEWAY_NAME`, `CHAT_MODEL`,
`EMBEDDING_MODEL`, TTS / `AUDIO_CRON_*`.

**Triggers:** Voice audio Cron `0 0 * * *` + catch-up `0 1 * * *` + Sunday
`0 3 * * SUN` (UTC; `script_ready` whose `market_date` is within the last 10
UTC days, oldest first, batch cap — empty pending is a no-op). Market vector
Cron `5 0` / `5 1` + Sunday `5 3 * * SUN` (still previous UTC day).

**Secret** (`.dev.vars` / production):
- `API_TOKEN` — Browser Live View + AI Gateway auth
- `LIVE_ROOM_TOKEN` (optional) — Market Pulse room gate
- `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (optional) — Market Memory

> R2 bucket still uses `boilerplate-bucket` from initial setup. Vectorize
> indexes were renamed to `pdf-vectorstore` / `market-memory-vectorstore`
> (Phase 0 §14). Empty legacy `boilerplate-vectorstore` may be deleted.

---

## Frontend file map

| Path | Role |
|------|------|
| `src/main.tsx` | React entry — pathname switch (`/live`, `/<report-series-slug>`, else shell) |
| `src/reports/ReportSurface.tsx` | Standalone report reading page — voice player + three depth tabs; header `ChromePrefs` → theme + `PATCH /settings` lang |
| `src/reports/ReportForYou.tsx` | "나를 위한 요약" tab — personalized summary + star chips that retune it |
| `src/reports/ReportFullText.tsx` | Full report markdown at article typography + section jump chips (`ReportToc`) |
| `src/i18n/` | Screen chrome ko/en (`messages.ts`, `ui-lang.tsx`); `ContentLangToggle` + `content-lang.ts`; pair with `ChromePrefs` / `ThemeProvider` (`src/lib/theme.tsx`); `content_lang` drives UI + Market Memory, not chat reply language |
| `src/App.tsx` | Layout (helper rail + chat + panels), `useAgent`, panel tabs (`hidden_panels` filter; panels dock `lg+`, helper dock `xl+`, drawers below), Settings Language + Market Content |
| `src/chat/Chat.tsx` | Shell chat — header report exits, `ChromePrefs`, DAMI intro empty state, helper/panel drawer toggles, composes `ChatParts` |
| `src/chat/ChatHelperRail.tsx` | Home left rail — Topics + Ask prompts for the Market browse day (shared date store); `xl+` docked, below `xl` a left drawer |
| `src/chat/HomeReportExits.tsx` | Home → `/<slug>` via category menus + landing cards (`REPORT_NAV_CATEGORIES`) |
| `src/chat/ChatParts.tsx` | Transcript + composer shared by shell and report pages |
| `src/chat/Message.tsx` | Message rendering, tool UI, approvals |
| `src/chat/Markdown.tsx` | Markdown in replies |
| `src/panels/*.tsx` | One panel per feature tab |
| `src/components/ui/` | Shared UI primitives |

---

## Adding something new (where to look)

| You want… | Start here |
|-----------|------------|
| New capability the LLM can call | `worker/tools/` + README "Adding a tool" |
| New right-side tab | `src/panels/` + `App.tsx` `PANELS` |
| New persistent panel field | `State` in `types.ts` + `refresh-state.ts` |
| Different AI model | `wrangler.jsonc` vars → `worker/ai.ts` |
| Onboarding / deploy steps | `README.md` |
| LLM implementation rules | `CLAUDE.md` |

---

## Related docs

| Document | Audience |
|----------|----------|
| `ARCHITECTURE.md` (this file) | High-level structure & flows |
| `CLAUDE.md` | AI assistants implementing features |
| `ROUTING.md` | HTTP / FE path tree (single source) |
| `README.md` | Setup, deploy, course-aligned how-tos |
| `README.eng.md` | English README |
| `WORK_NOTES_3.md` | Active work log (§35~) |
| `WORK_NOTES_2.md` | Archive work log (§11–§34) |
| `WORK_NOTES.md` | Archive work log (§1–§10) |
| `MERGE_STRATEGY.md` | Baseline overlay A/B/C |
