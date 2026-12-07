# AI 助理（agent）

讓你用手機聊天軟體（Telegram、Discord、LINE），或外部的 AI（Claude Code 等，經 MCP），在**你指定的資料夾內**讀寫檔案。
一切建立在「授權」之上：它最多只能做授權允許的事，每一步都記在操作紀錄。程式在 `packages/agent`，由 `apps/server` 載入；
沒有設定任何聊天軟體、也沒有建立金鑰時，它不會連到任何外部服務。

入口：側邊欄「AI 助理」（`/agent`，管理員改從「管理後台 → 進階設定 → 我的 AI 助理」進入）分兩個分頁：**AI 模型**（聊天軟體狀態、我自己的 AI 帳號）與**資料夾授權**（授權、配對碼、已連結的聊天室、外部 AI 金鑰、待確認的刪除、操作紀錄）。管理員到「管理後台 → 進階設定 → AI 助理設定」（也可直接開 `/agent/admin`）設定機器人 token 與伺服器共用的 AI 金鑰。

**資料表**：`agent_*` 與 `mcp_tokens`（啟動時自動建立）。從 fs_Pro 升上來的資料庫，舊的 `pro_agent_*` 表會就地改名，資料保留。LINE Webhook 網址改為 `/agent/line/webhook`（原本是 `/pro/line/webhook`）。

## 受限授權層

沒有 LLM、沒有聊天軟體，先把「agent 最多能做什麼」鎖死。之後的 Telegram / LINE / 語音只是在它上面接線。

- **授權（grant）**：由已登入（含兩步驟驗證）的本人建立，內容是「帳號 + 等級 + 一個資料夾」。
  等級 `read` < `write` < `delete`；有效期 1 分鐘～180 天（預設 30 天）；每人最多 20 個有效授權；隨時撤銷。
  **給的權限不會超過本人自己有的**（read 需 viewer，write/delete 需 editor）。
- **範圍**：只有該資料夾與其子孫。搬進、搬出、讀旁邊的資料夾都會被擋；垃圾桶內的項目視同範圍外。
- **每次呼叫**依序檢查：授權有效且帳號正常 → 等級足夠 → 所有涉及的節點在範圍內 → 才以本人身分呼叫 core（core 自己的權限、配額、版本照常生效）。
- **刪除要兩步**：`requestTrash` 只記錄「將要做什麼」；本人在聊天中同意後才 `confirm`。一次性、5 分鐘內、只有當初提出的那個授權能確認，
  確認時會**重新檢查**範圍與等級。只是移到垃圾桶，可還原；授權資料夾本身不能經由授權刪除。
- **寫入不覆蓋**：寫到已存在的檔名會新增版本（備註「Saved by agent」），舊內容留在歷史裡。
- **稽核**：成功與被拒絕的每次呼叫都記錄（動作、節點、簡短說明），**不記檔案內容**。已撤銷／過期的授權仍被使用也會留下一行。
- 只能讀文字檔（有大小上限，二進位一律拒絕）；工具集刻意只有：list、search、readText、mkdir、writeText、move、requestTrash/confirm/cancel。
  沒有分享連結、權限變更、清空垃圾桶、管理員功能。

管理 API（需登入）：`GET/POST /api/agent/grants`、`DELETE /api/agent/grants/:id`、`GET /api/agent/audit`。
程式用的入口：`createAgentTools(ctx)`（`src/agent/tools.ts`）。管理畫面見第 7 步。

## Telegram 文字操作

在第 1 步的授權層之上，加上 Telegram 機器人與 Claude。**預設關閉**，設定 `FS_AGENT_TELEGRAM_TOKEN`（或 `_FILE`）才會啟動。

```
手機 Telegram ─(長輪詢，不需對外開放連接埠)→ gateway ─→ assistant（Claude 工具迴圈）─→ createAgentTools(grant) ─→ core
```

**設定**（環境變數，金鑰建議用 `_FILE` 指向 600 權限的檔案）

| 變數 | 說明 |
|---|---|
| `FS_AGENT_TELEGRAM_TOKEN` / `_FILE` | 向 @BotFather 建立機器人取得。Telegram、Discord、LINE 至少設一個，agent 才會啟動（可同時開） |
| `FS_AGENT_DISCORD_TOKEN` / `_FILE` | Discord Bot token，見下方「Discord」 |
| `FS_AGENT_FILE` | 網頁（進階設定 → AI 助理設定）儲存的聊天軟體與 AI 設定檔，預設 `~/.fs-agent`；檔案裡的值蓋過同名環境變數 |
| `FS_AGENT_LINE_CHANNEL_SECRET` / `_FILE`、`FS_AGENT_LINE_ACCESS_TOKEN` / `_FILE` | LINE Messaging API 頻道的 Channel secret 與長期 Channel access token（兩個要一起設）。見下方「LINE」 |
| `ANTHROPIC_API_KEY` / `_FILE` | Claude API 金鑰（本機若已 `ant auth login` 可省略） |
| `FS_AGENT_MODEL` | 預設 `claude-opus-5-5`；想省錢可改 `claude-sonnet-5-5` |
| `FS_AGENT_EFFORT` | `low`～`max`，預設 `medium` |
| `FS_AGENT_STT_API_KEY` / `_FILE` | 語音轉文字服務的金鑰。**沒設就不處理語音**（回覆「語音功能尚未啟用」） |
| `FS_AGENT_STT_URL` | OpenAI 相容的服務網址，預設 `https://api.openai.com/v1`；Groq：`https://api.groq.com/openai/v1`；自架 whisper 伺服器也可 |
| `FS_AGENT_STT_MODEL` | 預設 `gpt-4o-mini-transcribe`（Groq 可用 `whisper-large-v3-turbo`） |
| `FS_AGENT_STT_LANGUAGE` | 語言提示，如 `zh`、`en`；留空由服務自動偵測（中英夾雜時較穩） |
| `FS_AGENT_VOICE_MAX_SECONDS` | 單則語音上限，預設 120 |
| `FS_AGENT_DAILY_UNITS` | 每個聊天室每天（UTC）的加權用量上限，預設 1,000,000（輸入 + 快取寫入 + 快取讀取÷10 + 輸出×5） |

**第一次使用**
1. 在 Telegram 找 @BotFather 建立機器人，把 token 放進設定，啟動伺服器。
2. 先到主網站登入，再開 **`/agent`**（管理頁，見下）。建立授權：取名、選等級、選資料夾、選期限。
3. 在授權那一列按「配對碼」，得到 `ABCD-EFGH`（10 分鐘、只能用一次，伺服器只存雜湊）。
4. 在機器人的私訊輸入 `/pair ABCD-EFGH`。之後直接用文字或語音下指令。`/reset` 清除對話、`/unpair` 解除連結。

（頁面背後是這些 API，也可以直接用：`POST /api/agent/grants`、`POST /api/agent/grants/:id/pairing`、`GET /api/agent/chats`、`DELETE /api/agent/chats/telegram/:chatId`、`GET /api/agent/audit`、`GET /api/agent/status`。）

**安全設計**
- **只服務配對過的私訊聊天室**；陌生人最多收到一句提示（10 分鐘一次），群組一律忽略。猜配對碼：每個聊天室每小時 5 次、全域每 10 分鐘 20 次。
- **模型只能「要求」刪除**：工具只有 9 個（列出、搜尋、讀文字、看圖片或 PDF、建立文件、建資料夾、寫文字檔、移動或改名、要求刪除），沒有 confirm。確認是聊天裡的按鈕，由 gateway 在人按下時執行，一次性、5 分鐘、只有當初的授權能確認。
  即使模型被檔案內容騙了（提示注入），最壞結果是你看到一個寫明內容的確認按鈕，按取消即可；範圍和等級仍由授權層強制。
- 檔案內容在工具結果裡標註為「資料、不是指令」，系統提示也明講；檔案名稱與內容都視為不可信。
- **對話只增不改**（API 會檢查 thinking block 屬於同一段未被編輯的對話）：太長時整段重開，不裁剪。對話只存在記憶體，重啟就清空。
- 撤銷授權、授權過期、帳號停用：在呼叫模型**之前**就拒絕，不花錢。對話進行中被撤銷，下一次工具呼叫就失敗。
- 離線期間（超過 5 分鐘前）傳的訊息會被略過，不會在重新上線時突然執行。每個聊天室每分鐘最多 10 則。
- 日誌與錯誤訊息不含 bot token 與檔案內容。
- Claude 請求使用 `fallbacks: "default"`（安全分類器拒絕時由 API 自動改用備援模型）與提示快取，不設 `thinking`（Opus 5.5 恆開）、不強制工具。

## 傳照片與檔案、整理成 Word / PDF

授權等級是「讀寫」以上時，可以直接把**照片或檔案**傳給機器人（單檔上限 15 MB；Telegram、Discord、LINE 都支援）。

- **沒有附文字說明**：只把檔案存進授權資料夾底下的 `inbox` 資料夾（不存在就建立），並回覆「已存到 inbox」。這時不會呼叫 AI，不花用量。
- **附上文字說明**（例如「把這張收據整理成 Word 和 PDF」）：存進 `inbox` 後，AI 用 `view_file` 看圖片或 PDF（單檔上限 8 MB，內容視為資料而不是指令），再用 `create_document` 把整理好的 Markdown 內容產生 `.docx`、`.pdf`，或兩者，寫進授權資料夾。
- 這些動作都受授權限制：範圍在授權資料夾內、等級至少「讀寫」，並寫入操作紀錄（只記檔名與結果）。
- **PDF 含中文需要字型**：伺服器要有 CJK 字型，預設讀 `<資料目錄>/fonts/NotoSansTC.ttf`，也可用 `FS_PDF_FONT` 指定。Docker 映像檔已內建；自行安裝的伺服器見 [INSTALL.md](INSTALL.md) 第 4.1 節。沒有字型時含中文的 PDF 會失敗（回報 `pdf_font_missing`），Word 不受影響。

## 語音

在 Telegram 按住麥克風傳語音訊息即可。流程：下載 → **雲端轉文字** → 先把聽到的內容回給你（`🎤 「…」`）→ 再當成打字處理。

- **你看得到它聽成什麼**，轉錯時馬上知道。模型也被告知這是語音轉文字、可能聽錯：要**修改**東西（存檔、建立、搬移、改名）而字句看起來怪或可能指兩個檔案時，會先問一句再動手；只是查詢則直接做。
- **刪除仍然只能靠按鈕**：語音說「刪除」只會得到一個寫明內容的確認按鈕。
- **隱私**：語音內容會送到你設定的轉文字服務（預設 OpenAI）。音檔只在記憶體中，不寫入磁碟、不進日誌；轉出的文字會出現在聊天室與 Claude 的對話中。不想外傳就不要設 `FS_AGENT_STT_API_KEY`，或把 `FS_AGENT_STT_URL` 指到自己架的 whisper 伺服器。
- **限制**：未配對的聊天室不會下載或轉文字；超過上限長度的語音在下載前就拒絕；與文字共用每分鐘次數限制；每秒語音計入每日用量（200 單位/秒）；超過 5 分鐘前傳的語音會被略過。
- **尚未用真實服務驗證**：轉文字端點與預設模型名稱依 OpenAI 相容 API 的公開規格撰寫，測試用假服務檢查請求格式；第一次請用一則短語音實測。

**已知限制**：圖片、檔案、一般音訊檔先忽略；對話在記憶體內，重啟會忘；一個授權只能綁一個聊天室（每個管道一個）；
`read_text_file` 單次最多讀 20 KB；管理頁只有繁體中文。

## 網頁管理畫面

開 `https://你的伺服器/agent`（要先在主網站登入；頁面沿用主網站的登入狀態，不另外存密碼）。

- **機器人狀態**：Telegram 是否啟用、語音是否啟用、使用的模型與 effort。沒設 token 時會說明原因，授權與配對碼仍可先建立。
- **授權**：列出名稱、等級、資料夾路徑、狀態與期限；每列可產生配對碼（大字顯示、倒數計時、一鍵複製 `/pair` 指令）或撤銷（要按兩次，第一次只是「上膛」）。資料夾被刪除時會標示。
- **建立授權**：名稱、三種等級（附白話說明）、資料夾選擇器（逐層瀏覽你自己的資料夾）、期限 1～180 天。預設等級是最安全的「唯讀」。
- **已連結的聊天室**：看是哪個聊天室綁在哪個授權，可一鍵解除。
- **操作紀錄**：機器人每次動作（含被拒絕的，附白話原因），可重新整理。

**這個頁面的安全設計**（因為頁面開著時持有登入權杖，XSS = 帳號被接管）
- 不用任何 `innerHTML` 之類的寫法，檔名、授權名稱、聊天室 ID 一律當純文字顯示（自動測試會掃原始碼，出現就失敗）。實測：資料夾名稱取成 `<img src=x onerror=alert(1)>` 只會原樣顯示成文字。
- 頁面自帶嚴格的 CSP（只允許自己的腳本與樣式、只能連回自己、禁止被嵌入）、`nosniff`、不送 Referer、不快取；HTML 沒有任何內嵌腳本或樣式。
- 頁面檔案本身是公開的（不含資料）；資料與所有動作都走需要登入的 API，並且只看得到自己的授權、聊天室與紀錄。

**已實際驗證**：用真的瀏覽器（Chrome）走過：未登入畫面、建立授權、資料夾選擇、配對碼、聊天室列表、撤銷（兩段式）、解除連結、操作紀錄；手機寬度與淺色／深色模式；主控台沒有任何錯誤或 CSP 違規。這過程也抓到並修正一個麵包屑顯示的 bug。

**第一次實測**：Claude API、Telegram、語音轉文字都還沒用真實金鑰驗證過。照 [docs/FIRST-RUN.md](docs/FIRST-RUN.md) 的清單跑一遍（約 30～40 分鐘），並把結果貼回來。

## LINE

用法和 Telegram 相同（文字、語音、配對碼、確認按鈕、授權範圍、稽核、每日上限全部共用）；管理頁的「已連結的聊天室」會顯示 LINE。兩個管道可以同時開。

**架構**：配對、指令、限流、語音、刪除確認按鈕的邏輯抽成與管道無關的 `src/agent/chat.ts`，Telegram（`telegram.ts`）與 LINE（`line.ts`）只負責把各自的事件與送訊息 API 翻譯過去，所以安全規則只有一份，兩邊不會各改各的。

**設定 LINE（一次）**
1. 到 LINE Developers（developers.line.biz）建立 Provider 與 **Messaging API** 頻道（需要一個 LINE 官方帳號）。
2. 「Messaging API」分頁：發行 **Channel access token（long-lived）**；「Basic settings」分頁取得 **Channel secret**。放進 `FS_AGENT_LINE_ACCESS_TOKEN_FILE` 與 `FS_AGENT_LINE_CHANNEL_SECRET_FILE`。
3. **Webhook URL** 設成 `https://你的網域/agent/line/webhook`，打開「Use webhook」，按「Verify」應顯示成功。**一定要是公開的 HTTPS**（家用主機可用 Cloudflare Tunnel、ngrok，或 core 的 Caddy 設定）。
4. 把「Auto-reply messages」與「Greeting messages」**關掉**（在 LINE Official Account Manager 的回應設定），否則 LINE 會自己插話。
5. 手機掃頻道的 QR code 加為好友 → 在網頁建立授權、產生配對碼 → 在 LINE 對機器人傳 `/pair ABCD-EFGH`。

**LINE 與 Telegram 不同的地方**
- **公開 webhook**：請求以 `X-Line-Signature`（用 Channel secret 對原始內容做 HMAC-SHA256）驗證，**驗證在其他任何處理之前**，不合就回 401、完全不看內容；內容上限 256 KB；先回 200，再慢慢處理（LINE 要求快速回應，模型很慢）。LINE 重送的同一事件（`webhookEventId`）只處理一次；超過 5 分鐘前的事件略過；群組與多人聊天室一律忽略；封鎖或刪除機器人會自動解除連結（再加回來要重新配對）。
- **回覆走免費的「回覆權杖」，備援才用推播**：同一個事件的訊息會合併成一次回覆（最多 5 則）。回覆權杖很快過期，若模型花太久，或訊息超過 5 則，剩下的改用**推播**，推播會計入官方帳號**每月訊息額度**（免費方案很少）。所以 LINE 上請讓任務小一點；額度用完時推播會失敗，日誌會寫 `HTTP 429 (You have reached your monthly limit)`。
- **按鈕**是 LINE 的 postback 按鈕：長度超過 160 字的確認問題會先完整送出，再附只有「請確認」的按鈕。LINE 沒有「提示氣泡」，按下後的結果改成一則訊息。按鈕不會在按下後消失，但每個確認只能用一次、5 分鐘內有效。
- **語音**是 m4a，一樣先轉文字、回顯、再執行。讀取中會顯示 LINE 的「…」載入動畫。
- 圖片、貼圖、檔案、位置先忽略。

## 連線設定（管理 → 進階設定 → AI 助理，只有管理員）與 Discord

在主網站以管理員登入，到「管理後台 → 進階設定 → AI 助理設定」（網址 `/agent/admin` 會直接開到這裡）。這裡設定 **Telegram、Discord、LINE 的 token，以及 Claude 的 API 金鑰／模型／強度**。儲存前會先向該服務驗證 token（錯的不會被存下），儲存後機器人立刻重啟。

**郵件（SMTP）、Google Drive／OneDrive 同步**用 core 自己的頁面：管理 → 進階設定。兩者共用同一個可熱更新的寄信器（`ctx.mailControl`）。

**設計：只看得到狀態，看不到已輸入的內容。** 頁面只會得到「已設定／未設定、來自設定檔還是環境變數」；已存的主機、帳號、密碼、token 一律不回傳，所以每個表單都是空白的預設值。LINE 要兩個欄位一起填；各聊天軟體彼此獨立，存 Discord 不會動到 Telegram。

- 設定存在擁有者專用（chmod 600）的檔案 `~/.fs-agent`（`FS_AGENT_FILE`）。檔案有存在時，**檔案優先於環境變數**；「清除／移除」後會退回環境變數。
- **Docker**：容器內的家目錄不會跟著容器保留，請把檔案放進資料卷，例如 `FS_AGENT_FILE=/data/.fs-agent`。
- 變更會寫入操作紀錄（只記「誰、何時、改了哪一組」，不記值）。

### Discord

只處理與機器人的**私訊**（伺服器頻道、群組一律忽略），不需要任何 Privileged Intent，也不需要對外開放連接埠（機器人主動連 Discord Gateway）。

1. Discord Developer Portal → New Application → Bot → Reset Token，複製 token（貼到 `/agent/admin` 或 `FS_AGENT_DISCORD_TOKEN`）。
2. OAuth2 → URL Generator 勾 `bot`，用產生的網址把機器人加到你自己有的伺服器（私訊需要與機器人共用至少一個伺服器）；Bot 頁的 **Allow direct messages** 保持開啟。
3. 在網頁建立授權、產生配對碼 → 在與機器人的私訊輸入 `!pair ABCD-EFGH`（也可用 `/pair`，但 Discord 的斜線指令框有時會攔截，所以多提供 `!`）。
4. 之後用文字或語音訊息下指令。刪除確認是訊息下方的按鈕，規則與 Telegram／LINE 相同（共用 `chat.ts`）。

與 Telegram 不同的地方：語音訊息走 Discord 的語音訊息附件（只從 Discord 自己的 CDN 下載）；按下按鈕後原訊息的按鈕會被拿掉，結果以新訊息回覆；離線期間（超過 5 分鐘前）的訊息會被略過。

## 每個人自己的 AI 帳號

每位使用者可在「AI 助理」頁的「我的 AI 服務」填入自己的 AI 帳號（Claude、OpenAI、Gemini、OpenRouter），之後**他自己的聊天室**就用這組金鑰回答，費用算在他自己的帳號；沒填就用伺服器的 AI（管理員在進階設定設定的那一組）。

- 金鑰用伺服器的加密金鑰加密後存在資料庫，儲存後不會再傳回網頁；「測試」按鈕會問 AI 一個極短的問題確認可用。
- 只提供位址固定的服務。**不開放自己輸入網址**（自架、Ollama 等仍是管理員在伺服器設定），否則使用者能讓伺服器去連任意位址，包括內網的機器。
- 換成另一家 AI 時，那個聊天室的對話會重新開始（不同服務的對話內容不能接續）。
- 每個聊天室的每日用量上限照舊計算。
- 外部 AI（MCP）不經過這裡：那是使用者自己的 AI 主動連進來。

## 外部 AI 連線（MCP）

讓 Claude Code、Claude Desktop 或其他支援 MCP 的 AI 直接讀寫你的檔案。它走的是**和聊天機器人完全相同的授權**：一把金鑰綁一個授權，所以資料夾範圍、權限等級（唯讀／讀寫／可請求刪除）、有效期限、撤銷、操作紀錄全部沿用，沒有另一套權限。

- **端點**：`POST /agent/mcp`（MCP 的 HTTP 傳輸，一問一答，沒有串流與 session）；`Authorization: Bearer fsmcp_…`。
- **建立金鑰**：在 `/agent` 授權列表按「**外部 AI**」→ 輸入名稱 → 建立。金鑰只顯示一次（伺服器只存雜湊），頁面會附上 Claude Code 的指令與 JSON 設定範例。每個授權最多 5 把；撤銷單一金鑰或整個授權，使用它的 AI 立刻失去存取。
- **工具**（依授權等級只列出能用的）：`fs_list`、`fs_search`、`fs_read_text`（唯讀）；`fs_mkdir`、`fs_write_text`（同名＝新增版本）、`fs_move`（讀寫）；`fs_request_trash`（可請求刪除）。
- **刪除一律要你確認**：`fs_request_trash` 只會登記請求；`/agent` 頁面上方會出現「等待你確認的刪除」，只有登入的你按「確認」才會移到垃圾桶（可還原），5 分鐘不處理就作廢。AI 沒有任何工具能自己確認。
- **安全**：金鑰與網頁登入互不通用；帶 `Origin` 的瀏覽器請求只接受自己的網址（防 DNS rebinding）；錯誤金鑰同一個 IP 5 分鐘內 20 次後暫停；每把金鑰每分鐘 120 次；請求本文上限 2 MB；工具錯誤只回代碼與簡短說明。
- **相容性**：支援協定版本 2025-06-18、2025-03-26、2024-11-05。Claude Code 可直接用 `claude mcp add --transport http`。**Claude Desktop 的「自訂連接器」要求 OAuth，這個端點目前只支援金鑰**，需透過 `npx mcp-remote`（頁面有範例）。這部分還沒用真實的 Claude Desktop 驗證過。
- **要用 HTTPS**：金鑰是 Bearer 憑證，請放在 HTTPS 後面（`FS_PUBLIC_URL` 設成 https 網址），不要在公開網路用明文 http。

## 主動通知

有人申請帳號（等待審核）時，除了郵件，也會傳到**管理員已配對的聊天室**（Telegram／Discord／LINE，各管道有開的都會收到）。第一筆立刻送，5 分鐘內的後續申請合併成一則摘要。管理員撤銷授權或過期就收不到。LINE 的推播會計入官方帳號每月訊息額度。

