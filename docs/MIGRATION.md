# 轉移主機（繁體中文）

[English](MIGRATION.en.md) · **繁體中文**

本文說明如何把 `fs` 從舊主機搬到新主機。備份與還原的細節見 [INSTALL.md 第 8 節](INSTALL.md) 與 [deploy/README.zh-TW.md](../deploy/README.zh-TW.md)。

> **先演練，再切換。** 請先在新主機完整還原一次、確認能登入並開啟檔案，之後才正式切換網址。

## 1. 搬什麼

| 項目 | 位置 | 備註 |
|---|---|---|
| 資料庫 | PostgreSQL，或 SQLite（`FS_DATA_DIR/fs.db`） | 備份腳本會匯出快照 |
| 儲存的檔案 | `FS_DATA_DIR/blobs/` | 以雜湊命名、不會變動 |
| `totp.key` | `FS_DATA_DIR/totp.key` | **一定要帶走。** 遺失後，已綁定兩步驟驗證的人無法通過第二步（復原碼仍可用，或由管理員重設） |
| 設定與密鑰 | `~/fs.env`、`~/.fs-pg.env`、`~/.fs-onlyoffice-secret` | 備份腳本會一併備份 |
| 寄信設定檔 | `~/.fs-smtp`（權限須為 600） | **備份不含**（避免密碼進入備份與遠端），請手動複製；也可在新主機重新建立專用密碼 |
| 中文 PDF 字型 | `FS_DATA_DIR/fonts/` | **備份不含**，可在新主機重新下載（INSTALL 4.1） |
| 網頁上設定的 SMTP | 資料庫內 | 隨資料庫還原，不需另外處理 |

使用 `FS_STORAGE=s3` 時，檔案在 bucket 裡，不在備份範圍：新主機連到同一個 bucket 即可，只需還原資料庫。

## 2. systemd 安裝

### 2.1 舊主機

1. 停止寫入前先做一次完整備份：

   ```bash
   bash ~/fs-app/deploy/backup.sh
   bash ~/fs-app/deploy/backup.sh --check   # 確認備份新鮮且可讀
   ```

2. 手動備份備份不含的項目：`~/.fs-smtp`，以及需要的話 `FS_DATA_DIR/fonts/`。
3. 把整個備份目錄（預設 `~/fs-backup`）與上述檔案複製到新主機，例如：

   ```bash
   rsync -a ~/fs-backup/ user@新主機:~/fs-backup/
   scp ~/.fs-smtp user@新主機:~/
   ```

   備份目錄內有密鑰，請用加密通道傳輸，並確認新主機上權限正確。

### 2.2 新主機

1. 準備環境（Node.js 22.13 以上；用 PostgreSQL 的話先裝好並建立資料庫與帳號），取得**同一版或較新**的程式碼，依 [INSTALL.md 第 4 節](INSTALL.md) 部署並執行 `install-service.sh`。資料庫遷移只往前走，不能用較舊的程式碼連到較新的資料庫。
2. 停止服務並還原（步驟與 [deploy/README.zh-TW.md](../deploy/README.zh-TW.md) 的「還原」相同）：

   ```bash
   systemctl --user stop fs
   B=~/fs-backup; D=$(ls -1t $B/db/fs-*.dump | head -1)
   set -a; . ~/.fs-pg.env; set +a
   pg_restore --clean --if-exists --no-owner --dbname "$FS_DATABASE_URL" "$D"
   rsync -a $B/blobs/ ~/fs-data/blobs/
   C=$(ls -1dt $B/config/* | head -1)
   cp -p $C/totp.key ~/fs-data/totp.key
   cp -p $C/fs.env $C/.fs-pg.env $C/.fs-onlyoffice-secret ~/ 2>/dev/null
   ```

   使用 SQLite 時，不做 `pg_restore`，改把 `.sqlite` 快照複製成 `~/fs-data/fs.db`。

3. 修改 `~/fs.env`：
   - `FS_DATA_DIR` 改成新主機上的實際路徑（範例檔是 `/home/ubuntu/fs-data`，使用者不同就要改）。
   - 網址有變的話，`FS_PUBLIC_URL` 改成新的位址。
   - 用 OnlyOffice 的話，`FS_ONLYOFFICE_URL` 與 `FS_ONLYOFFICE_JWT_SECRET_FILE` 的路徑也要確認。
4. 啟動並檢查：

   ```bash
   systemctl --user start fs
   curl http://127.0.0.1:3000/healthz     # 應回傳 {"ok":true}
   journalctl --user -u fs -f
   ```

5. 重新設定備份遠端（`FS_BACKUP_REMOTE`），並確認每日備份計時器已啟用：`systemctl --user list-timers fs-backup`。

## 3. 網址、HTTPS 與切換

- **網域不變**：還原並驗證後，把 DNS 指到新主機。切換前先降低 DNS 的 TTL。
- **網域改變**：除了 `FS_PUBLIC_URL`，也要更新：
  - 使用者手上的分享連結（舊連結會失效）。
- 新主機的反向代理要重新設定：大檔上傳不要被限制，`HOST=127.0.0.1`，並依 [INSTALL.md 第 5 節](INSTALL.md) 設定 `FS_TRUST_PROXY`。

### 避免資料分叉

正式切換時：

1. 通知使用者，舊主機停止服務（`systemctl --user stop fs`）。
2. 再做最後一次備份並還原到新主機。
3. 驗證新主機後才切換 DNS。

舊主機先保留一段時間（例如兩週）再下線，確認沒有遺漏。

## 4. 還原後檢查清單

- [ ] 管理員能登入，檔案數量與容量看起來正確
- [ ] 隨機開幾個檔案（含舊版本），確認內容完整
- [ ] 已綁定兩步驟驗證的帳號能登入（測試 `totp.key` 是否正確）
- [ ] 寄信功能正常（`~/.fs-smtp`）；忘記密碼信的連結指向新網址
- [ ] Office 編輯功能測一次（若有使用）
- [ ] 每日備份計時器已啟用，`backup.sh --check` 通過，遠端鏡像設定好
