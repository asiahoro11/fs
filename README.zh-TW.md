# fs — 自架的檔案儲存系統，保留完整版本歷史

[English](README.md) · **繁體中文**

`fs` 是一套可以架在自己伺服器上的檔案管理系統：上傳下載、資料夾、依人設定權限、公開分享連結，以及**完整的版本歷史與一鍵還原**。
用 TypeScript 撰寫；資料庫可用 SQLite（內建 `node:sqlite`，不需編譯原生模組）或 PostgreSQL；檔案內容可放本機或任何 S3 相容的儲存服務。授權為 **AGPL-3.0**。

## 文件導覽

| 你想要… | 請看 |
|---|---|
| 學會怎麼使用（一般使用者、管理員） | **[使用手冊（含圖片）](docs/MANUAL.md)** |
| 在 Linux 伺服器上安裝、開放註冊、備份、升級 | [安裝與維運手冊](docs/INSTALL.md) |
| 用 Docker 安裝（含 OnlyOffice、PostgreSQL、HTTPS；最快：直接用發佈好的映像檔） | [Docker 安裝](docs/DOCKER.md)、[Releases](https://github.com/asiahoro11/fs/releases) |
| 設定 AI 助理、雲端同步 | [AGENT.md](docs/AGENT.md)、[GOOGLE-SYNC.md](docs/GOOGLE-SYNC.md)、[M365-SYNC.md](docs/M365-SYNC.md) |
| 線上編輯 Word / Excel / PowerPoint | [ONLYOFFICE.md](docs/ONLYOFFICE.md) |
| 改用 PostgreSQL | [POSTGRES.md](docs/POSTGRES.md) |
| 接公司帳號（LDAP / Active Directory）或 OpenID Connect | [SSO.md](docs/SSO.md) |
| 環境變數完整清單、API、運作原理（英文） | [README.md](README.md) |

## 主要功能

- **檔案與資料夾**：上傳、下載、重新命名、移動、多選、拖曳；可整個資料夾上傳，保留資料夾結構。
- **大檔案**：超過 8 MB 自動分段上傳（tus 協定），斷線自動重試、可暫停與繼續，關掉分頁後重選同一個檔案也能接續。
- **版本歷史**：每次上傳同名檔案或在線上編輯後儲存，都會新增一個版本。**還原是非破壞性的**——還原會新增一個「內容與舊版相同」的新版本，歷史永遠不會被改寫，還原本身也能再還原。
- **分享**：分享給指定的人（可檢視／可編輯）、分享給群組，或建立公開連結（可設密碼與到期日、可隨時撤銷）。
- **群組**：任何人都能建立群組；支援**巢狀群組**，以及由管理員設定的群組**儲存層級**。
- **垃圾桶**：刪除先進垃圾桶，可還原；永久刪除才真正移除。可勾選多個項目一次還原或永久刪除，也能一鍵清空。
- **線上編輯**：文字類檔案（txt、md、json、csv、程式碼等，1 MB 以內）有內建編輯器，並防止多人同時修改時互相覆蓋；接上 OnlyOffice 文件伺服器後，Word / Excel / PowerPoint 也能在瀏覽器多人共同編輯。
- **帳號安全**：二步驟驗證（TOTP，相容 Google / Microsoft Authenticator、1Password 等）與一次性備援碼；註冊審核制（管理員通過後，新帳號需先綁定驗證器 App）；忘記密碼信（需設定 SMTP）；可用**登入 ID 或電子郵件**登入（ID 由使用者設定一次，之後由管理員更改）。
- **管理後台**：主機狀態（CPU／記憶體／磁碟儀表、健康檢查與警告）、使用者管理（儲存上限、角色、停用、全部登出、重設密碼與二步驟、刪除、審核申請）、群組儲存層級、稽核紀錄、總覽與維護工具。
- **單一登入**：LDAP / Active Directory 與 OpenID Connect（Entra ID、Okta、Keycloak、Google…），在網頁「管理後台 → 進階設定」點選設定，儲存立即生效。
- **雲端同步**：資料夾與 Google Drive、OneDrive 雙向同步（大檔分段傳送、衝突兩份都保留），可分享給群組，管理員可限定哪些群組能用。見 [Google](docs/GOOGLE-SYNC.md)、[OneDrive](docs/M365-SYNC.md)。
- **AI 助理**：用 Telegram、Discord、LINE 對機器人下指令（文字或語音），AI 只能在你授權的資料夾內動作，刪除一定要你按確認；可傳照片或檔案請它整理成 Word／PDF；支援 Claude、OpenAI、Gemini、OpenRouter 與自架的 OpenAI 相容服務，每個人也可以用自己的 AI 帳號；也能接外部 AI（MCP）。見 [AGENT.md](docs/AGENT.md)。
- **其他**：配額（含舊版本與垃圾桶）、版本保留政策、登入與分享連結的速率限制、繁體中文與英文介面。

## 快速開始（試用）

需要 **Node.js 22.13 以上**。

```bash
git clone https://github.com/asiahoro11/fs.git
cd fs
npm install
npm run build        # 建置網頁介面（apps/web/dist）
npm start            # 開啟 http://127.0.0.1:3000 ，資料放在 ./data
```

用瀏覽器開啟 `http://127.0.0.1:3000`，**第一個註冊的帳號會自動成為管理員**，不需要審核。

正式上線（systemd、HTTPS、備份）請看 [安裝與維運手冊](docs/INSTALL.md)；想用容器請看 [Docker 安裝](docs/DOCKER.md)。

開發常用指令：

```bash
npm test             # 後端與儲存層測試（SQLite）
npm run test:pg      # 同一套測試跑在 PostgreSQL（內建 PGlite）
npm run lint
npm run typecheck    # 後端與網頁
```

## 常用設定

用環境變數設定（正式環境通常寫在 `~/fs.env`，格式見 [安裝手冊](docs/INSTALL.md)）。完整清單請看 [README.md](README.md)。

| 變數 | 預設 | 說明 |
|---|---|---|
| `FS_DATA_DIR` | `./data` | 資料庫與檔案內容的位置 |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | 監聽位址 |
| `FS_MAX_UPLOAD_BYTES` | 5 GiB | 單一檔案大小上限 |
| `FS_ALLOW_REGISTRATION` | `true` | 是否開放自助註冊（第一個帳號永遠允許，並成為管理員） |
| `FS_REGISTRATION_APPROVAL` | `true` | 新註冊需管理員審核，通過後須先綁定驗證器 App；`false` 為開放註冊 |
| `FS_DEFAULT_QUOTA_GB` | `0` | 每人預設儲存上限（0 = 無限制），管理員可針對個人覆寫 |
| `FS_REQUIRE_2FA_ADMIN` | `false` | `true`：管理員必須先啟用二步驟驗證才能使用管理後台 |
| `FS_TRUST_PROXY` | `false` | 只有在反向代理會**覆寫** `X-Forwarded-For` 時才設為 `true` |
| `FS_PUBLIC_URL` | – | 信件裡連結用的網址；搭配 SMTP 可啟用通知與「忘記密碼」 |
| `FS_DATABASE_URL` | – | `postgres://…` 改用 PostgreSQL |
| `FS_STORAGE` | `local` | `s3` 改把檔案內容放到 S3 相容的儲存服務 |
| `FS_ONLYOFFICE_URL` / `FS_ONLYOFFICE_JWT_SECRET` | – | 啟用線上 Office 編輯 |
| `FS_LOCAL_LOGIN` | `true` | `false` 停用密碼登入與註冊（搭配單一登入） |

寄信用的 SMTP 設定（含密碼）請放在只有擁有者能讀的 `~/.fs-smtp`（權限 600），不要放進一般的環境變數檔，詳見 [安裝手冊 7.1](docs/INSTALL.md#71-審核通過後寄信通知選用)。

## 運作原理（重點）

- **內容定址儲存**：檔案內容以 SHA-256 為鍵，只存一份；相同的檔案與相同的版本會自動去重。
- **權限**：每個人有自己的空間；資料夾或檔案可授予其他人「檢視」或「編輯」，權限往下層繼承。只有擁有者能管理分享與連結。「沒有權限」與「不存在」一律回應 404，避免洩漏資訊。
- **分享連結**：隨機權杖（資料庫只存其雜湊），可選密碼與到期日、可撤銷；資料夾連結只能到達它自己底下的內容。
- **配額**：以「不同內容」計算，包含舊版本與垃圾桶，直到永久刪除；內容相同只算一次。別人上傳到你分享的資料夾的檔案，算在**你**的配額。
- **二步驟驗證**：密鑰以 AES-256-GCM 加密存放，備援碼只存雜湊。金鑰檔 `FS_DATA_DIR/totp.key` **必須與資料庫一起備份**。
- **版本保留（選用）**：`FS_VERSION_KEEP_LAST`、`FS_VERSION_KEEP_DAYS` 可限制保留的版本，被清掉的版本無法還原。

## 擴充（封閉版如何建構）

`@fs/core` 提供 `createContext`、`createApp(ctx, plugins)`、型別化的事件匯流排與 `BlobStore` 介面。
私有專案可以依賴 `@fs/core`、註冊外掛（額外路由、SSO、稽核紀錄、配額、搜尋…），並換上其他的 `BlobStore`（本機與 S3 已內建於本專案），完全不用修改核心。

## 已知限制與驗證狀況

請在依賴這些功能之前先知道：

- **一個資料庫只能搭配一個 `fs` 程序**：速率限制、下載連結、SSO 登入狀態與上傳暫存目前都是單一程序內的。
- **OnlyOffice**：只透過模擬的文件伺服器測試過，請在自己的環境實際驗證。透過公開連結目前只能**檢視**（不能編輯）Office 檔案。
- **單一登入（LDAP / OIDC）**：只對照程式內的模擬服務測試過，請先依 [SSO.md](docs/SSO.md) 的檢查清單驗證再依賴它。
- **PostgreSQL**：整套測試在兩種資料庫上都通過，也對真實的 PostgreSQL 16 跑過一次（含從 SQLite 搬移與併發上傳）；TLS 連線與其他版本尚未測試。
- **S3**：以程序內的模擬服務測試；也可以用 `FS_TEST_S3_BUCKET` 等變數對真實的儲存桶跑合約測試。

## 授權

[AGPL-3.0](LICENSE)。如果你修改後以網路服務的方式提供給他人使用，需要依授權公開你修改後的原始碼。
