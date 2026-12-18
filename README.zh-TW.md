# fs — 自架的檔案儲存系統，保留完整版本歷史

> **版本說明：** 這個專案是社群版。單一登入、雲端同步、WebDAV 掛載、AI 助理與授權機制屬於 Pro 版，不包含在此版本中；本文件中描述這些功能的部分不適用。見 [docs/EDITIONS.zh-TW.md](docs/EDITIONS.zh-TW.md)。

[English](README.md) · **繁體中文**

`fs` 是一套可以架在自己伺服器上的檔案管理系統：上傳下載、資料夾、依人設定權限、公開分享連結，以及**完整的版本歷史與一鍵還原**；也能把檔案掛載成網路磁碟（WebDAV，Pro 版），並直接在瀏覽器新增空白的 Word、Excel、PowerPoint 或文字檔。
用 TypeScript 撰寫；資料庫可用 SQLite（內建 `node:sqlite`，不需編譯原生模組）或 PostgreSQL；檔案內容可放本機或任何 S3 相容的儲存服務。授權為 **AGPL-3.0**。

## 文件導覽

每份手冊都有繁體中文與英文兩個版本，開頭都有切換到另一個語言的連結。

| 你想要… | 繁體中文 | English |
|---|---|---|
| 學會怎麼使用（一般使用者、管理員），含圖片 | **[使用手冊](docs/MANUAL.md)** | [User manual](docs/MANUAL.en.md) |
| 在 Linux 伺服器上安裝：systemd、HTTPS 與反向代理（含 WebDAV 需要的設定）、第一次登入後在「進階設定」完成設定、開放註冊與寄信、備份與還原、升級與回滾、常見問題 | [安裝與維運手冊](docs/INSTALL.md) | [INSTALL.en.md](docs/INSTALL.en.md) |
| 從自己的電腦用 `deploy.sh` 部署、每日備份與還原 | [deploy/README.zh-TW.md](deploy/README.zh-TW.md) | [deploy/README.md](deploy/README.md) |
| 硬體需求：CPU、記憶體、磁碟建議 | [硬體需求](docs/HARDWARE.md) | [HARDWARE.en.md](docs/HARDWARE.en.md) |
| 更新：檢查新版本、一鍵更新、還原、發行更新 | [UPDATE.md](docs/UPDATE.md) | [UPDATE.md](docs/UPDATE.md) |
| 轉移到新主機：要搬什麼、還原、網址變更、切換檢查清單 | [轉移主機](docs/MIGRATION.md) | [MIGRATION.en.md](docs/MIGRATION.en.md) |
| 線上編輯 Word / Excel / PowerPoint（OnlyOffice） | [ONLYOFFICE.zh-TW.md](docs/ONLYOFFICE.zh-TW.md) | [ONLYOFFICE.md](docs/ONLYOFFICE.md) |
| 改用 PostgreSQL | [POSTGRES.zh-TW.md](docs/POSTGRES.zh-TW.md) | [POSTGRES.md](docs/POSTGRES.md) |
| 環境變數完整清單、API、運作原理 | – | [README.md](README.md) |

## 主要功能

- **檔案與資料夾**：上傳、下載、重新命名、移動、多選、拖曳；可整個資料夾上傳，保留資料夾結構；可按「新增檔案」直接建立空白的 Word、Excel、PowerPoint 或文字檔（名稱重複時不會覆蓋；文字檔建好就開啟編輯器，接上 OnlyOffice 時 Office 檔也是），見 [使用手冊 3.7](docs/MANUAL.md#37-新增空白檔案wordexcelpowerpoint文字檔)。
- **大檔案**：超過 8 MB 自動分段上傳（tus 協定），斷線自動重試、可暫停與繼續，關掉分頁後重選同一個檔案也能接續。
- **版本歷史**：每次上傳同名檔案或在線上編輯後儲存，都會新增一個版本。**還原是非破壞性的**——還原會新增一個「內容與舊版相同」的新版本，歷史永遠不會被改寫，還原本身也能再還原。
- **分享**：分享給指定的人（可檢視／可編輯）、分享給群組，或建立公開連結（可設密碼與到期日、可隨時撤銷）。
- **群組**：任何人都能建立群組；支援**巢狀群組**，以及由管理員設定的群組**儲存層級**。
- **垃圾桶**：刪除先進垃圾桶，可還原；永久刪除才真正移除。可勾選多個項目一次還原或永久刪除，也能一鍵清空。
- **線上編輯**：文字類檔案（txt、md、json、csv、程式碼等，1 MB 以內）有內建編輯器，並防止多人同時修改時互相覆蓋；接上 OnlyOffice 文件伺服器後，Word / Excel / PowerPoint 也能在瀏覽器多人共同編輯。
- **帳號安全**：二步驟驗證（TOTP，相容 Google / Microsoft Authenticator、1Password 等）與一次性備援碼；註冊審核制（管理員通過後，新帳號需先綁定驗證器 App）；忘記密碼信（需設定 SMTP）；可用**登入 ID 或電子郵件**登入（ID 由使用者設定一次，之後由管理員更改）。
- **管理後台**：系統（含「系統狀態」「總覽」兩個子分頁；系統狀態：CPU／記憶體／磁碟儀表、健康檢查與警告，以及統計與維護工具）、使用者管理（儲存上限、角色、停用、全部登出、重設密碼與二步驟、刪除、審核申請）、群組儲存層級、稽核紀錄。**進階設定**集中伺服器層級的設定，儲存後立即生效、不必重啟（金鑰與密碼加密保存、之後不再顯示），左側選單依主題分組：**一般**（外觀／logo、登入 SSO / OAuth、郵件 SMTP）、**伺服器**（更新、授權）、**雲端同步**（總覽與規則、Google Drive、OneDrive）、**AI 助理**（聊天軟體與伺服器共用的 AI）、**我自己的**（管理員本人的雲端同步與 AI 助理，一般使用者從左側選單進入）；授權沒涵蓋的項目不會出現，WebDAV 不需在此設定。網頁上儲存的設定優先於同名環境變數，移除後回到環境變數。見 [使用手冊 12.6](docs/MANUAL.md#126-進階設定)、[安裝手冊第 6 節](docs/INSTALL.md#6-第一次登入後在網頁裡完成設定)。
- **單一登入**：LDAP / Active Directory 與 OpenID Connect（Entra ID、Okta、Keycloak、Google…），在網頁「管理後台 → 進階設定 → 伺服器 → 登入（SSO / OAuth）」點選設定，儲存立即生效。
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

正式上線（systemd、HTTPS 與反向代理、WebDAV、網頁上的進階設定、備份）請看 [安裝與維運手冊](docs/INSTALL.md)。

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
| `FS_SYNC_INTERVAL_MIN` | `5` | 雲端同步的伺服器預設頻率（分鐘，`0` = 僅手動）；管理員可在「管理後台 → 進階設定 → 雲端同步 → 總覽與規則」改設，每個連線也能自訂 |
| `FS_WEBDAV_SHARED_NAME` | `與我共用` | WebDAV 磁碟最上層放「別人分享給你」的資料夾名稱；若使用者自己有同名資料夾，會優先顯示自己的 |

寄信用的 SMTP 設定（含密碼）請放在只有擁有者能讀的 `~/.fs-smtp`（權限 600），不要放進一般的環境變數檔，詳見 [安裝手冊 7.1](docs/INSTALL.md#71-審核通過後寄信通知選用)。

## 運作原理（重點）

- **內容定址儲存**：檔案內容以 SHA-256 為鍵，只存一份；相同的檔案與相同的版本會自動去重。
- **權限**：每個人有自己的空間；資料夾或檔案可授予其他人「檢視」或「編輯」，權限往下層繼承。只有擁有者能管理分享與連結。「沒有權限」與「不存在」一律回應 404，避免洩漏資訊。
- **分享連結**：隨機權杖（資料庫只存其雜湊），可選密碼與到期日、可撤銷；資料夾連結只能到達它自己底下的內容。
- **配額**：以「不同內容」計算，包含舊版本與垃圾桶，直到永久刪除；內容相同只算一次。別人上傳到你分享的資料夾的檔案，算在**你**的配額。
- **二步驟驗證**：密鑰以 AES-256-GCM 加密存放，備援碼只存雜湊。金鑰檔 `FS_DATA_DIR/totp.key` **必須與資料庫一起備份**。
- **WebDAV 密碼**：每台裝置一組隨機密碼，只顯示一次、資料庫只存雜湊，每人最多 10 組；重設密碼、重設二步驟驗證或「全部登出」都會撤銷全部 WebDAV 密碼，打錯密碼也計入登入速率限制。檔案鎖定只做回應、不強制；Finder、Windows、Office 產生的暫存檔（`._*`、`.DS_Store`、`Thumbs.db`、`~$*`）只暫存在記憶體，不會變成檔案。Windows 只能透過 HTTPS 掛載。屬於 Pro 版（授權的 `sync` 功能）。
- **版本保留（選用）**：`FS_VERSION_KEEP_LAST`、`FS_VERSION_KEEP_DAYS` 可限制保留的版本，被清掉的版本無法還原。

## 擴充（封閉版如何建構）

`@fs/core` 提供 `createContext`、`createApp(ctx, plugins)`、型別化的事件匯流排與 `BlobStore` 介面。
私有專案可以依賴 `@fs/core`、註冊外掛（額外路由、SSO、稽核紀錄、配額、搜尋…），並換上其他的 `BlobStore`（本機與 S3 已內建於本專案），完全不用修改核心。網頁也有對應的擴充點：`registerAdvancedSection({ id, label, Component, group })`（`apps/web/src/advancedSections.ts`）可在「管理後台 → 進階設定」加入項目，放在 `server`、`sync`、`ai` 或 `mine` 群組（預設 `server`）。

## 已知限制與驗證狀況

請在依賴這些功能之前先知道：

- **一個資料庫只能搭配一個 `fs` 程序**：速率限制、下載連結、SSO 登入狀態與上傳暫存目前都是單一程序內的。
- **OnlyOffice**：只透過模擬的文件伺服器測試過，請在自己的環境實際驗證。透過公開連結目前只能**檢視**（不能編輯）Office 檔案。
- **PostgreSQL**：整套測試在兩種資料庫上都通過，也對真實的 PostgreSQL 16 跑過一次（含從 SQLite 搬移與併發上傳）；TLS 連線與其他版本尚未測試。
- **S3**：以程序內的模擬服務測試；也可以用 `FS_TEST_S3_BUCKET` 等變數對真實的儲存桶跑合約測試。

## 授權

[AGPL-3.0](LICENSE)。如果你修改後以網路服務的方式提供給他人使用，需要依授權公開你修改後的原始碼。
