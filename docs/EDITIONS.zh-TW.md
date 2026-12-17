# 版本：社群版與 Pro 版

[English](EDITIONS.md) · **繁體中文**

這個專案是**社群版**。

| | 社群版（本專案） | Pro 版 |
|---|---|---|
| 檔案、資料夾、版本、回收桶、分享、群組、容量 | 有 | 有 |
| 兩步驟驗證、註冊審核、寄信 | 有 | 有 |
| OnlyOffice 編輯、S3 儲存、PostgreSQL | 有 | 有 |
| 單一登入（LDAP / Active Directory、OpenID Connect） | 無 | 有 |
| 雲端同步（Google Drive、OneDrive） | 無 | 有 |
| 掛載為網路磁碟（WebDAV） | 無 | 有 |
| AI 助理（Telegram / Discord / LINE，透過 MCP 連外部 AI） | 無 | 有 |

Pro 版的功能**完全不在**這份原始碼裡。部分文件（使用手冊、安裝手冊、README，中英文都一樣）原本是為完整產品寫的，仍會提到這些功能；`FS_LDAP_*`、`FS_OIDC_*`、`FS_SSO_*`、`FS_GOOGLE_*`、`FS_M365_*`、`FS_SYNC_*`、`FS_WEBDAV_*`、`FS_AGENT_*` 與 `FS_PDF_FONT` 這些設定在此版本沒有作用，`FS_LOCAL_LOGIN=false` 也會被忽略（只能用密碼登入）。

網頁程式裡仍留有少數 Pro 功能的介面文字，以及 LDAP / OpenID 的登入表單；因為伺服器不提供這些登入方式，所以不會顯示出來。

由 `tools/make-community.mjs` 依完整版的修訂 3e8cc5e 產生。
