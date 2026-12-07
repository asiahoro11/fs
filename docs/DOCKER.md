# 用 Docker 安裝（繁體中文）

這是不想自己裝 Node.js 的人用的安裝方式。映像檔只含 **core**（本 repo 全部功能：SSO、OnlyOffice 整合、S3 儲存都在裡面），
前端與 API 由同一個容器提供。需要 Docker 24+ 與 Docker Compose 2.24+（`docker compose version`）。

## 1. 最快：只跑 fs（SQLite，資料在 volume）

```bash
git clone git@github.com:asiahoro11/fs.git && cd fs
docker/setup.sh                    # 產生 .env（含隨機金鑰），不會覆蓋既有的 .env
docker compose up -d --build
```

打開 http://localhost:3000 。**第一個註冊的帳號自動成為管理員**（不需審核、不需 TOTP），所以請在對外開放之前先自己註冊。

預設只綁定 `127.0.0.1`。要讓區網其他人連線，在 `.env` 加 `FS_BIND=0.0.0.0`；要放到網際網路，請用第 4 節的 HTTPS。

### 更快：直接用發佈好的映像檔（不用建置、不用原始碼）

維護者發佈版本後（見第 7 節），到 GitHub 的 Releases 下載 `fs-docker-<版本>.tar.gz`（裡面是 compose 檔、`setup.sh` 和說明），解壓後：

```bash
cd fs-docker-0.1.0
docker/setup.sh --image ghcr.io/asiahoro11/fs-core:0.1.0 --postgres --office   # 要哪些元件就加哪些
docker compose up -d                                                           # 只下載，不建置，通常一兩分鐘
```

升級：把 `.env` 的 `FS_IMAGE` 改成新版本，再 `docker compose pull && docker compose up -d`。回復舊版就是改回舊的版本號。
OnlyOffice 的 Document Server 是 OnlyOffice 官方的另一個映像檔（版本固定在 `docker-compose.office.yml`），`--office` 時 Compose 會自己下載，不包在 fs 的映像檔裡。

映像檔內已附 **Noto Sans TC 字型**（SIL OFL 1.1），所以 AI 助理在聊天軟體裡產生的中文 PDF 開箱即用，不必另外安裝。

## 2. 選配元件

`setup.sh` 的選項會寫進 `.env` 的 `COMPOSE_FILE`，之後一律是 `docker compose up -d`，不必再記指令。

| 選項 | 效果 |
|---|---|
| `--postgres` | 另起 PostgreSQL 17，fs 改用它（SQLite 舊資料搬移見 [POSTGRES.md](POSTGRES.md)） |
| `--office` | 另起 OnlyOffice Document Server，可線上編輯 docx / xlsx / pptx（見第 3 節） |
| `--domain files.example.com` | 加上 Caddy，自動申請並更新 HTTPS 憑證（見第 4 節） |
| `--office-domain office.example.com` | OnlyOffice 的網域；有 `--domain` 又有 `--office` 時必填 |
| `--image ghcr.io/<owner>/fs-core:<版本>` | 用發佈好的映像檔，不從原始碼建置（之後用 `docker compose up -d`，不加 `--build`） |

其他設定（SSO、S3、SMTP、配額…）全部寫在 `.env`，一行一個 `KEY=value`、不加引號。變數清單見 [README](../README.md)、[SSO.md](SSO.md)。
例如 `FS_REGISTRATION_APPROVAL=true`、`FS_DEFAULT_QUOTA_GB=10`。

## 3. OnlyOffice（Docker 安裝）

```bash
docker/setup.sh --office
docker compose up -d --build
curl http://localhost:8080/healthcheck        # 回 true 才代表 Document Server 好了；第一次啟動要幾分鐘
```

- 需要約 **4 GB RAM**。映像檔版本固定為 `9.4.0.1`（`.env` 的 `ONLYOFFICE_VERSION` 可改）；**不要用 `latest`**。
- JWT 密鑰是 `setup.sh` 產生的 64 字元隨機值，fs 與 Document Server 共用同一個（`FS_ONLYOFFICE_JWT_SECRET`）。
- 三條連線的位址在 [docker-compose.office.yml](../docker-compose.office.yml) 開頭有圖解。容器之間走內網 http（`http://fs:3000`、
  `http://documentserver`），所以會設 `FS_ONLYOFFICE_ALLOW_INSECURE_HTTP=true`；這個旗標會同時放寬瀏覽器看到的那個位址，
  所以**正式環境務必讓 `FS_ONLYOFFICE_URL` 是 https**（用第 4 節）。
- Document Server 預設拒絕連私有位址，而 fs 在 compose 內網，所以設了 `ALLOW_PRIVATE_IP_ADDRESS=true`。
  請不要把 Document Server 的 8080 直接開到網際網路。
- 區網試用要讓別台電腦也能編輯：把 `.env` 裡的 `FS_PUBLIC_URL`、`FS_ONLYOFFICE_URL` 改成這台機器的 IP（`http://192.168.1.10:3000`、`http://192.168.1.10:8080`），
  並加上 `FS_BIND=0.0.0.0`、`OFFICE_BIND=0.0.0.0`。
- 注意：整合在作者端只對「模擬的 Document Server」測過，驗收清單見 [ONLYOFFICE.md](ONLYOFFICE.md) 最後一節，請照著跑一遍。
- 備份：編輯中的內容留在 Document Server 的 volume（`onlyoffice-data`），要一併備份。

## 4. 正式環境：HTTPS

```bash
docker/setup.sh --domain files.example.com --office --office-domain office.example.com
docker compose up -d --build
```

前提：兩個網域的 DNS 已指向這台機器，且 80、443 從網際網路可連。Caddy 會自動申請憑證，並設定 `FS_TRUST_PROXY=true`
（Caddy 會覆寫 `X-Forwarded-For`，登入限流才抓得到真實 IP）。設定檔是產生出來的 `docker/Caddyfile`，可自行修改。
若已有自己的反向代理，就不要加 `--domain`，改用 `FS_BIND`／`FS_PORT` 讓它連到 fs，並自行設定 `FS_TRUST_PROXY=true`
（只有代理會覆寫 `X-Forwarded-For` 時才能開）。

## 5. 備份、升級、還原

- **資料**都在 named volume：`fs-data`（資料庫、檔案內容、`totp.key`）、`pgdata`、`onlyoffice-*`、`caddy-data`。
  **`totp.key` 遺失會讓已啟用兩步驟驗證的人無法登入**，備份時一定要包含。
- 備份 `fs-data`（服務停止時最安全）：
  ```bash
  docker compose stop fs
  docker run --rm -v fs_fs-data:/data -v "$PWD":/backup alpine tar czf /backup/fs-data-$(date +%F).tgz -C /data .
  docker compose start fs
  ```
  （volume 名稱是 `<專案名>_<volume>`，專案名固定為 `fs`，可用 `docker volume ls` 確認。）使用 PostgreSQL 時另外
  `docker compose exec postgres pg_dump -U fs -Fc fs > fs-db.dump`。S3 儲存的檔案內容請在 bucket 端開版本控制或複寫。
- **升級**：`git pull && docker compose up -d --build`（或改 `FS_IMAGE` 指向新版本後 `docker compose pull && docker compose up -d`）。
  資料庫結構由程式啟動時自動升級，**升級前先備份**。
- **回復**：停止 fs，把備份解回 volume，再啟動。請至少在備用機器上演練一次。
- 日誌：`docker compose logs -f fs`。

## 6. 給私有版（fs_Pro）當基底

映像檔的 `ENTRYPOINT` 是 `node --import tsx`，入口檔是 `CMD`（預設 `apps/server/src/main.ts`）。Pro 的做法是 `FROM` 已發佈的 core 映像檔，
把自己的程式放到 `/app/pro/`（這樣 `import '@fs/core'` 才找得到 `/app/node_modules`），再把 `CMD` 換成自己的入口檔。
完整範例在 [docker/Dockerfile.pro.example](../docker/Dockerfile.pro.example)。

- **釘住 core 的版本**（tag，最好是 digest）：Pro 依賴 `createContext`、`createApp`、`Plugin`、`BlobStore` 這些介面，core 改動時 Pro 才不會無預警壞掉。
- Pro 自己的 `docker-compose.yml` 只要把 `fs` 服務的 `image` 換成 Pro 映像檔，其餘（PostgreSQL、OnlyOffice、Caddy 的 overlay 檔）可直接沿用。
- 不要把 Pro 的程式或金鑰放進 core 這個 repo；`.dockerignore` 已排除 `.env*`、`data`、`docker/`。

## 7. 發佈映像檔（維護者）

[.github/workflows/docker.yml](../.github/workflows/docker.yml) 會自動處理：

- **push 到 main、pull request**：跑 typecheck、lint、測試，再建置映像檔、啟動它並檢查 `/healthz` 與網頁（只驗證，不發佈）。
- **推 `vX.Y.Z` 標籤**：通過上面的檢查後，發佈 `ghcr.io/<owner>/fs-core` 的 `X.Y.Z`、`X.Y`、`latest`（預設只有 amd64），並建立 GitHub Release，附上安裝包 `fs-docker-X.Y.Z.tar.gz`（fs、PostgreSQL、OnlyOffice、HTTPS 的 compose 檔、`setup.sh` 與說明）。
- 每次 push 與 PR 也會檢查：`setup.sh` 能產生的每一種組合都要是合法的 Compose 設定、`--image` 真的會略過建置、映像檔內有中文字型。

```bash
git tag v0.1.0 && git push origin v0.1.0
```

- 只改 `docs/`、`*.md`、`LICENSE` 的 push 與 PR 不會觸發（標籤一定會跑）。
- **arm64 預設關閉**（用 QEMU 模擬，很耗時間；私有 repo 會吃免費分鐘數）。需要時到 GitHub：Settings → Secrets and variables → Actions →
  Variables，新增 `FS_DOCKER_ARM64` = `true`，之後發佈的版本就會同時包含 arm64。

第一次發佈後，到 GitHub 的 Packages 把 `fs-core` 設為 **Public**，別人才能不登入就拉取。
使用者只要在 `.env` 設 `FS_IMAGE=ghcr.io/<owner>/fs-core:0.1.0`，就不必 clone 後自己建置。版本號請與 git tag 一致。
Pro 的 Dockerfile 以 digest 釘住：`docker buildx imagetools inspect ghcr.io/<owner>/fs-core:0.1.0`。
