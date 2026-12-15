# 改用 PostgreSQL 取代 SQLite

[English](POSTGRES.md) · **繁體中文**

`fs` 預設把中繼資料（使用者、資料夾、版本、權限…）存在 `FS_DATA_DIR` 底下的 SQLite 檔案。設定 `FS_DATABASE_URL` 後就改用 **PostgreSQL**。檔案*內容*不受影響：仍然放在檔案儲存區（本機磁碟或 S3）。

> **驗證狀況。** 整套測試（200 多個）不經修改就能在 SQLite、透過 [PGlite](https://pglite.dev) 的 PostgreSQL（真正的引擎，在程式內執行），以及作者實際驗證過一次的**真實 PostgreSQL 16.15 伺服器（透過 TCP）**（Ubuntu 24.04、`pg` 驅動程式）上通過。在同一台伺服器上，也把一個真實的 SQLite 安裝搬過去使用（舊密碼、版本、分享連結、群組、配額都完整保留）；20 路並行的 40 次上傳，以及同一個檔案的 30 個同時版本，都產生完全正確的資料列；把執行中伺服器的所有資料庫連線砍掉，也沒有出錯。那次測試找到並修好一個真正的錯誤：**並行上傳時連線池可能被用光而死結**（每個呼叫者只是為了等待檔案的 advisory lock 就借走一條連線）；現在呼叫者會先在程式內排隊。有回歸測試重現它。**那次測試沒有涵蓋：** TLS（`sslmode=require`）、放在另一台機器的伺服器、16 以外的 PostgreSQL 版本、非常大的資料量，以及從 `pg_dump` 還原。請在你自己的環境照文末的檢查清單測一遍。

## 什麼時候用

| | SQLite（預設） | PostgreSQL |
|---|---|---|
| 安裝 | 不需要 | 一台 PostgreSQL 伺服器（13 以上；參考的 compose 檔用 17） |
| 備份 | 停止時複製檔案，或 `sqlite3 .backup` | `pg_dump`、WAL 封存、代管服務的快照 |
| 大型安裝／大量寫入 | 一次只能一個寫入者，小團隊沒問題 | 大量寫入時較好，可做複寫 |
| 資料庫放在另一台機器 | 不行 | 可以 |

**它不會讓 `fs` 可以水平擴充。** 一個資料庫只能跑**一個** `fs` 程序。有幾樣東西仍然存在該程序的記憶體或磁碟裡：速率限制計數、短效的下載連結、OIDC／SSO 的登入狀態、續傳上傳的暫存（`FS_DATA_DIR/uploads`）、保留的 Office 編輯（`FS_DATA_DIR/recovery`）。兩個程序之間看不到彼此的這些資料。（資料庫本身已經可以讓多個程序安全使用：寫入以 PostgreSQL advisory lock 排序，檔案提交與垃圾回收之間也用另一個鎖。）

## 設定

```bash
FS_DATABASE_URL=postgres://fs:密碼@db.example.com:5432/fs
```

- 請用專用的資料庫與使用者。這個使用者需要能在它的 schema 裡建立資料表（結構會在啟動時自動建立與升級），最簡單的做法是讓它擁有這個資料庫。
- **TLS：** 在網址後面加 `?sslmode=require`（或 `verify-full` 搭配 `PGSSLROOTCERT=/path/ca.pem`）。沒有的話，密碼與所有中繼資料都以明文傳送，只適合在受信任的私有網路或本機回送位址上使用。
- 帳密永遠不會出現在日誌裡；啟動時只印出 `database: PostgreSQL`，失敗時印出原因但不含網址。
- 連線池最多 10 條連線。`FS_DB_DEBUG=1` 會印出失敗查詢背後的 SQL 敘述（stderr）。
- 沒有設定 `FS_DATABASE_URL` 時一切照舊：SQLite 放在 `FS_DATA_DIR/fs.db`。

參考用的 `docker-compose.yml` 在 [`docs/postgres/`](postgres/docker-compose.yml)。

## 搬移既有的 SQLite 安裝

1. **停止** `fs` 並備份（`FS_DATA_DIR`：SQLite 檔案*以及*檔案內容）。
2. 建立一個**空的** PostgreSQL 資料庫（見上文）。
3. 複製：

   ```bash
   FS_DATA_DIR=./data FS_DATABASE_URL=postgres://fs:密碼@host/fs npm run migrate-db -w @fs/server
   ```

   它會建立結構、在一個交易中複製所有資料表（全部成功或全部不做）、檢查並印出各表的列數。目的地**已經有使用者時會拒絕**，絕不修改 SQLite 檔案，也絕不碰檔案內容。
4. 設定好 `FS_DATABASE_URL` 再啟動 `fs`。大家不必重新登入（登入階段也會複製），密碼、分享、群組、配額與版本歷史都會延續。確認沒問題之前，請保留 SQLite 檔案當作退路。

退回 SQLite 沒有自動化：停止 `fs`、移除 `FS_DATABASE_URL`，用舊的 SQLite 檔案啟動（搬移後在 PostgreSQL 上做的變更不會帶回來）。

## 備份與升級

- **同時**備份資料庫（`pg_dump -Fc fs > fs.dump`）**和**檔案內容（`FS_DATA_DIR/blobs` 或 S3 bucket），兩者盡量在同一時間取得。還原後的資料庫若指向不存在的檔案內容，會出現無法下載的檔案。
- 結構升級在啟動時於交易中自動執行；升級 `fs` 前請先做一次 dump。

## 你可能會注意到的差異

- 兩者依名稱排序都不分大小寫（PostgreSQL 用 `lower()`），但帶重音符號或非拉丁文字的名稱，依語系排序的結果可能與 SQLite 略有不同。
- 電子郵件在兩者都存成小寫、比對時不分大小寫。
- 主機狀態頁會顯示 PostgreSQL 資料庫的大小（`pg_database_size`）。

## 檢查你的部署（正式使用前）

1. 啟動 `fs`：日誌顯示 `database: PostgreSQL`；停止 PostgreSQL 後再啟動 `fs`：會以一行錯誤訊息與非零的結束碼失敗，而且不會印出網址。
2. 在網頁上**註冊、上傳、重新命名、刪除、還原、永久刪除、分享、下載**；「管理後台 → 主機狀態」顯示資料庫引擎，*資料庫*檢查為綠色。
3. 如果是搬移過來的：用舊帳號登入、開啟舊檔案與它的「版本歷史」、開啟舊的分享連結，並確認群組存取與配額。
4. 在 `fs` 閒置時砍掉 PostgreSQL 連線（`pg_terminate_backend`）後繼續使用 `fs`：應該會自動恢復（連線池會替換失效的連線；日誌可能出現一次 `idle PostgreSQL connection error`）。
5. 一邊瀏覽一邊同時上傳幾個大檔：沒有錯誤，而且 `SELECT * FROM pg_locks WHERE locktype = 'advisory'` 只會短暫看到寫入鎖。
6. 把你的 `pg_dump` 還原到一個暫用資料庫，並用它（加上一份檔案內容的副本）啟動第二個 `fs`，證明備份可用。
7. **用專案自己的測試對你的伺服器跑一遍**：這是最徹底的檢查，也是作者無法做到的。建立一個名稱含有 `test` 的空資料庫，然後執行：

   ```bash
   FS_TEST_DATABASE_URL=postgres://fs:密碼@host:5432/fs_test npm run test:pg:server
   ```

   每個測試前它都會刪除並重建該資料庫的 `public` schema（所以名稱不含「test」的資料庫一律拒絕），並逐一執行測試檔。應該全部通過；若有失敗，請加上 `FS_DB_DEBUG=1` 再跑一次，並回報 `[db] FAILED:` 開頭的那幾行。

## 給開發者

- SQL 只寫一次，用 SQLite 的語法與 `?`／`?1` 參數；`toPostgres()` 負責轉換（`col COLLATE NOCASE` → `lower(col)`、參數 → `$n`），結構 DDL 也會轉換（`INTEGER` → `BIGINT`、不分大小寫的唯一電子郵件 → `lower(email)` 上的索引）。新寫的 SQL 請讓它在兩邊都能原樣執行（不用 `rowid`、不用 `IS NOT <子查詢>`、當作值使用的裸參數要轉型、`FROM` 裡的子查詢要取別名）。
- 所有操作都是非同步的。在 `inTx(ctx, async (ctx) => { … })` 裡，回呼的 `ctx` 刻意**遮蔽**外層的 `ctx`：用它的操作都會參與交易。在回呼*外面*定義、閉包抓住外層 `ctx` 的輔助函式會在交易之外執行（在 SQLite 上還會永遠等待交易結束），所以請把 context 當參數傳進去。
- `npm test` 在 SQLite 上執行；`npm run test:pg` 在 PostgreSQL（PGlite）上執行同一套測試；`npm run test:pg:server` 在你指定的真實伺服器上執行。`npm run lint` 會抓出忘記的 `await`（promise 被當成條件使用時，型別檢查看不出來）。
