# 在伺服器上部署 fs（systemd 使用者服務）

[English](README.md) · **繁體中文**

除了一個指令以外都不需要 root。用來取代手動執行 `npm start`。

**在伺服器上（只需一次）**（第一次執行 `deploy.sh` 會先把這些檔案上傳）：

```bash
bash ~/fs-app/deploy/install-service.sh            # 安裝並啟用服務；若有 ~/run-fs.sh 會據此產生 ~/fs.env
sudo loginctl enable-linger "$USER"                # 讓服務不需登入也能執行、開機自動啟動
# 停掉原本手動啟動的實例，然後：
systemctl --user start fs
```

**每次發佈，從你的電腦：**

```bash
deploy/deploy.sh ubuntu@your-server                 # 需要乾淨的 git 工作目錄；會跑型別檢查 + 測試 + 建置、上傳、重啟
```

它只上傳 git 追蹤的檔案與建置好的網頁介面（絕不上傳資料、`node_modules` 或密鑰），只有在 `package-lock.json` 變更時才執行 `npm ci`，
然後重啟服務並等它回應。部署的 commit 記錄在 `~/fs-app/REVISION`。
回滾：checkout 前一個 commit 再部署一次。

常用：`systemctl --user status fs`、`journalctl --user -u fs -f`（日誌）、`systemctl --user restart fs`。
設定放在 `~/fs.env`（見 `fs.env.example`）；資料庫網址放在 `~/.fs-pg.env`。
注意：從 git 刪除的檔案，`deploy.sh` 不會在伺服器上刪除。

## 備份

`install-service.sh` 也會安裝 `fs-backup.timer`：**每天 03:30** 執行 `deploy/backup.sh`（PostgreSQL 用 `pg_dump`，SQLite 用 `VACUUM INTO`），
複製儲存的檔案，並複製無法重建的東西：`~/fs.env`、`~/.fs-pg.env`、`~/.fs-onlyoffice-secret` 與 **`FS_DATA_DIR/totp.key`**（沒有它，
啟用二步驟驗證的人在管理員重設之前都無法通過第二步；復原碼仍可使用）。輸出在 `~/fs-backup`（可用 `FS_BACKUP_DIR` 改）。

- **在別的地方放一份。** 同一顆磁碟上的備份會跟它一起壞掉。在 `~/fs.env` 設 `FS_BACKUP_REMOTE=user@host:/path`，
  腳本每次執行後會用 rsync 把全部內容鏡像過去（備份目錄裡有密鑰：請用你信任的主機）。
- **保留期限：** 超過 14 天（`FS_BACKUP_KEEP_DAYS`）的資料庫快照與設定副本會被刪除，但至少保留 3 份。
  儲存的檔案只會增加（它們不會變動、以雜湊命名），所以任何一份快照都能連同它的檔案還原。這份鏡像會一直變大；
  刪掉大量資料後可以重建：停止服務、`rm -rf ~/fs-backup/blobs`、再執行一次備份。
- **有在運作嗎？** `bash ~/fs-app/deploy/backup.sh --check`（最新快照超過 36 小時或無法讀取時結束碼為 1）；
  `systemctl --user list-timers fs-backup`、`journalctl --user -u fs-backup`。立即執行一次：`systemctl --user start fs-backup`。
- 不涵蓋：`FS_STORAGE=s3`（bucket 本身就是你的儲存區：請在那裡開啟版本控制／複寫）。

**還原**（請在備用機器上實際測試一次；從沒還原過的備份只是希望，不是備份）：

```bash
systemctl --user stop fs
B=~/fs-backup; D=$(ls -1t $B/db/fs-*.dump | head -1)         # 或挑你要的那份快照
# 1. 資料庫（PostgreSQL）。SQLite 的話改成把 .sqlite 檔複製到 ~/fs-data/fs.db。
set -a; . ~/.fs-pg.env; set +a
pg_restore --clean --if-exists --no-owner --dbname "$FS_DATABASE_URL" "$D"
# 2. 儲存的檔案
rsync -a $B/blobs/ ~/fs-data/blobs/
# 3. 對應的設定副本裡的金鑰與設定（時間戳記與快照相同）
C=$(ls -1dt $B/config/* | head -1)
cp -p $C/totp.key ~/fs-data/totp.key 2>/dev/null; cp -p $C/fs.env $C/.fs-pg.env $C/.fs-onlyoffice-secret ~/ 2>/dev/null
cp -p $C/.fs-agent ~/.fs-agent 2>/dev/null   # 聊天機器人 token + AI 金鑰（若你搬過位置，放到 $FS_AGENT_FILE）
systemctl --user start fs
```
