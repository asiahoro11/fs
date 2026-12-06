# 安裝與維運手冊（繁體中文）

本手冊說明如何在一台 Linux 伺服器上安裝 `fs`、第一次啟動、開放使用者申請帳號，以及日常升級與備份。
完整的環境變數與功能說明見 [README](../README.md)。

## 1. 需求

| 項目 | 說明 |
|---|---|
| Node.js | **22.13 以上**（使用內建 `node:sqlite`，不需要編譯原生模組） |
| 作業系統 | Linux（建議 Ubuntu 24.04，使用 systemd 使用者服務）；macOS 可用於開發 |
| 資料庫 | 預設 SQLite（零設定）；多人或大量資料可改用 PostgreSQL，見 [POSTGRES.md](POSTGRES.md) |
| 磁碟 | 資料目錄（資料庫 + 檔案內容）所在的磁碟；大檔上傳時暫存也在資料目錄，需預留空間 |
| 網路 | 建議放在反向代理（nginx / Caddy）後面，並使用 HTTPS |

## 2. 快速試跑（開發 / 試用）

```bash
git clone git@github.com:asiahoro11/fs.git
cd fs
npm install
npm run build          # 建置網頁介面（apps/web/dist）
npm start              # http://127.0.0.1:3000 ，資料放在 ./data
```

用瀏覽器開啟 http://127.0.0.1:3000，**第一個註冊的帳號會自動成為管理員，且不需要審核或綁定 TOTP**。

## 3. 正式安裝（systemd 使用者服務）

以下用一般使用者（例如 `ubuntu`）操作，只有一個指令需要 root。

### 3.1 伺服器準備

1. 安裝 Node.js 22.13+（例如解壓到 `~/node`，服務檔預設把 `~/node/bin` 放進 `PATH`），以及 `rsync`。
2. 建立資料目錄，例如 `~/fs-data`。
3. 準備設定檔 `~/fs.env`（純 `KEY=value` 每行一個，不加 `export`、不加引號、值後面不能有註解）：

```
HOST=0.0.0.0
PORT=3000
FS_DATA_DIR=/home/ubuntu/fs-data
```

   範例見 [deploy/fs.env.example](../deploy/fs.env.example)。使用 PostgreSQL 時，資料庫連線字串放在 `~/.fs-pg.env`（權限 600）。

### 3.2 從你的電腦部署

在專案目錄執行：

```bash
deploy/deploy.sh ubuntu@<伺服器位址>
```

它會：確認 git 工作目錄乾淨 → 型別檢查、測試、建置 → 以 rsync 上傳 git 追蹤的檔案與建置好的網頁 → 必要時在伺服器上 `npm ci` → 重啟服務並等它回應。
第一次部署時，服務尚未安裝，腳本會上傳檔案後提示你繼續下一步。

### 3.3 在伺服器上安裝服務（只需一次）

```bash
bash ~/fs-app/deploy/install-service.sh        # 安裝並啟用 systemd 服務與每日備份計時器
sudo loginctl enable-linger "$USER"            # 讓服務不需登入也能執行、開機自動啟動（需要 root）
systemctl --user start fs
```

之後每次升級，只要再執行 `deploy/deploy.sh` 即可。

### 3.4 確認服務正常

```bash
systemctl --user status fs
journalctl --user -u fs -f          # 即時日誌（每個 API 請求一行）
curl http://127.0.0.1:3000/healthz  # 回傳 {"ok":true}
```

## 4. HTTPS 與反向代理

不建議把 3000 埠直接暴露在網際網路上，也不要用 HTTP 傳送密碼與驗證碼。放在反向代理後面時：

1. 在 `~/fs.env` 設定 `HOST=127.0.0.1`，讓服務只接受本機連線。
2. 設定 `FS_TRUST_PROXY=true`。**只有在代理會覆寫 `X-Forwarded-For` 時才能開**，否則登入限流會被偽造的 IP 繞過。
3. 反向代理要允許大檔上傳（關閉請求大小限制與請求緩衝，或調高上限，例如 nginx 的 `client_max_body_size 0; proxy_request_buffering off;`）。

## 5. 使用者註冊流程：註冊 → 審核 → 開通 → 綁定 TOTP

預設（`FS_REGISTRATION_APPROVAL=true`）新帳號必須經過管理員審核：

| 步驟 | 使用者 | 管理員 |
|---|---|---|
| 1. 註冊 | 在登入頁選「第一次使用？建立帳號」填寫姓名、電子郵件、密碼，送出後看到「申請已送出，等待管理員審核」。此時用密碼登入會被擋。 | 管理後台 → 使用者，該帳號標示「待審核」，上方顯示待審人數。 |
| 2. 審核 | 等待。 | 按「**通過審核**」（或「拒絕」，會移除該申請，對方可再申請）。通過後狀態變成「待綁定二步驟」。 |
| 3. 開通並綁定 TOTP | 用密碼登入，系統**不發 session**，改進入「綁定驗證器 App」頁：用驗證器 App（Google / Microsoft Authenticator、1Password…）掃 QR code 或輸入設定金鑰，再輸入 App 顯示的 6 位數代碼。 | 無需動作。 |
| 4. 保存復原碼 | 驗證成功後帳號啟用，畫面顯示 10 組一次性復原碼（**只顯示這一次**），請下載或抄寫後按「我已保存」，完成第一次登入。 | 後台該帳號會出現「二步驟」標籤。 |

之後的登入都是「密碼 + 6 位數代碼（或復原碼）」。

補充：

- 第一個註冊的帳號（管理員）、管理員手動建立的帳號、LDAP / OIDC 帳號**不走這個流程**。
- 關閉審核、回到開放註冊：`~/fs.env` 加上 `FS_REGISTRATION_APPROVAL=false` 後重啟服務。
- 完全關閉自助註冊：`FS_ALLOW_REGISTRATION=false`（管理員仍可在後台新增使用者）。
- 要求管理員一定要啟用二步驟才能使用後台：`FS_REQUIRE_2FA_ADMIN=true`。
- 使用者換手機或遺失復原碼：管理後台 → 該使用者 → 「重設二步驟」（會被登出並留下稽核紀錄），對方用密碼登入後重新設定。
- 通知：設定 SMTP 後（見下一節）有新申請時會寄信通知所有管理員，審核通過時也會寄信給申請人；沒設定就不寄，請自行告知。為避免被人批量註冊灌爆信箱，管理員通知會合併：第一筆立即寄出，之後 5 分鐘內的申請合併成一封摘要。

### 5.1 審核通過後寄信通知（選用）

所有寄信設定（含密碼）放在**一個只有你自己能讀的隱藏檔** `~/.fs-smtp`，不要放進 `fs.env`（以 Zoho 為例；`smtp.zoho.com` 要與你帳號的資料中心一致）：

```bash
umask 177     # 之後建立的檔案只有擁有者可讀寫（權限 600）
cat > ~/.fs-smtp <<'EOF2'
FS_SMTP_HOST=smtp.zoho.com
FS_SMTP_PORT=465
FS_SMTP_USER=mailbox@example.com
FS_SMTP_PASSWORD=<應用程式專用密碼>
FS_MAIL_FROM=fs <admin@example.com>
EOF2
chmod 600 ~/.fs-smtp
```

另外在 `~/fs.env` 設定信裡連結用的網址：`FS_PUBLIC_URL=https://fs.example.com`。

- 這個檔只有伺服器程式自己在啟動時讀取，**不會**進入 systemd 的環境變數，也不會出現在日誌、網頁或 API。
- 程式會檢查權限：檔案只要讓同群組或其他使用者可讀（不是 600），或擁有者不是執行服務的使用者，就**拒絕使用並關閉寄信**，日誌會出現 `mail is OFF: …`（網站仍正常運作）。修正：`chmod 600 ~/.fs-smtp`，再重啟服務。
- 也可以在網頁「系統管理 → 郵件（SMTP）」分頁設定：儲存後**立即生效、不必重啟**，並優先於 `~/.fs-smtp` 與環境變數（密碼加密存在資料庫，之後不會再顯示）。該分頁的表單永遠從預設值開始，不會顯示已設定的內容；「移除已儲存的設定」後會回到 `~/.fs-smtp`／環境變數。仍可照舊手動編輯 `~/.fs-smtp`（重啟後生效）。
- 檔案位置可用 `FS_SMTP_FILE=/path` 改。沒有這個檔時，才會退回讀環境變數 `FS_SMTP_*`（舊做法，仍可用）。
- 備份腳本**不會**備份這個檔（避免把密碼複製到備份與遠端）；還原後請重新建立專用密碼。
- `FS_SMTP_USER` 是登入 SMTP 的信箱；`FS_MAIL_FROM` 是收件人看到的寄件人，兩者可以不同，但寄件位址必須是 Zoho 上該信箱的**別名**，否則會被拒收。
- 帳號有開二步驟驗證時，密碼請用 Zoho 的「應用程式專用密碼」。
- 重啟後日誌會出現 `mail notifications on`。寄信失敗只會在日誌記錄 `[mail] could not notify …`，不影響審核本身。
- 信件內容為中英雙語，只含登入連結與說明，不含任何密碼或驗證碼。

**忘記密碼**：設定好 SMTP 且有 `FS_PUBLIC_URL` 時，登入頁會出現「忘記密碼？」。
- 輸入信箱後，不論有沒有帳號都顯示同一句話；有帳號才寄出一次性連結（1 小時內有效、只能用一次，再次申請會讓舊連結作廢）。
- 重設成功後，該帳號所有登入都會被登出。**重設密碼不會關閉二步驟驗證**，登入時仍需驗證器代碼；遺失手機要用復原碼或請管理員「重設二步驟」。
- 只適用本機密碼帳號：待審核、已停用、LDAP / OIDC 帳號不會寄信。每個信箱每小時最多 3 封、每個 IP 每小時最多 10 次。
- 沒設定 SMTP 或 `FS_PUBLIC_URL` 時，登入頁不會顯示這個連結。

## 6. 備份與還原

`install-service.sh` 已安裝每日 03:30 執行的備份計時器，備份內容包含資料庫、儲存的檔案，以及無法重建的設定與金鑰：
`~/fs.env`、`~/.fs-pg.env`、`FS_DATA_DIR/totp.key`。

- `totp.key` 用來加密二步驟密鑰，**遺失的話所有已綁定 TOTP 的人都無法通過第二步**（復原碼仍可用，或由管理員重設）。請務必與資料庫一起備份。
- 備份預設在 `~/fs-backup`；請設定 `FS_BACKUP_REMOTE=user@host:/path` 把副本同步到另一台機器。
- 檢查備份：`bash ~/fs-app/deploy/backup.sh --check`；立即執行一次：`systemctl --user start fs-backup`。
- 還原步驟見 [deploy/README.md](../deploy/README.md) 的 Restore 一節。**請在備用機器上實際還原一次**。

## 7. 升級與回滾

```bash
git pull
deploy/deploy.sh ubuntu@<伺服器位址>     # 資料庫結構會在啟動時自動升級
```

回滾：`git checkout <先前的 commit>` 後再次執行 `deploy.sh`。注意資料庫遷移只往前走，升級前建議先手動執行一次備份。
已部署的版本記錄在伺服器的 `~/fs-app/REVISION`。

## 8. 常見問題

| 狀況 | 處理 |
|---|---|
| 部署時提示 `Uncommitted changes` | 先 commit，部署的內容必須是一個 commit |
| 部署後服務沒回應 | `journalctl --user -u fs -n 50`；腳本也會印出最後 25 行日誌與回滾方式 |
| 重開機後服務沒啟動 | 沒有執行 `sudo loginctl enable-linger "$USER"` |
| 新註冊的人登入顯示「此帳號仍在等待管理員審核」 | 正常，請到管理後台審核 |
| 綁定時一直顯示驗證碼錯誤 | 檢查手機與伺服器的時間是否同步（TOTP 容許前後各約 30 秒）；連續錯誤 5 次需要重新從密碼登入 |
| 使用者說「登入階段已過期」 | 驗證階段只有 5 分鐘，請回到密碼步驟重新登入 |
| 想在不影響正式機的情況下試流程 | 用 `FS_DATA_DIR` 指到暫存目錄、`PORT` 換埠，在本機啟動一個全新實例 |

## 9. 相關文件

- [使用手冊](MANUAL.md)：給使用者與管理員的操作說明（含圖片）
- [README](../README.md)：環境變數、儲存後端、API、運作原理
- [deploy/README.md](../deploy/README.md)：部署、備份與還原細節
- [POSTGRES.md](POSTGRES.md)、[SSO.md](SSO.md)、[ONLYOFFICE.md](ONLYOFFICE.md)：進階設定
