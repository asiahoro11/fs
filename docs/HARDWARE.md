# 系統與硬體需求（繁體中文）

[English](HARDWARE.en.md) · **繁體中文**

本文說明 `fs` 社群版的系統與硬體需求。

> **請先讀這一段：** 專案沒有做過正式的效能壓力測試。下面只有「Node.js 版本」「PostgreSQL 13 以上」來自專案其他文件，OnlyOffice 的數字（4.1 節）來自該廠商的官方頁面；各級距的 CPU、記憶體與磁碟數字是**依架構推估的建議值**，不是實測結果。上線後請看「管理後台 → 主機狀態」（CPU、記憶體、磁碟儀表與警告）依實際使用調整。

## 1. 基本需求

| 項目 | 需求 | 說明 |
|---|---|---|
| 作業系統 | Linux（建議 Ubuntu 24.04）；macOS 僅適合開發 | 見 [INSTALL.md](INSTALL.md) |
| 軟體 | **Node.js 22.13 以上** | 用內建 `node:sqlite`，不需要編譯原生模組，也沒有影像處理等重型相依 |
| 架構 | 單一 Node.js 行程 | 一個行程處理所有請求；不需要 GPU |
| 資料庫 | SQLite（預設，零設定）或 PostgreSQL 13 以上 | 多人或大量資料用 PostgreSQL，見 [POSTGRES.zh-TW.md](POSTGRES.zh-TW.md) |
| 檔案儲存 | 本機磁碟（預設）或 S3 | 檔案內容以雜湊命名存放，不放進資料庫 |
| 網路 | 反向代理 + HTTPS | 單檔上限預設 5 GiB（`FS_MAX_UPLOAD_BYTES`）；代理要允許大檔上傳 |
| 伺服器上的工具 | `rsync`；用 PostgreSQL 時要有 `pg_dump`／`pg_restore` | 部署與備份腳本會用到；systemd 使用者服務要執行一次 `sudo loginctl enable-linger "$USER"` 才能開機自動啟動 |
| 部署用的電腦 | 有 `git`、`rsync`，能用 SSH 連到伺服器 | 只有用 `deploy/deploy.sh` 升級時才需要 |
| 連接埠 | 預設 3000（`PORT`） | 放在反向代理後面時建議 `HOST=127.0.0.1`，對外只開代理的 80／443 |
| 時間 | 伺服器與使用者手機的時間要同步 | 兩步驟驗證（TOTP）只容許前後約 30 秒的誤差 |
| 使用者端 | 近年的 Chrome、Edge、Firefox 或 Safari；手機要有驗證器 App（使用兩步驟驗證時） | 網頁以 ES2023 為目標建置；專案沒有做過瀏覽器相容性測試，舊瀏覽器不保證可用 |

## 2. 建議配置（依使用規模）

「使用者數」指有帳號的人數，不是同時上傳的人數。

| 規模 | CPU | 記憶體 | 資料庫 | 說明 |
|---|---|---|---|---|
| 試用、個人、家用（1–5 人） | 1 vCPU | 1 GB | SQLite | 樹莓派或最小的雲端主機也可以 |
| 小團隊（約 5–50 人） | 2 vCPU | 2 GB | SQLite | 多數人只是偶爾上傳下載 |
| 中型（約 50–200 人） | 4 vCPU | 4 GB | **PostgreSQL** | PostgreSQL 放同一台時再加約 1–2 GB 記憶體 |
| 更大或同時上傳很多 | 依[主機狀態](#5-上線後怎麼調整)調整 | | PostgreSQL，檔案放 S3 | 磁碟與頻寬通常比 CPU 先到上限 |

CPU 主要花在**上傳完成後的雜湊與儲存**（多 GB 檔案要幾分鐘）；一般瀏覽與下載很輕。

## 3. 磁碟（最容易估少的部分）

總需求大致是：

> **檔案內容 ＋ 歷史版本 ＋ 上傳暫存 ＋ 備份 ＋ 資料庫**

| 項目 | 怎麼估 |
|---|---|
| 檔案內容與歷史版本 | 每個檔案保留完整版本歷史，改過的檔案會佔多份空間；可用 `FS_VERSION_KEEP_LAST`、`FS_VERSION_KEEP_DAYS` 限制保留量 |
| 上傳暫存 | 大檔上傳先放在資料目錄暫存，預留「**同時上傳的最大檔案總和**」的空間 |
| OnlyOffice 復原區 | 預設最多 1 GiB（`FS_ONLYOFFICE_RECOVERY_MAX_MB`），在 `<資料目錄>/recovery` |
| 備份 | 預設在 `~/fs-backup`：資料庫快照保留約 14 天，**檔案副本只增不減**（以雜湊命名，不會被刪除），所以備份磁碟至少要有資料目錄的大小，而且會持續變大；刪掉大量資料後可重建（見 [deploy/README.zh-TW.md](../deploy/README.zh-TW.md)） |
| 資料庫 | 通常遠小於檔案內容；PostgreSQL 的快照與 WAL 另外計算 |

建議：

- **資料目錄與備份放在不同磁碟**（最好不同主機，設定 `FS_BACKUP_REMOTE`）。同一顆磁碟的備份會跟它一起壞。
- 預留 **30% 以上**的剩餘空間；「主機狀態」在磁碟不足時會發警告。
- 用 `FS_STORAGE=s3` 時，檔案在 bucket；本機仍需要上傳暫存空間，備份腳本不涵蓋 bucket（請在 bucket 開版本控制或複寫）。

## 4. 選配元件

| 元件 | 記憶體 | 其他 |
|---|---|---|
| **OnlyOffice Document Server**（Office 編輯） | **約 4 GB 以上**（規格與免費版限制見下方 4.1、4.2） | 第一次啟動要幾分鐘；建議放**另一台主機**，與 fs 之間要有穩定連線；它自己的資料 volume 要看磁碟用量 |
| **PostgreSQL** | 約 1–2 GB（小到中型） | 見 [POSTGRES.zh-TW.md](POSTGRES.zh-TW.md) |
| **反向代理**（Caddy / nginx） | 很小 | 要允許大檔上傳、關閉請求緩衝 |

### 4.1 OnlyOffice Document Server 的規格

以下數字來自 OnlyOffice 官方的系統需求頁（[Docker](https://helpcenter.onlyoffice.com/docs/installation/docs-community-sys-reqs-docker.aspx)、[Linux](https://helpcenter.onlyoffice.com/docs/installation/docs-community-sys-reqs-linux.aspx)），**以官方最新頁面為準**；官方也註明這些是「僅供參考」，實際容量取決於文件的數量、類型與大小。

| 項目 | 官方基本需求 |
|---|---|
| CPU | 單核 2 GHz 以上；正式環境建議雙核以上 |
| 記憶體 | 4 GB 以上（Docker 頁面）。Linux 頁面的基本需求寫 2 GB，但它的使用者規模表每一列都是 4 GB，所以請以 **4 GB** 為準 |
| 磁碟 | 至少 40 GB 可用空間 |
| Swap | 至少 4 GB（視主機作業系統而定） |
| 平台 | amd64 或 arm64（Docker 官方支援的任何版本）；fs 的範例固定使用映像檔 `9.4.0.1`，不要用 `latest` |

依「同時使用者數」的最低配置（官方定義：只要開著文件就算，編輯或只看都算；只登入但沒開文件的不算）：

| 同時使用者 | CPU | 記憶體 | 可用磁碟 |
|---|---|---|---|
| 少於 100 | 單核 2.8 GHz | 4 GB | 40 GB |
| 100–200 | 雙核 2.8 GHz | 4 GB | 80 GB |
| 200–400 | 四核 2.8 GHz | 4 GB | 160 GB |
| 400 以上 | 建議叢集（官方建議 Kubernetes），請洽 OnlyOffice 評估 | | |

fs 端不需要為此另外準備資源，但 fs 的 `<資料目錄>/recovery`（復原區，預設最多 1 GiB）與 Document Server 的 `Data` volume 都要算進磁碟。

### 4.2 免費版（Community）的限制，與付費版

fs 可以搭配 OnlyOffice 的**免費版（Community Edition）**，也可以搭配**付費版**（Enterprise、Developer），兩者對 fs 的設定方式相同（`FS_ONLYOFFICE_URL` 與 JWT 密鑰）。

**免費版（Community）**

- 授權：GNU AGPL v3，免費、開源。若修改它的程式碼，要依 AGPL 公開修改後的原始碼；專有用途需要商業授權。
- **同時連線數有上限**：專案原本的文件（[ONLYOFFICE.zh-TW.md](ONLYOFFICE.zh-TW.md)）與社群討論都提到 **20 個同時編輯連線**（一個開著編輯器的瀏覽器分頁算一個連線）。但目前的官方 FAQ 與比較頁**沒有寫出明確數字**，所以請在導入前向 OnlyOffice 確認現行的上限。
- 沒有叢集、災難復原與多租戶；沒有行動版網頁編輯器；沒有白標（不能換掉 OnlyOffice 的品牌）。
- 沒有保證的技術支援或服務等級（SLA），只能靠社群論壇與文件。
- 官方把它定位為「測試、個人使用、開發與小規模部署」。

**付費版（保留作為升級選項）**

| | Enterprise | Developer |
|---|---|---|
| 授權 | 商業授權 | 商業授權 |
| 行動版網頁編輯器 | 有 | 有 |
| 管理面板、AI 工具的集中設定 | 有 | 有 |
| 叢集、災難復原、多租戶 | 附加選項 | 附加選項 |
| 技術支援 | 依方案：基本（首次回覆 48 小時）、Plus（24 小時）、Premium（12 小時，含監控與叢集協助） | 同 Enterprise |
| 白標（換成自己的品牌） | 無 | 可洽詢 |
| 嵌入自己的應用或 SaaS、Automation API | 無 | 有 |

連線數上限、價格與計價方式（依方案或伺服器）官方比較頁都**沒有公開數字**，請洽 OnlyOffice 業務。

**什麼時候該考慮付費版**：同時編輯的人常常超過免費版的連線上限、需要叢集或高可用、需要行動版編輯器、或需要有服務等級的支援。小團隊偶爾編輯 Office 檔案，免費版通常夠用。

資料來源：[Community FAQ](https://helpcenter.onlyoffice.com/docs/faq/docs-community.aspx)、[版本比較](https://www.onlyoffice.com/compare-editions)。

## 5. 上線後怎麼調整

「管理後台 → 主機狀態」每 5 秒更新，顯示：CPU（每核心）、記憶體、資料磁碟、負載、事件迴圈延遲、資料庫與暫存大小、使用中的登入與上傳，並在磁碟、記憶體或負載危險時警告。

- 記憶體或事件迴圈延遲長期偏高 → 加 RAM 或 CPU，或改用 PostgreSQL。
- 磁碟快滿 → 設版本保留規則、清理未使用資料（管理後台「總覽」有維護工具）、擴充磁碟或改用 S3。
- 備份：定期執行 `bash ~/fs-app/deploy/backup.sh --check`。

## 6. 一個簡單的起點

- **先小再大**：小團隊先用 2 vCPU / 2 GB / SQLite，觀察一到兩週的主機狀態再調整，比事先買大更實際。
- **要用 Office 編輯**：fs 與 OnlyOffice 分開兩台，OnlyOffice 那台至少 4 GB RAM。
- **要保留大量歷史版本或大檔**：先規劃磁碟與備份空間，再談 CPU。
