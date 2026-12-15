# System and hardware requirements (English)

**English** · [繁體中文](HARDWARE.md)

This guide describes the system and hardware the community edition of `fs` needs.

> **Please read this first:** the project has not been through formal performance testing. Only "Node.js version" and "PostgreSQL 13 or later" come from the project's other documents, and the OnlyOffice figures (section 4.1) from the vendor's own pages. The CPU, memory and disk figures for each size are **suggestions estimated from the architecture**, not measurements. After going live, watch **Admin → Host status** (CPU, memory and disk gauges with warnings) and adjust to your real use.

## 1. Basic requirements

| Item | Requirement | Notes |
|---|---|---|
| Operating system | Linux (Ubuntu 24.04 recommended); macOS only for development | See [INSTALL.en.md](INSTALL.en.md) |
| Software | **Node.js 22.13 or later** | Uses the built-in `node:sqlite`; nothing to compile and no heavy dependencies such as image processing |
| Architecture | One Node.js process | One process serves every request; no GPU needed |
| Database | SQLite (default, nothing to set up) or PostgreSQL 13 or later | For many users or a lot of data use PostgreSQL, see [POSTGRES.md](POSTGRES.md) |
| File storage | Local disk (default) or S3 | File contents are stored under their hash, not in the database |
| Network | Reverse proxy + HTTPS | The default limit is 5 GiB per file (`FS_MAX_UPLOAD_BYTES`); the proxy must allow large uploads |
| Tools on the server | `rsync`; with PostgreSQL also `pg_dump` / `pg_restore` | Used by the deploy and backup scripts; for the systemd user service run `sudo loginctl enable-linger "$USER"` once so it starts at boot |
| Computer used to deploy | `git`, `rsync` and SSH access to the server | Only needed when upgrading with `deploy/deploy.sh` |
| Port | 3000 by default (`PORT`) | Behind a reverse proxy set `HOST=127.0.0.1` and expose only the proxy's 80 / 443 |
| Time | The server's and the users' phones' clocks must agree | Two-step verification (TOTP) tolerates only about 30 seconds of difference |
| Users' side | A recent Chrome, Edge, Firefox or Safari; a phone authenticator app when two-step verification is used | The web app is built for ES2023; there has been no browser compatibility testing, so older browsers are not guaranteed |

## 2. Suggested sizes (by number of users)

"Users" means accounts, not the people uploading at the same moment.

| Size | CPU | Memory | Database | Notes |
|---|---|---|---|---|
| Trial, personal, home (1–5 people) | 1 vCPU | 1 GB | SQLite | A Raspberry Pi or the smallest cloud host will do |
| Small team (about 5–50 people) | 2 vCPU | 2 GB | SQLite | Most people only upload and download now and then |
| Medium (about 50–200 people) | 4 vCPU | 4 GB | **PostgreSQL** | With PostgreSQL on the same machine add about 1–2 GB of memory |
| Larger, or many uploads at once | Adjust from [Host status](#5-adjusting-after-go-live) | | PostgreSQL, files in S3 | Disk and bandwidth usually run out before CPU |

CPU is mostly spent **hashing and storing a file after the upload finishes** (minutes for multi-GB files); browsing and downloading are light.

## 3. Disk (the part most often underestimated)

The total is roughly:

> **file contents + version history + upload staging + backups + database**

| Item | How to estimate |
|---|---|
| File contents and version history | Every file keeps its full version history, so edited files take several copies; limit it with `FS_VERSION_KEEP_LAST` and `FS_VERSION_KEEP_DAYS` |
| Upload staging | Large uploads are staged in the data directory first: leave room for **the sum of the largest files uploaded at the same time** |
| OnlyOffice recovery area | Up to 1 GiB by default (`FS_ONLYOFFICE_RECOVERY_MAX_MB`), in `<data dir>/recovery` |
| Backups | Default `~/fs-backup`: database snapshots are kept for about 14 days, while **the file copy only grows** (named by hash, never deleted), so the backup disk must be at least as big as the data directory and keeps growing; it can be rebuilt after deleting a lot of data (see [deploy/README.md](../deploy/README.md)) |
| Database | Usually far smaller than the file contents; PostgreSQL snapshots and WAL are extra |

Recommendations:

- **Put the data directory and the backups on different disks** (better still different machines, with `FS_BACKUP_REMOTE`). A backup on the same disk fails with it.
- Keep **30% or more** free; Host status warns when disk space runs low.
- With `FS_STORAGE=s3` the files are in the bucket; you still need local room for upload staging, and the backup script does not cover the bucket (turn on versioning or replication there).

## 4. Optional components

| Component | Memory | Other |
|---|---|---|
| **OnlyOffice Document Server** (Office editing) | **About 4 GB or more** (specifications and the free edition's limits are in 4.1 and 4.2 below) | The first start takes a few minutes; best on a **separate host** with a stable connection to fs; watch the disk use of its own data volume |
| **PostgreSQL** | About 1–2 GB (small to medium) | See [POSTGRES.md](POSTGRES.md) |
| **Reverse proxy** (Caddy / nginx) | Very little | Must allow large uploads and turn off request buffering |

### 4.1 OnlyOffice Document Server specifications

The figures below come from OnlyOffice's own system-requirements pages ([Docker](https://helpcenter.onlyoffice.com/docs/installation/docs-community-sys-reqs-docker.aspx), [Linux](https://helpcenter.onlyoffice.com/docs/installation/docs-community-sys-reqs-linux.aspx)); **the vendor's current pages win**. The vendor also says they are "for reference only": real capacity depends on the number, type and size of documents.

| Item | Vendor's basic requirement |
|---|---|
| CPU | Single core 2 GHz or better; dual core or better recommended for production |
| Memory | 4 GB or more (Docker page). The Linux page lists 2 GB as the base, but every row of its user-size table says 4 GB, so plan for **4 GB** |
| Disk | At least 40 GB free |
| Swap | At least 4 GB (depends on the host operating system) |
| Platform | amd64 or arm64 (any version Docker supports); fs's example pins the image to `9.4.0.1`, do not use `latest` |

Minimum configuration by concurrent users (the vendor's definition: anyone with a document open, editing or just viewing; people signed in without a document open do not count):

| Concurrent users | CPU | Memory | Free disk |
|---|---|---|---|
| Fewer than 100 | Single core 2.8 GHz | 4 GB | 40 GB |
| 100–200 | Dual core 2.8 GHz | 4 GB | 80 GB |
| 200–400 | Quad core 2.8 GHz | 4 GB | 160 GB |
| 400 or more | A cluster is recommended (Kubernetes above 400 users); ask OnlyOffice for sizing | | |

Nothing extra is needed on the fs side for this, but fs's `<data dir>/recovery` (the recovery area, up to 1 GiB by default) and Document Server's `Data` volume both count towards disk.

### 4.2 Limits of the free edition (Community), and the paid editions

fs works with OnlyOffice's **free Community Edition** and also with the **paid editions** (Enterprise, Developer); they are set up the same way in fs (`FS_ONLYOFFICE_URL` and the JWT secret).

**Free edition (Community)**

- Licence: GNU AGPL v3; free and open source. If you modify its code you must publish the modified source under the AGPL; proprietary use needs a commercial licence.
- **A cap on simultaneous connections:** the project's own document ([ONLYOFFICE.md](ONLYOFFICE.md)) and community discussions mention **20 simultaneous editing connections** (one browser tab with the editor open counts as one). The current official FAQ and comparison page **do not state a number**, so ask OnlyOffice for the present limit before relying on it.
- No clustering, disaster recovery or multi-tenancy; no mobile web editors; no white label (you cannot replace OnlyOffice's branding).
- No guaranteed technical support or service level (SLA): only the community forum and documentation.
- The vendor positions it for "testing, personal use, development and small-scale deployments".

**Paid editions (kept as the upgrade path)**

| | Enterprise | Developer |
|---|---|---|
| Licence | Commercial | Commercial |
| Mobile web editors | Yes | Yes |
| Admin panel, central AI settings | Yes | Yes |
| Cluster, disaster recovery, multi-tenancy | Add-on | Add-on |
| Support | By plan: Basic (first reply in 48 h), Plus (24 h), Premium (12 h, with monitoring and clustering help) | Same as Enterprise |
| White label (your own branding) | No | Ask OnlyOffice |
| Embedding in your own app or SaaS, Automation API | No | Yes |

The vendor's comparison page publishes **no figures** for the connection limit, price or pricing model (per plan or per server); ask OnlyOffice sales.

**When to consider a paid edition:** more people regularly edit at the same time than the free limit allows; you need a cluster or high availability; you need the mobile editors; or you need support with a service level. For a small team editing Office files now and then, the free edition is usually enough.

Sources: [Community FAQ](https://helpcenter.onlyoffice.com/docs/faq/docs-community.aspx), [edition comparison](https://www.onlyoffice.com/compare-editions).

## 5. Adjusting after go-live

**Admin → Host status** refreshes every 5 seconds and shows CPU (per core), memory, the data disk, load, event-loop delay, database and staging sizes, active sign-ins and uploads, and warns when disk, memory or load look dangerous.

- Memory or event-loop delay stays high → add RAM or CPU, or move to PostgreSQL.
- Disk nearly full → set version retention, clean unused data (the maintenance tools under Admin → Overview), add disk or move to S3.
- Backups: run `bash ~/fs-app/deploy/backup.sh --check` regularly.

## 6. A simple place to start

- **Start small:** for a small team begin with 2 vCPU / 2 GB / SQLite and watch Host status for a week or two before changing anything; that works better than buying big up front.
- **For Office editing:** run fs and OnlyOffice on two machines, with at least 4 GB of RAM on the OnlyOffice one.
- **For lots of version history or big files:** plan disk and backup space first, then think about CPU.
