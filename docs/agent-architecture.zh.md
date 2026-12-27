# Agent 架構與執行流程

> 狀態：as-built
>
> 最後更新：2026-12-28
>
> English: [docs/agent-architecture.md](./agent-architecture.md)
>
> 相關文件：[RAG 架構](./rag-architecture.zh.md)、[Workflow deployment](./workflow-deployment.md)

本文件先說明系統邊界，再沿著一則訊息走過接納、durable execution、approval 與 streaming。

## 1. 系統總覽

Agent 由 [Motoko](https://motoko.chia1104.dev) 執行。它的 durable runtime（`@chia1104/motoko-durable`）擁有對話、model 與 tool loop、approval、重試、compaction 與 event stream，全部存在 Postgres。本 repo 提供 agent 本身、外圍的 host，以及推進 session 步驟的 driver。Model 透過 pi-ai 存取。

目前有兩個 agent kind：

- `writing`：dashboard 的寫作 agent，僅限設定的 operator 使用。
- `public`：公開站的閱讀 agent，guest session 也能使用。

```mermaid
flowchart TB
    UI[apps/dash 或 apps/www<br/>agent-elements] --> API[packages/services<br/>oRPC agent service]
    API --> SVC[apps/service<br/>接納與讀取]
    API --> WF[apps/workflow<br/>推進執行]
    SVC --> M[Motoko durable runtime]
    WF --> M
    WF --> KIND[agent-writing 或 agent-public]
    KIND --> CONTENT[agent-content<br/>共用 read tools]
    M --> PG[(Postgres<br/>motoko 與 agent schema)]
```

| Layer                      | Owner                                                | 責任                                                             |
| -------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------- |
| 對話與執行                 | Motoko                                               | 訊息、run、tool call、approval、compaction、events               |
| Transport 與 orchestration | `packages/services`、`apps/service`、`apps/workflow` | Auth、oRPC、quota、workflow control 與 host ports                |
| Host bindings              | `@chia/agent-host`                                   | Kinds、設定、credentials、quota、tasks、usage                    |
| Runtime 支援               | `@chia/agent-runtime`                                | Models、tool 定義、telemetry、live channel、client 可見的內容    |
| 共用內容                   | `@chia/agent-content`                                | 唯讀部落格 tools、`ContentReadPort` 與 `ProfileReadPort`         |
| Domain                     | `@chia/agent-writing`、`@chia/agent-public`          | Agent、prompts、tools、tiers、model policy 與 domain ports       |
| Client                     | `@chia/agent-elements`                               | 建立在 `@chia1104/motoko-wire` 上的 session store、queries 與 UI |

## 2. Agent kind 與 host 邊界

`agent.session.kind` 是持久化的 domain discriminator。Session 請求由資料庫解析 kind，client 輸入只能用來確認；caller 無法用另一個 kind 的 tools 驅動既有 session。

一個 kind 是 `@chia/agent-host` 裡的一份 `AgentKindDefinition`，依 process 擴充：

- `AgentKindAdmitter`（`apps/service`）加上 `admit`：驗證附件、審查訊息，並把 kind 已知的資訊渲染成隨訊息給 model 的 context。
- `AgentKindExecutor`（`apps/workflow`）加上 `prepareRun`：以當下的 instructions 建立 agent、綁定 ports，並可回傳 `settle` 處理 kind 自己的紀錄。

兩個 process 建立的是同一個 Motoko agent，因此 tools、labels 與 tiers 一致；只有 executor 的那份帶有 instructions 與 ports。

oRPC context 收到由 eager `minTier` 與 dynamic definition loader 組成的 `agentFactory`，guard 可以在載入 domain package 或 provider SDK 前拒絕 caller。Module caching 由 dynamic import 提供，factory 不保存 definition registry 或 service cache。

`AgentKindService` 只包含所有 kind 共用的行為。未來 kind-specific procedure 應有自己的 `agent.<kind>.*` contract 與 port，而不是擴大 generic service。

### 存取模型

每條 agent route 先解析 `CallerTier`（`@chia/auth/tier`），再由 kind 與 session guard 比對 kind 的 floor 並驗證 ownership。Floor 是 definition 的 `minTier` 經 operator 的 `kind_config.min_tier` override 抬高後的值；override 只能抬高不能降低，kind 不會開放到程式碼沒有支援的 tier。

| Kind      | Definition floor | 內容可見性                     | 可變 domain state    |
| --------- | ---------------- | ------------------------------ | -------------------- |
| `writing` | `Root`           | 設定作者的草稿與已發佈內容     | 共用 draft 與 memory |
| `public`  | `Guest`          | 設定作者的已發佈內容與 profile | 讀者回報             |

`auth.session` 帶有 `access`：session 自身的 tier、dashboard 等級，以及每個 hosted kind 目前的 floor。前端據此決定要渲染什麼；guards 不讀它，每個請求都重新分級 caller。

Generic 層不攜帶 admin 身分。Writing binding 只在建立 content port 時讀設定作者；public binding 不會收到該身分或任何可寫 port。

Public kind 有共用 content-read tools，沒有 approval tier、memory 或 draft；web 是下文所述的授權。沒有自己 key 的訪客只能使用 kind 預設的 model；帶 gateway 或原廠 key 的訪客可以選該 key 能用的任何 model，因為費用由他們承擔。Run limits 限制 tool calls、輪數與時間。

`admit` 在 session 收下訊息前先審查。Public kind 會把訪客的文字與選取內容交給 `GuardProvider` seam（`@chia/ai/guard/provider`，未設定 `GUARD_PROVIDER` 時關閉）評分：注入或不當請求的機率達到 `GUARD_THRESHOLD` 時，請求以 `UNPROCESSABLE_CONTENT` 被拒且訊息不會儲存，因此無法影響後續的 run。Screen 在三秒後 fail open；這個 kind 的影響範圍由它的 ports 與額度界定，而不是由 guard 界定。調整門檻或問題措辭前後都要跑一次 `guard-eval`。

Host 只有在 operator 開啟 `webAccess`、已設定 guard provider，且 session 擁有者是已登入帳號（不是 guest）時，才會把 `WebPort` 交給 public kind。它的 `web_search` 與 `fetch_url` 是這個 kind 自己的工具，不是 writing kind 的：只有本次 run 搜尋回傳過的頁面才能讀取，因此訪客或被注入的頁面都無法把 fetch 指向自選的 URL；搜尋與讀取每次 run 都有上限，因為 Firecrawl 的請求不在 usage ledger 內；搜尋結果與頁面在 model 讀取前先通過 `checkDocument`，被標記或 guard 失敗時一律不提供；通過的內容會以隨機邊界包成不可信文字。聊天 markdown 會把 model 輸出的圖片改成先確認才開啟的連結，否則圖片會在未經同意下載入其 URL。

授權檢查兩次：訊息會收回它不提供的 tools，run 也只拿到被授權的 ports。

已登入的 session 擁有者也會取得 `ReportPort`，綁定該擁有者與 session。`report_issue` 每次 run 針對一篇已發佈文章寫入一筆 `feed_report`：段落、讀者的主張、model 的判斷，以及讀者或 model 能給出的修正文字，全部以引用文字保存，由 operator 審閱。它不會改動訪客讀到的任何內容，每位讀者每天可送出的回報數有上限。Guest 的 prompt 不帶這個工具，改為說明回報需要登入。送出回報會啟動一個 workflow：先執行 `report.triage` task，這是不帶工具、使用 house model 的單次呼叫，儲存判斷與經已發佈內文驗證過的精確替換建議，再以純文字 email 通知 operator。兩個步驟都不會碰 draft；triage 失敗時仍會寄出 email。

## 3. State

`agent.session` 記錄 session 屬於誰、如何執行；對話本身屬於 Motoko。

```text
agent.session                 擁有者、kind、設定，以及對話的位置
agent.writing_session         writing kind 的 extension row
agent.writing_session_draft   session 處理過的共用 drafts，各自記錄最後看到的 revision
agent.memory                  跨 session memory
agent.kind_config             operator 的 kind overrides
agent.task_config             operator 的 task overrides
agent.usage_ledger            provider call 成本帳本
agent.quota_config            quota 與 running limits
motoko.*                      對話資料，由 Motoko 自己的 migration 建立
```

每個 session 有自己的 Motoko instance，名稱是 `agent.session.instance`，裡面只有一個 Motoko session，即 `conversation_id`。所有權因此留在我們的 row 上：登入時搬移 guest 的 sessions 不需要動 Motoko，rewind 則是在 session id 不變的前提下換掉底下的對話。

`running_since` 標示 run 已被接納、尚未停止的 session，只供 running cap 與 `usage.me` 使用；session 是否忙碌由 Motoko 判斷。接納時寫入，driver 只在值仍是它看到的那個時清除，超過三十分鐘的標記會被忽略。

`db:migrate` 先跑我們的 migrations，再跑 Motoko 的。兩個 process 都會讀這兩個 schema，因此任一方部署前都要先 migrate。

## 4. 一則訊息

```mermaid
sequenceDiagram
    participant UI as Client
    participant API as oRPC agent service
    participant M as Motoko
    participant WF as agentSessionWorkflow
    participant STEP as advanceAgentSessionStep

    UI->>API: sessions.events（保持開啟）
    UI->>API: sessions.submit
    API->>API: quota、model、admit、running cap
    API->>M: submit，回傳即已持久化
    M->>WF: 啟動 driver
    API-->>UI: 已接受
    loop 直到沒有事情可做
        WF->>STEP: advance
        STEP->>M: 一次 model request 或 tool call，並 commit
        M-->>UI: events
    end
```

### 接納

`submit`、`approve`、`continue` 與 `compact` 通過同樣的檢查：每週 quota、caller 可用的 model，以及 running cap 的空位。Run 進行中或等待 operator 時不接受新訊息。Session 執行時的設定（model、thinking level、輪數與 tool call 上限、tools）隨每則訊息帶入，因此沒有指定 model 的 session 會採用 kind 當下的預設值。

訊息照 operator 輸入的原文儲存，另帶一份只有 model 讀得到、排在原文之後的 `context`：先是 `<context-…>` 區塊（時間、drafts 狀態、已保存的 memory 與 lessons，以及附件引述的內容），slash command 再加上展開內容的 `<command-…>` 區塊。同一則訊息的標籤共用一個隨機後綴，引述的讀者文字或網頁因此無法提前關閉或偽造標籤。`details` 保存給 client 的帶 label 附件。Context 跟著它的訊息留下來，所以每次 request 都是前一次的延伸，provider 的 prompt cache 能持續命中。穩定的文字（規則、skill index、approval posture、作者 profile）是 agent 的 instructions，每個 step 重新建立；Motoko 只把其中變動的部分送給 model。

`requestId` 讓 submission 具冪等性；重送同一個 id 也會重新啟動遺失的 driver。

### Driver

任何讓 session 有事可做的操作都會啟動一個 `agentSessionWorkflow`。它透過 `advanceAgentSessionStep` 反覆呼叫 `advance`，直到 Motoko 回答 `done` 或 `park`；Motoko 要求等待 provider 重試時則 sleep。每次 advance 都先 commit 才進行下一步，因此 step 可以放心重試，當機最多損失進行中的那次 request。被中斷的 tool 只有宣告 `replay: "safe"` 才會重跑，其他的會告知 model。同一個 session 有兩個 driver 時，step 不會 commit 兩次，但同一個 request 可能送出兩次，因此一個 run 只配一個 driver。

Step 載入 row、kind 設定與 caller 的 keys，請 kind 執行 `prepareRun`，並記錄每次 request 的成本。Run 停止時交給 kind `settle`、把失敗原因寫入 log，並清除 running mark。Session title 在第一次 run 旁邊由獨立的 step 產生。

Process 當掉時，它的 workflow run 會在 World 的 lease 到期後被接手。按下停止不需要等到那時：它啟動的 driver 會在數秒內結束該 run。

### Run limits

| Limit          | 達到時的結果                                         |
| -------------- | ---------------------------------------------------- |
| `maxToolCalls` | 後續 calls 不會執行，並要求 model 以現有結果回答。   |
| `maxTurns`     | 超過這麼多輪 tool 後以 `budget_exhausted` 結束 run。 |
| `maxRunMs`     | Requests 與 tool calls 累計達到此時間後結束 run。    |

沒有得到回答就結束的 run 可以用 `sessions.continue` 接續。

## 5. Approval 與停止

Tool 是否需要 approval 由 agent policy 依 tier 決定。Gated call 先通過 tool 的 `check`，擋下不該拿去問 operator 的呼叫，接著 park 該 run：driver 結束，記憶體中沒有任何東西在等待。決定只寫入一次並啟動 driver，由它執行該 call，或把 operator 的說明交給 model。Session `auto_approve` 上的 tiers 不詢問直接執行；每個 call 到達時都重新讀取 row。

`commit_draft` 會指明要 commit 的 draft revision。Operator 核准的是該 revision，因此期間被修改過的 draft 在執行時會被拒絕，apply service 也會在 row lock 下再次檢查 content hash。

`sessions.abort` 標記該 run 並通知正在推進它的 process，取消 provider request 與 tool 的 signal，並保留已串流的回覆。停止所啟動的 driver 會給進行中的 request 三秒自行結束該 run，之後才代為結束，因為原本的 driver 可能已死。它帶著所停止 run 的執行標記，所以較新的 run 會留給該 run 自己的 driver。

## 6. Events 與 streaming

Session 顯示在畫面上時，client 持續以 `sessions.events` 追蹤。第一批是到目前為止的完整對話，之後都是即時事件，每批都帶有可供接續的 cursor。Events 是 Motoko 的（`@chia1104/motoko-wire`），client 以 `applyEvent` 折疊，歷史與即時事件走同一條路徑。

`presentEvent` 是儲存事件與 client 之間的關卡：Motoko 的 `publicEvent` 以自己的用語取代 provider、host 與 tool 的錯誤文字，失敗的 run 以 `AgentErrorKind` 作為 `code`，tool `details` 會被截短。Provider 的原文經由 driver 的 `onReport` 進入 log。

即時事件透過 Postgres NOTIFY（`createPostgresLiveChannel`）從 `workflow` 傳到 `service`，通知送出期間累積的事件會合併成一批。遺失通知不影響持久化資料，reader 會回到 store 讀取。Cursor 帶有對話 id，因此在 rewind 之後接續的 client 會收到 `stream:reset` 並從頭開始。

## 7. Compaction、rewind 與 fork

| 操作    | 行為                                                                            |
| ------- | ------------------------------------------------------------------------------- |
| Compact | Context 接近上限或被要求時，由 Motoko 以 session 的 model 摘要較舊的部分。      |
| Rewind  | 把某則訊息之前的歷史 import 到新的 instance，session 改指向它，舊的刪除。       |
| Fork    | 把到某則訊息為止的歷史 import 成新 session。Kind state 透過 `state.fork` 複製。 |

Rewind 與 fork 讀取 instance 的 export，而 Motoko 只對已結束的 session 提供，因此 run 進行中或等待時兩者都會被拒絕。

Kind state 不隨對話做版本控制。Rewind 保留目前的 drafts；fork 複製 session 的 draft references，兩個 session 繼續處理同一批共用 rows。

## 8. Identity、models 與 usage

### Guest identity

通過 captcha 會替 guest 建立真正的 user row（`is_anonymous`、沒有 email），因此 guest 能擁有 sessions 與 usage。Guest 以 provider 登入時，`adoptGuest` 會先用 `transferAgentOwnership` 搬移這些資料再刪除 guest row，登入不會重置 quota。

一般 session guard 仍要求登入帳號；agent routes 透過 `callerPolicy` 明確接納 guest caller。

### Models 與 credentials

Model ref 同時指明 provider 與該 provider 的 id（`vercel-ai-gateway` + `anthropic/claude-sonnet-5`，或 `anthropic` + `claude-sonnet-5`），因此也指明由誰付費。Gateway 使用 house key，或 caller 自帶的 gateway key；原廠 provider 只存在於 caller 自己的 key 上。

`service` 不解密任何 key：密文隨它啟動的 driver 一起傳遞，只有 step 會讀取，並據此建立 `Models`。每次 request 前 step 都以手上的 keys 重新檢查 kind 的 model policy，因此以 caller 的 key 選的 model 不會改用 house key 執行。每個 domain 擁有自己的 model policy；one-shot task 一律使用 house gateway key。

Session row 只在 caller 選過 model 時才指名 model；`null` 表示每則訊息都讀取 kind 當下的預設值，operator 的修改會在下一則訊息生效。Session 指定的 model 已離開 catalogue 或 caller 的 keys 無法使用時，訊息會被拒絕，client 則提供其他選擇。

### Usage ledger 與 quota

每次被計費的 provider call 都建立一筆 `agent.usage_ledger`，包含 runs、compaction、title 與 lesson extraction。成本以整數 micro-dollar 與 provider ID 保存；house spend 與 BYOK spend 共用一本 ledger，以 filter 區分。Session 刪除後 ledger 仍保留。

Usage 記錄採 best-effort，不在 response critical path。Insert 失敗會寫 log，最多漏記一次 call，且對使用者有利。

`Root` 不受限制。其他 tier 共用每週 house-spend allowance 與 running cap。接受任何 model call 前都先檢查 quota；會啟動 run 的操作另取 per-user advisory lock，再統計該 caller 其他執行中的 sessions。

額度是 soft limit：尚有餘額時可以開始一個 call，最多超出該 run 的 bounded cost。

## 9. Writing domain 與 memory

Writing kind 組合 host-owned ports：

| Port          | 責任                                   |
| ------------- | -------------------------------------- |
| `ContentPort` | 讀取作者內容、套用 draft、發佈。       |
| `WebPort`     | 透過 Firecrawl 搜尋與抓取頁面。        |
| `GitHubPort`  | 讀取 kind config 允許的 repositories。 |
| `MemoryPort`  | 持久化與檢索跨 session memory。        |
| `DraftStore`  | 以 CAS 讀寫作者的共用 drafts。         |

只有 commit-tier tool 會寫入正式 feed，且需要 approval。Draft 與 memory write 可逆。破壞性刪除與圖片上傳不提供給 agent。

Web search 只回 snippets；`fetch_url` 抓取單一頁面，並透過 `MemoryPort` 記錄來源。模型只看到頁面開頭的固定長度；被截斷的結果會附上 source memory 的 id 與未完整顯示的 heading path，其餘內容透過 `get_memory` 讀取，不需要重抓。Host port 接收該 call 的 abort signal。Domain package 不直接執行 outbound fetch。

### Connectors

一個 connector 就是 agent 讀取的一個外部系統：`@chia/agent-writing/ports` 裡的一個 port、`WritingToolContext.connectors` 底下的一個必填 key、以它命名的一組 tool，以及 kind config 裡由操作者設定的範圍。沒有 connector registry；新增一個 connector 就是新增一個 port，host 沒綁定就無法準備 run。GitHub 是第一個：`github_*` tools 只讀 `githubRepos` 列出的 repositories，host port 在任何請求前先檢查 allowlist，一個 step 內解析過的 ref 會釘在該 commit，讓 tree 與檔案一致、引用帶 sha。Octokit instance 由 `@chia/integrations/github/client` 以參數接收 token 建立，只有 `apps/workflow` 持有它。

### 共用 draft

`feed_draft` 是一篇文章的 working copy，由 dashboard 編輯器、MCP tools 與 writing agent 共用。一個 feed 最多一份 draft；沒有 feed 的 draft 就是尚未建立的新文章。`feed` 只在 draft 被 apply 時改變，因此 draft 寫入不會觸發 feed indexing。

每次寫入都在同一個鎖住 draft 列的 transaction 內完成，前提是逐欄位檢查，而不是比對整份 draft 的 revision：patch 帶著呼叫端最後看到的各欄位值，欄位仍是該值就寫入，已經等於新值就略過，是其他值則整筆以 `CONFLICT` 拒絕。因此一筆寫入可以與另一個寫入者對不同欄位或語言的修改並存。編輯器把內文以自己 diff 推導出的精確 edits 送出，放置在當前文字上，所以同一份內文不同段落的兩個修改都會落地；儲存成功、watch 到變更或寫入被拒絕之後，它把本機修改接到 draft 目前的內容上，只有雙方都改過的欄位才詢問 operator。無法提供基準值的呼叫端（例如 MCP 的 update 工具）以 `expectedRevision` 保護整次呼叫。Agent 的 `edit_draft_content` 與 `replace_section` 都是在鎖內對當前 body 做字串替換：先精確比對，再依序忽略行首尾空白與彎引號、破折號的字型差異（`@chia/utils/text` 的 `MatchMode`），但不放寬字詞內容；section 以 `@chia/ai/embeddings/markdown` 從解析後的 body 得到的 heading path 定址；`write_draft_content` 以 model 看過的各欄位內容為前提（讀取會取代這份 view，寫入只加入它寫的欄位），寧可失敗也不覆蓋 model 沒讀過的 operator 修改。`feed_draft.content_hash` 是 draft 內容的身分，`revision` 只負責排序。`feed_draft_revision` 的每一列都是不可變的快照，分兩種。Apply 就是 commit：該列在寫入 feed 的同一個交易內建立，`feed_draft.applied_revision_id` 指向它，draft 的 hash 與該 commit 不同就代表有未套用的變更。Apply、restore 與 discard 都以 `expectedHash` 為前提。Safety point 由寫入路徑自行保留：寫入者換手、最新一列已超過十分鐘，或整份 draft 即將被取代時，先保留即將被取代的狀態，因此相鄰兩列之間只有後一列的 author 寫過。未釘選的 safety point 每份 draft 有上限；commit 與已釘選的列永不修剪。

Agent 不綁定任何 draft。每個 draft tool 都帶 `draftId`：`list_drafts` 與 `open_draft` 負責找到或建立，operator 則以 prompt 附件（`{ type: "draft", id }`）交付。Kind 的 `admit` 在訊息儲存前驗證附件，把它們渲染進訊息的 context，並在 `details` 標上 label。Client 端由 `@chia/agent-elements/context` 讓 host 頁面登記目前開啟的記錄；session store 會把這些記錄附在每一則 prompt、建議提問與 slash command 上，operator 不論從哪個入口起 turn，model 都看得到開啟中的 draft。同一個 host 也透過 `onToolEvent` 收到 session 的 `tool:start` 與 `tool:end`，編輯器據此顯示 agent 正在對開啟中的 draft 做什麼，並在 draft-tier 呼叫結束時立刻重新讀取；`feeds.draft:watch` 走 Postgres NOTIFY 仍是該列的權威來源，因為 MCP client 與未掛載的 session 也會寫入它。

### 選取內容

`@chia/agent-runtime/attachment` 的 `agentAttachmentInputSchema` 是 prompt 可攜帶內容的唯一定義：以 id 指定的 `draft`、以 id 與 locale 指定的已發布 `feed`、以 id 指定的讀者 `report`，或帶著選取文字（上限 4000 字元）與來源的 `selection`。文章頁在掛載期間持續提供自己的 `feed`，就像編輯器提供 draft 一樣，因此在文章旁送出的每則 prompt 都帶著它，model 會把沒有指明其他對象的問題視為在問這篇文章。來源可以是編輯器裡的 draft（帶 locale 與行號範圍），或公開站上已發布的 feed（帶 locale 與 heading 路徑）。各 kind 的 `admit` 決定接受哪些：writing kind 接受 caller 擁有的 draft 並記錄到 session，也接受 report，但不改變其狀態，狀態由 operator 決定，向 agent 詢問一份 report 不會讓它在下次套用 draft 時被 resolve；public kind 接受已發布的 feed 與其中的選取，未發布的 id 會被拒絕。各 kind 把文字連同出處引述給 model，writing model 可把它原封不動交給 `edit_draft_content`，public model 可透過 `get_post` 讀取該節。選取文字不會與資料列比對：編輯器送出前先 flush autosave，model 也會重新讀取 draft。

公開站由 `@chia/agent-elements/selection` 量測 DOM 選取並浮出觸發按鈕與選單；粗指標（觸控）裝置上觸發按鈕改放在視窗底部，避開原生選取工具列。選單只提供固定問題，因為訪客的每週額度很小，段落加上已知的問題就是 model 需要的全部。編輯器則把項目掛在 Monaco 自己的右鍵選單上（precondition `editorHasSelection`），文字上方不再疊任何東西：預設動作直接送出一輪，另一項把選取附加到 composer 讓操作者自行提問。動作要嘛把選取提供為一次性的 context item（`once`，下一則 prompt 帶出後即撤回），要嘛在 context store 登記一筆 `AgentContextRequest`。掛在同一個 `AgentContextProvider` 下的 session 一旦能接受 prompt 就會送出待處理的請求，頁面因此能在 drawer 尚未開啟或 session 仍在 hydrate 時發起 turn。

`agent.writing_session_draft` 記錄 session 處理過的每份 draft，以及它透過訊息 context 或 tool 看過的最高 revision。下一則訊息的 context 列出 session 最近的 drafts，並逐份把「與該 revision 當時或之前最新保留狀態不同的欄位」列為 operator 的修改，讓 model 先重讀再編輯。寫入者換手時會保留被接手的狀態，所以 agent 最後寫過的 draft 會從它離開的那一刻開始比較。丟棄 draft 會刪除它與 session 的對應列；仍指名它的 tool call 會收到 not-found 錯誤。

### Memory lifecycle

`agent.memory` 保存三種資料：

| Kind     | 意義                                  | 啟用時機               |
| -------- | ------------------------------------- | ---------------------- |
| `source` | `fetch_url` 讀過的頁面，以 URL 為 key | 立即 active            |
| `fact`   | 模型保存的附來源結論                  | 立即 active            |
| `lesson` | Operator 教過的寫作偏好               | Operator 核准後 active |

所有 memory write 都經過 `packages/services/memory/write.service.ts`，並在需要時排程 RAG indexing。只有 live、active memory 會進索引。詳見 [RAG 架構](./rag-architecture.zh.md#6-agent-memory-resource)。

Source 以 `fetched_at` 記錄每一次抓取，`updated_at` 只在頁面內容改變時才會移動。Fact 與它的 source 共用 `source_url`；source 的 `updated_at` 晚於 fact 自己的 `updated_at` 時，fact 即為過期。過期狀態在讀取時推導，不另外儲存。兩者都會出現在每個 hit 與每次讀取中，模型因此知道頁面有多舊、哪個 fact 需要重新確認。系統不會定期重抓；只有某個 turn 再次抓取該 URL 時才會發現變更。

Fact 與 source 只透過可見的 `search_memory`、`get_memory` tool call 進入模型。訊息的 context 會列出本 session 已保存 memory 的受限識別資訊。Active lesson title 則固定加入，因為它們是 standing preferences。

Lesson 有兩個作者、一道閘門。Operator 糾正模型、附理由拒絕 commit 或說出常駐偏好時，模型在 turn 內以 `propose_lesson` 提案；其餘由 `memoryConsolidationWorkflow` 事後提案。兩者都以 `pending` 落地，未經人員審核的 model output 不會成為常駐 prompt instruction。提案可以取代一條 active lesson；核准時在同一個 transaction 裡封存被取代的那條，同一個偏好不會有兩個版本同時進 prompt；若那條已被另一個核准的修訂取代，核准會被拒絕。提案若修訂的是一條 pending lesson，則立即取代：pending 那條封存，新提案繼承它取代的 active lesson 與加強計數，一個偏好只有一個提案待審。`supersedes` 指向其他東西會被拒絕，並告知改怎麼做。之後的 session 若重複回饋到一條 pending lesson，run 會加強它而不是新增一條，待審清單依這個計數排序。

Workflow 是增量的。`agent.writing_session` 記錄上一次 run 讀到的 event cursor 與時間；一次 run 讀該 cursor 之後的 operator messages 與 assistant prose，加上那個時間之後 operator 在共用 drafts 上的修改（以相鄰保留狀態及 draft 現況之間的 line diff 呈現），排除 tool results 與訊息 context；寫入任何 proposal 之前先以 compare-and-set 比對讀到的水位線再推進，所以同一 session 上重疊的兩次 run 只會寫入一組。Writing kind 的 `settle` 在每次回答後排程一次 run：有 commit 就立即，否則等待閒置延遲，並取消上一次留下的等待中 run，所以每個 session 只有一個 run 在等。`feeds.draft:apply` 會為每個處理過該 draft 的 session 啟動一次 run，因此從編輯器或 MCP commit 也會閉環。Dashboard 也可以手動啟動。

### 內容可見性

Host 建立 `ContentReadPort` 時就固定 visibility：

- `author` 可讀設定作者的草稿與已發佈內容。
- `public` 只能讀已發佈內容，且不能擴大 filter。

Public kind 只收到 public port，不會收到內容寫入能力；`WebPort` 與 `ReportPort` 只會透過 §2 的授權交給它。它的 `ProfileReadPort` 以同樣方式建立：host 只列出設定作者已發佈的 profile rows，kind 將其渲染進 system prompt，而不是開放成工具。

## 10. Operator 設定

三種 override 分開保存：

| Source                | Row                  | 控制內容                                             |
| --------------------- | -------------------- | ---------------------------------------------------- |
| Agent kind definition | `agent.kind_config`  | 新 session defaults 與 kind-specific preferences     |
| `AGENT_TASKS`         | `agent.task_config`  | One-shot task 的 model、prompt 與 exposed parameters |
| Quota defaults        | `agent.quota_config` | Weekly allowance、time zone、running cap             |

Kind defaults 在建立 session 時複製，後續修改不影響既有 session。Kind `config` 在每則訊息與每個 step 重新讀取，因此 preference 立即生效。Tool tier、approval requirement、run limits 與 model policy 等安全邊界保留在 code。

Tasks 包含 title generation、lesson extraction、post summary 與 report triage，一律使用 house catalogue。Compaction 不是 task：由 Motoko 以 session 的 model 執行。

Admin write 在持久化前先依 code definition 驗證。API view 回傳 `default`、`override`、`effective`，dashboard 不需要重寫 resolution rules。

## 11. 新增 agent kind

1. 新增 `@chia/agent-<kind>`，包含 `defineAgent`、prompts、tools（`defineAgentTool`）、run limits、model policy 與 domain ports。需要讀部落格時組合 `@chia/agent-content`。
2. 只有 kind 需要持久化 state 時才新增 extension table。
3. 在 `@chia/agent-host` 撰寫 definition 與 `admit`、`prepareRun`；one-shot tasks 註冊到 `AGENT_TASKS`。
4. 在 `apps/service/src/agents/` 與 `apps/workflow/src/agents/` 綁定，使用一致的 `minTier` 與 dynamic loaders。

## 12. 參考位置

| 主題                                | 位置                                                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Models、tools、events、live channel | `packages/agent-runtime/src/`                                                                            |
| 共用內容 tools                      | `packages/agent-content/src/`                                                                            |
| Writing 與 public domain            | `packages/agent-writing/src/`、`packages/agent-public/src/`                                              |
| Kind definitions、quota 與 tasks    | `packages/agent-host/src/`、`apps/service/src/agents/`、`apps/workflow/src/agents/`                      |
| Generic oRPC agent service          | `packages/services/agent/`                                                                               |
| Driver                              | `apps/workflow/src/workflows/agent-session.workflow.ts`、`apps/workflow/src/steps/agent-session.step.ts` |
| Database schema 與 Motoko migration | `packages/db/src/schemas/agent.schema.ts`、`packages/db/migrate-motoko.ts`                               |
| 共用 client                         | `packages/agent-elements/src/`                                                                           |
