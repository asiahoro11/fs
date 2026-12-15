# OnlyOffice（線上編輯 Word / Excel / PowerPoint）

[English](ONLYOFFICE.md) · **繁體中文**

`@fs/onlyoffice` 讓使用者用 [OnlyOffice Docs](https://www.onlyoffice.com/docs) 在瀏覽器中開啟並編輯 **.docx .xlsx .pptx .odt .ods .odp**（可多人同時編輯），也能檢視 `.doc .xls .ppt .rtf .pdf`。
文字檔、Markdown、CSV 與程式碼仍然使用內建的文字編輯器。

> **驗證狀況：使用前請先讀。** 這個整合有自動化測試，測試對象是*模擬的* Document Server（真實的 HTTP、真實的 JWT 檢查）；整個流程（開啟、簽章設定、下載檔案、儲存回呼、新版本）也在瀏覽器裡對這個模擬服務實際操作過。作者**尚未**對真實的 OnlyOffice Document Server 執行過（當時沒有可用的伺服器）。
> 下面關於 Document Server 自身行為的描述來自它的公開文件，重要之處標示了*請自行確認*。請在你自己的環境照文末的檢查清單測一遍。

## 需要什麼

- 一台你自己維運、正在執行的 **Document Server**（Docker 映像檔 `onlyoffice/documentserver`；參考用的 compose 檔在 [`docs/onlyoffice/`](onlyoffice/docker-compose.yml)）。
- 正式環境中 `fs` 與 Document Server 都要用 HTTPS（瀏覽器會擋混合內容）。
- 一組共用的 **JWT 密鑰**（至少 32 個隨機字元），兩邊設定成一模一樣。


## 設定 `fs`

| 環境變數 | 必填 | |
|---|---|---|
| `FS_ONLYOFFICE_URL` | 是 | **瀏覽器連得到的** Document Server 網址，例如 `https://office.example.com`。設定它就會啟用整合。 |
| `FS_ONLYOFFICE_JWT_SECRET`（或 `_FILE`） | 是 | 共用密鑰，至少 32 個字元。不要沿用其他用途的密鑰。 |
| `FS_ONLYOFFICE_ALLOW_SHORT_SECRET` | 否 | `true` 接受 8–31 個字元的密鑰，用於無法更改密鑰的**既有** Document Server。安全性較弱，見下方說明。 |
| `FS_PUBLIC_URL` | 是 | **Document Server 連得到的** `fs` 網址（它從這裡下載檔案、把儲存送回來），例如 `https://files.example.com`。 |
| `FS_ONLYOFFICE_FS_URL` | 否 | Document Server 必須用不同位址連 `fs` 時，取代上一項（例如 `http://host.docker.internal:3000`）。 |
| `FS_ONLYOFFICE_INTERNAL_URL` | 否 | **`fs` 連到 Document Server** 取回已儲存檔案用的位址，與公開網址不同時才需要（例如 `http://documentserver`）。預設為 `FS_ONLYOFFICE_URL`。 |
| `FS_ONLYOFFICE_MAX_MB` | 否 | 可開啟或儲存的最大文件（預設 100）。 |
| `FS_ONLYOFFICE_RECOVERY_DAYS` | 否 | 暫存在復原區的編輯保留多久（預設 30 天）。 |
| `FS_ONLYOFFICE_RECOVERY_MAX_MB` | 否 | 復原區的總容量（預設 1024）；超過時會請 Document Server 稍後重試。 |
| `FS_ONLYOFFICE_JWT_HEADER` | 否 | Document Server 放 JWT 的標頭（預設 `Authorization`）。必須與它的 `JWT_HEADER` 相同。 |
| `FS_ONLYOFFICE_ALLOW_INSECURE_HTTP` | 否 | 允許 `http://` 網址。只限本機測試。 |

設定錯誤或不安全時，伺服器會在啟動時停止並顯示訊息。沒有設定 `FS_ONLYOFFICE_URL` 時一切照舊（只是 Office 檔案不會出現編輯按鈕）。

在 Document Server 上設定 `JWT_ENABLED=true`、相同的 `JWT_SECRET`、`JWT_HEADER=Authorization` 與 `JWT_IN_BODY=true`（compose 範例已經設好）。**沒有 JWT 的話，任何連得到 Document Server 的人都能叫它開啟或儲存任意網址。**

> **密鑰太短是實際的弱點。** 每個開啟檔案的瀏覽器都會拿到一份用共用密鑰簽章的設定，所以任何能開檔案的人都能離線猜測密鑰。用 32 個以上的隨機字元（`openssl rand -hex 32`）就猜不出來；人自己想的 14 個字元就不行。若一定要接受短密鑰（`FS_ONLYOFFICE_ALLOW_SHORT_SECRET=true`），`fs` 每次啟動都會印出警告；請把它當成實驗環境，讓 Document Server 與 `fs` 都不要暴露在網際網路上，並盡快在兩邊換掉密鑰。貼到聊天、工單或日誌裡的密鑰就已經不算密鑰了。

## 運作方式

1. 網頁呼叫 `GET /api/nodes/:id/office-config`（對檔案至少要有*可檢視*權限）。伺服器回傳**以共用密鑰簽章**的編輯器設定：`document.key = <檔案 ID>.<版本號>`、一個下載網址，以及（只給可以編輯的人）一個回呼網址。可檢視的人與舊格式只能檢視。
2. 頁面載入 Document Server 的 `api.js` 並啟動編輯器。開啟同一個版本的人共用同一個 key，所以會共同編輯。
3. Document Server 透過一個**10 分鐘有效、只限一個檔案、一位使用者的簽章連結**從 `fs` 下載檔案，連結綁定 key 裡的版本（所以之後上傳的新版本不會改變已開啟的編輯階段的起點）。
4. **最後一個人關閉文件**時，Document Server 以狀態 2 回呼並附上編輯後的檔案。`fs` 把它存成**一個新版本**（「Edited online (OnlyOffice)」），下一次編輯的 key 就會改變。編輯階段中的自動儲存留在 Document Server，不會產生版本；強制儲存（狀態 6）會被忽略，所以版本歷史不會塞滿中間版本。

### 安全性（程式中強制執行，並有測試涵蓋）

- 每一次伺服器之間的呼叫都要兩組獨立的憑證：**我們自己的簽章連結**（只限一個檔案、一位使用者，使用衍生金鑰，所以 Document Server 的 JWT 無法被重放成我們的）**以及 Document Server 的 JWT**。只接受 HS256；回呼中只信任*有簽章*的欄位。
- **沒有 SSRF：** 回呼裡會帶一個下載網址，但 `fs` 只取它的*路徑*（而且只接受 `/cache/files/` 底下），並從*你*設定的位址下載。它絕不會連線到回呼中指定的主機。拒絕重新導向，下載有時間與大小限制。
- 儲存走一般的上傳流程：**儲存時重新檢查權限**（若編輯階段最後一位編輯者仍有編輯權，就記在他名下，否則記在開啟的人名下）、**套用配額與版本保留政策**，停用的帳號無法儲存。
- **不會悄悄覆蓋。** 如果編輯期間有人存了另一個版本（例如上傳），編輯內容會另存成檔案旁邊的*衝突副本*，例如 `Report (conflict 2026-11-30 22.15).docx`，較新的版本保持不動。重試的回呼是冪等的（內容相同就不做任何事）。
- **編輯內容不會遺失。** 如果編輯後的檔案已經送達但無法儲存（超過配額、檔案被移到垃圾桶或刪除、編輯權限被移除），`fs` 會**把它保留在本機磁碟的復原區**（`<資料目錄>/recovery`），告訴 Document Server 儲存成功，並在左側選單的「**未儲存的編輯**」中顯示。編輯者、該空間的擁有者與管理員可以按「**立即儲存**」（排除原因之後；仍會經過配額、權限與衝突檢查）、「**下載**」保留的檔案，或「**捨棄**」。保留的編輯在 `FS_ONLYOFFICE_RECOVERY_DAYS` 後過期。
  如果失敗出在 Document Server 那邊（連不到、發生錯誤、檔案太大），回呼會回應錯誤，讓 Document Server 保留編輯並重試。

### 不支援／限制

- **公開分享連結只能檢視**（分享頁上的「檢視」按鈕）。沒有人能透過連結編輯或儲存。簽章設定只在連結（以及密碼，如果有）驗證通過後才發出，檔案端點每次請求都會重新檢查連結是否仍有效（沒被撤銷或過期），以及檔案是否在分享的項目底下。
- **唯讀的階段絕不會加入進行中的編輯階段：** 可檢視的人與連結持有人會拿到自己的文件 key（`…-ro`），所以只看得到已儲存的版本，看不到編輯者尚未儲存的變更。
- 復原區只保留**已送達** `fs` 的編輯。如果是 Document Server 本身送不出來，內容會留在它自己的快取裡：請維運它的人查看它的日誌。
- 舊格式（`.doc .xls .ppt .rtf`）與 **PDF 只能檢視**：要存回去需要轉換格式。請在編輯器裡轉換（另存新檔）後再上傳結果。
- 共同編輯的連線數受 Document Server 自己的授權限制（社群版：**撰寫時為 20 個同時連線，請自行確認**），而且它需要真正的資源（**至少 4 GB 記憶體**，請以廠商目前的需求為準；規格、免費版限制與付費版見 [HARDWARE.md 4.1–4.2](HARDWARE.md)）。
- 編輯內容在編輯階段結束前都存在 Document Server 的快取：請備份並監控它的 `Data` volume。
- 如果編輯階段*第一個*開啟的人失去編輯權，這個階段的儲存會記在其他仍可編輯的人名下；沒有人可以編輯時則拒絕（見上文）。

## 網路與 TLS（最常出問題的部分）

```
瀏覽器 ──▶ Document Server        載入編輯器並使用 WebSocket（FS_ONLYOFFICE_URL）
Document Server ──▶ fs            下載檔案、送回儲存          （FS_PUBLIC_URL / FS_ONLYOFFICE_FS_URL）
fs ──▶ Document Server            下載編輯後的檔案            （FS_ONLYOFFICE_INTERNAL_URL）
```

1. **相同的協定。** `fs` 用 HTTPS 的話，Document Server 也要用 HTTPS。把兩者都放在 TLS 反向代理後面。
2. 代理必須放行 **WebSocket**（`Upgrade`/`Connection`），並允許大的請求內容與長的逾時。
3. **Document Server 必須能從它的容器裡連到 `fs` 的網址**：容器裡的 `localhost` 是容器自己。較新的 Document Server 預設拒絕私有／回送位址；如果 `fs` 在同一個私有網路，必須在 Document Server 的設定中允許（它的「request filtering」／私有 IP 設定，*請依你的版本查文件確認*）。只在你自己控制的網路上放寬。
4. 回呼裡的 Document Server 位址可能是內部主機名稱，這沒關係：`fs` 會忽略主機，改用 `FS_ONLYOFFICE_INTERNAL_URL`，所以請把它設成 `fs` 真正連得到的位址。
5. 不要對外開放 Document Server 的其他連接埠（資料庫、訊息佇列）。
6. 如果你替 `fs` 設了 `Content-Security-Policy`，請在 `script-src`、`frame-src` 與 `connect-src` 允許 Document Server 的來源。

## 檢查你的部署（正式使用前）

1. 在 `docs/onlyoffice/` 執行 `docker compose up -d`；`curl http://localhost:8080/healthcheck` 回傳 `true`。
2. 用上面的環境變數啟動 `fs`：日誌顯示 `OnlyOffice integration enabled`。
3. 上傳一個 `.docx`，按「編輯」：編輯器出現，瀏覽器主控台沒有混合內容或 WebSocket 錯誤。
4. 打幾個字，**關閉文件**，等幾秒：檔案多了一個新版本（「版本歷史」→「Edited online (OnlyOffice)」），內容有你打的字。檢查 `fs` 日誌有沒有 `[onlyoffice]` 錯誤。
5. 在**兩個瀏覽器**（兩個使用者）開啟同一個檔案：彼此看得到對方的游標與編輯；兩人都關閉後，只有**一個**新版本。
6. 編輯期間，從檔案清單上傳同一個檔案的新版本，再關閉文件：出現一份*衝突副本*，你上傳的版本不受影響。
7. 以*可檢視*的身分（以及透過公開分享連結）：檔案以唯讀開啟、無法修改，編輯進行中也看不到編輯者尚未儲存的變更。在開啟時撤銷連結：重新載入檢視器會失敗。
8. 把編輯者的配額設得很小，重做第 4 步：不會產生版本，`fs` 日誌說編輯已保留在復原區，左側選單出現「未儲存的編輯」。恢復配額後按「立即儲存」。
9. 其中一邊的 `JWT_SECRET` 設錯：開啟或儲存必須失敗（這就是保護在發揮作用）。
10. 編輯中重新啟動 Document Server，確認重新連線後沒有遺失任何內容；檢查它的 `Data` volume 的磁碟用量。

## 其他選擇

如果只是偶爾需要編輯，「下載 → 在電腦上編輯 → 上傳」本來就會產生新版本。
Collabora Online（WOPI）是另一個可自架的選擇，目前沒有整合。
