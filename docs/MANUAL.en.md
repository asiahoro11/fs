# fs User Manual (English)

> **Editions:** this repository is the community edition. Single sign-on, cloud sync, WebDAV mounting, the AI assistant and the licence system belong to the Pro edition and are not part of it; parts of this document that describe them do not apply. See [EDITIONS.md](EDITIONS.md).

**English** · [繁體中文](MANUAL.md)

Welcome to **fs**! It is a file management system you can run on your own server: store files, share them with colleagues, and keep every version of every change, so a mistake can always be undone.

This manual is for **regular users** and **administrators**. You do not need to know how to program; just follow the steps.

> Covers version **v0.1.0** (updated 2026-12-10). If your system is an older version, some screens may look slightly different.
> This is the English translation of the [Traditional Chinese manual](MANUAL.md). The screenshots show the Traditional Chinese interface (use the language menu to switch your own screen to English); the button names in this text are the English interface names.

- To **install the system**, see the [Install and operations manual](INSTALL.en.md).
- To learn about **the project itself**, see the [README](../README.md).

## Contents

1. [First time: create an account and sign in](#1-first-time-create-an-account-and-sign-in)
2. [Getting to know the screen](#2-getting-to-know-the-screen)
3. [Files and folders](#3-files-and-folders)
4. [Editing files](#4-editing-files)
5. [Version history: nothing is lost](#5-version-history-nothing-is-lost)
6. [Trash](#6-trash)
7. [Sharing with others](#7-sharing-with-others)
8. [Groups](#8-groups)
9. [Account security: two-step verification](#9-account-security-two-step-verification)
10. [Cloud sync: keep a folder in step with Google Drive or OneDrive](#10-cloud-sync-keep-a-folder-in-step-with-google-drive-or-onedrive)
11. [AI assistant: manage your files from a chat app](#11-ai-assistant-manage-your-files-from-a-chat-app)
12. [For administrators: the Admin area](#12-for-administrators-the-admin-area)
13. [Troubleshooting and FAQ](#13-troubleshooting-and-faq)
14. [About the pictures in this manual](#14-about-the-pictures-in-this-manual)

---

## 1. First time: create an account and sign in

### 1.1 Sign in

Open the address your administrator gave you in a browser, enter your **sign-in ID or email** (either works) and your password, and press "Sign in". A sign-in ID only works after you have set one; see [9.5](#95-set-a-sign-in-id-optional).

![Sign-in page](manual-images/01-login.png)

- The "Language" menu lets you switch between English and 繁體中文 (after signing in it is in the account menu at the bottom left; on the sign-in page it is at the top right).
- If your company uses single sign-on (SSO) or company accounts (LDAP), the sign-in page also shows a "Sign in with …" button. Use that.
- If the administrator has set up email, the sign-in page also shows "**Forgot your password?**". Enter your email and you get a reset link (valid for 1 hour, usable once).

### 1.2 Create an account

If you are new, press "**New here? Create an account**" on the sign-in page, fill in your name, email and a password (at least 8 characters), optionally a short **sign-in ID** (see [9.5](#95-set-a-sign-in-id-optional)), and press "Create account".

![Create account](manual-images/02-signup.png)

What happens next depends on how the administrator set up the server:

| Situation | What you see |
|---|---|
| You are the **first** person to register on this system | You go straight in and automatically become an **administrator** |
| The server **requires approval** (the default) | "Request sent. An administrator will review it…". Signing in with your password is blocked until an administrator approves you, so please wait |
| The server **allows open registration** | You go straight in |
| The server **does not allow registration** | "Registration is disabled on this server". Ask an administrator to add an account for you |

### 1.3 What you see when you sign in while waiting for approval

If you sign in before you are approved you see "This account is still waiting for an administrator to approve it". This is normal; you did nothing wrong.

![Waiting for approval](manual-images/30-login-pending.png)

### 1.4 After approval: set up an authenticator app

Once an administrator approves your request, sign in with your password again. The system asks you to first **set up an authenticator app** (for example Google Authenticator, Microsoft Authenticator or 1Password). From then on every sign-in needs a 6-digit code as well. The steps are exactly the same as in [chapter 9](#9-account-security-two-step-verification).

> Accounts an administrator adds for you directly, and accounts that arrive through company single sign-on, skip this approval flow.

---

## 2. Getting to know the screen

After you sign in, the **sidebar** is on the left and the **content area** on the right. The sidebar has three blocks separated by thin lines: files, cloud sync and AI assistant, and Admin. Your storage use is shown at the bottom.

![File list](manual-images/03-files.png)

| Where | What it is |
|---|---|
| **My files** | Your own files and folders |
| **Shared with me** | Files and folders other people shared with you |
| **Groups** | Manage the groups you belong to |
| **Trash** | Deleted items wait here first and can be restored |
| **Cloud sync** | Keep one of your folders in step with Google Drive or OneDrive; see [chapter 10](#10-cloud-sync-keep-a-folder-in-step-with-google-drive-or-onedrive). It does not appear if the administrator has not opened it to you |
| **AI assistant** | Ask an AI to tidy your files from a chat app such as Telegram, Discord or LINE; see [chapter 11](#11-ai-assistant-manage-your-files-from-a-chat-app) |
| **Admin** | Only administrators see it (for administrators, "Cloud sync" and "AI assistant" live under Admin → "Advanced") |
| "… used" under the sidebar | How much storage you use; if the administrator set a limit it shows the amount used out of the limit |
| Account block at the bottom left (avatar, name) | Click it to open the **account menu**: **language**, **account security** (sign-in ID, two-step verification) and **sign out** |

### The action icons on each row

Move the mouse over a file or folder row and small icons appear on the right (on a phone or touch screen they are always visible):

![Row action icons](manual-images/04-folder-actions.png)

| Icon | What it does | For |
|---|---|---|
| `</>` | **Edit** (or read-only view) a text file | Files |
| Down arrow | **Download** | Files |
| Clock | **Version history** | Files |
| Box with arrow | **Share** | Files, folders |
| Pencil | **Rename** | Files, folders |
| Red trash can | **Delete** (moves to the trash) | Files, folders |

A small tag such as `v3` next to a file name means the file has 3 versions.

---

## 3. Files and folders

### 3.1 Create a folder

Press "**New folder**" at the top right, type a name, and press "Create".

![New folder](manual-images/05-new-folder.png)

Click a folder's name to open it. The path bar at the top (for example "My files / Work documents") is clickable and takes you back up quickly.

### 3.2 Upload files

There are three ways; use whichever you like:

1. Press "**Upload**" and choose one or more files.
2. Press "**Upload folder**" and choose a whole folder. Its subfolders (even empty ones) are created too, and system junk files such as `.DS_Store` and `Thumbs.db` are skipped automatically.
3. **Drag files or folders into the browser window** and release the mouse when you see "Drop files to upload".

While uploading, an upload list shows the progress of each file. Situations you may meet:

- **Same name**: if the folder already has a file with that name it is not overwritten; a **new version** is added instead (the list says "New version v2"). If the content is identical it says "Identical to current version" and nothing changes.
- **Large files**: files over 8 MB are uploaded in pieces. If the network drops, the upload retries and resumes by itself; you can also press **Pause** and later **Resume**. Even if you close the whole tab, choosing the same file again continues where it stopped.
- **"Processing on server…"**: after a large file finishes uploading the server needs a moment to finish up. Please wait.
- **Cancel**: you can cancel an upload in progress from the upload list.
- **Out of space**: if you see "Storage quota exceeded", delete files and empty the trash, or ask an administrator to change your limit.

### 3.3 Download

Press the **Download** icon on that row.

### 3.4 Rename

Press the **pencil** icon, type the new name, and save. Two items in the same folder cannot have the same name.

### 3.5 Several items at once: select, move, delete

Tick the box at the far left of each row (or the box in the header row to "Select all"). A toolbar appears at the bottom of the screen:

![Multi-select toolbar](manual-images/06-multiselect.png)

- **Move**: opens a folder picker; open the folder you want and press "**Move here**".
- **Delete**: moves all selected items to the trash (you can restore them later).
- **Clear selection**: removes the ticks.

![Move to which folder](manual-images/07-move.png)

> With a mouse you can also **drag**: drag a file (or a whole selection) onto a folder, or onto a level of the path bar at the top, to move it there. Dragging works with a mouse only; with the keyboard use "tick + Move".

### 3.6 Preview images

Click an image's file name to see the picture in a window without downloading it first.

![Image preview](manual-images/16-image-preview.png)

### 3.7 Create an empty file (Word, Excel, PowerPoint, text)

Press "**New file**" at the top right, choose a type (Word document, Excel spreadsheet, PowerPoint presentation or text file), enter a name (the extension is added for you) and press "Create".

![New file](manual-images/41-new-file.png)

- A text file opens in the editor straight away; Word, Excel and PowerPoint files do too when the administrator has set up online Office (see [4.2](#42-word-excel-powerpoint-online-office-editing)). Otherwise the file appears in the list, ready to download and edit in Office on your computer.
- If something in the folder already has that name, nothing is overwritten: you are asked for another name.

---

## 4. Editing files

### 4.1 Text files: the built-in editor

Plain-text files (`.txt`, `.md`, `.json`, `.csv`, source code and so on, up to 1 MB and UTF-8 encoded) can be edited right in the browser, with no download and re-upload. Press the `</>` (edit) icon on that row:

![Text editor](manual-images/09-text-editor.png)

After you change something, "**Unsaved changes**" appears next to the title. Press "**Save**" at the top right (or `Ctrl+S` / `Cmd+S`) to save a **new version**; the old content stays in the version history.

![Unsaved changes](manual-images/10-editor-unsaved.png)

If you try to leave without saving (press "Back to folder", switch pages or reload), the system asks first:

![Discard unsaved changes](manual-images/11-discard-changes.png)

- **Cancel**: go back and keep editing.
- **Discard**: leave; the unsaved content is lost.

**What if two people edit the same file at once?** The system never lets you silently overwrite someone else's change. If someone saved a newer version before you press Save, you see "This file changed while you were editing" and choose:

- **Reload latest (discard my edits)**: see what the other person changed.
- **Overwrite with my text**: your content wins. The other version stays in the version history and can be restored at any time.

**Read-only view**: if someone gave you only "Can view" permission, the editor shows "Read-only: you can view this file but not change it".

If a file is too large or is not valid UTF-8 text, you are told to download it instead.

### 4.2 Word, Excel, PowerPoint: online Office editing

If the administrator has set up an OnlyOffice Document Server (see [ONLYOFFICE.md](ONLYOFFICE.md)), Word, Excel and PowerPoint files can also be opened in the browser and edited by several people at once:

- Content is **saved automatically**; a few seconds after everyone closes the document, a new version appears.
- If you see "The office editor could not be reached", something is wrong on the server side; tell an administrator.
- If a save cannot go through for some reason (for example the storage quota is full), the content is not lost. It is kept on the sidebar's "**Unsaved edits**" page. Fix the cause first (for example free up space) and press "**Save now**"; you can also download it, or choose "Discard".

> On a server without OnlyOffice, Office files can only be downloaded, not edited online.

---

## 5. Version history: nothing is lost

Every time you upload a file with the same name, or save after editing online, the system keeps one more version and **does not overwrite the old one**.

Press the **clock** icon on a row to see all versions:

![Version history](manual-images/08-versions.png)

Each version lists its number, time, size, who saved it, and a note.

- **Download** (arrow icon): download the content of that older version.
- **Restore this version**: make an old version the newest one. Note this does **not delete the versions after it**; it **adds a new version with the same content as the old one**. Nothing is lost, and even the restore itself can be restored.

> Administrators can set a version retention policy (for example keep only the latest N versions, or only the last few days). Old versions the system has cleaned up cannot be recovered, so download important versions yourself.

---

## 6. Trash

"Delete" does not really delete; it moves the item to the **Trash**. When you delete a folder, everything inside goes to the trash together.

![Trash](manual-images/18-trash.png)

### One item at a time

Each row has two icons (they appear when you point at the row):

- **Restore** (left-pointing arrow): put it back where it was.
- **Delete forever** (red trash can): delete it with all its versions. This **cannot be undone**, so you are asked to confirm first.

### Several items at once

Tick the box at the left of each row (the header box selects all). A toolbar appears at the bottom of the screen:

![Select items in the trash](manual-images/31-trash-select.png)

| Button | What it does |
|---|---|
| **Restore** | Put all ticked items back where they were |
| **Delete forever** | Permanently delete the ticked items. You first see "Delete N items forever?" to confirm, and it **cannot be undone** |
| **Clear selection** | Remove the ticks |

### Empty it in one go

When the trash is not empty, a red "**Empty trash**" button appears at the top right. It first asks "Empty the trash?" and tells you how many items will be deleted forever; after you confirm it runs, and it **cannot be undone**.

> Things in the trash **still use your storage space** until they are deleted forever. After a permanent delete the actual disk space is usually reclaimed by the system within about an hour, so the usage number may take a little while to go down.
> The trash only covers your own items; it never touches other people's files.

---

## 7. Sharing with others

Press the **Share** icon (box with arrow) on a row. There are two ways to share; switch between them with the tabs at the top.

### 7.1 People: share with people or groups on the system

![Share with people](manual-images/12-share-people.png)

**Share with a person**: type their email, choose a permission, and press "Add person".

| Permission | What the other person can do |
|---|---|
| **Can view** | Browse, download and preview, but not change |
| **Can edit** | Upload, change, rename and delete (inside what you shared) |

To change a permission use the drop-down at the right of the list; to stop sharing press the **×** at the right of the list.

**Share with a group**: in the "Groups" section choose a group and a permission and press "Add group". Everyone in the group gets that permission (including people in nested groups). Under each group you see "N members". **Check that number before sharing anything sensitive**, because who is in a group is decided by the group's managers.

When you share a folder, the other person can reach **everything inside that folder** (including things added later).

Only the file's **owner** can manage its sharing settings.

### 7.2 Link: for people without an account

Switch to the "**Link**" tab to create an address anyone can open:

![Create a share link](manual-images/13-share-link.png)

- **Password (optional)**: if set, the visitor must enter it to see the content.
- **Expires**: never, in 1 day, in 7 days, or in 30 days.
- After you press "Create link" the **new link is shown only once**; press "Copy" and save it right away (the system keeps only an encrypted fingerprint, so the full address cannot be shown again later).
- To stop sharing, press "**Revoke**" on that row and the link stops working immediately.

Someone who opens the link and finds a password set first sees:

![Enter the link password](manual-images/14-public-password.png)

After entering the password and pressing "Unlock" they can browse and download (a folder link lets them browse the whole folder but nothing outside it):

![Folder page of a public link](manual-images/15-public-folder.png)

If the link has expired, was revoked, or the address is mistyped, the page says "This link does not exist, has expired or was revoked".

### 7.3 "Shared with me": what others shared with you

Things others share with you appear under "**Shared with me**" in the sidebar. A small tag next to the name tells you your permission ("View only" or "Can edit").

![Shared with me](manual-images/17-shared-with-me.png)

---

## 8. Groups

A group is **a list you can share with in one go**. For example, create "Marketing team"; later, to share with the whole team, just pick that group instead of typing emails one by one.

Click "**Groups**" in the sidebar:

![Group list](manual-images/19-groups.png)

- Anyone can press "**New group**" at the top right; the creator automatically becomes that group's **manager**.
- Each row shows the group name, whether you are a manager, and the member count. Click a row to expand it.

Expanded:

![Group details and nested groups](manual-images/20-group-detail.png)

**Managers can:**

- **Add members**: type their email (they must already have an account).
- Remove members (× next to a member), **rename** the group, or **delete the group** (when it is deleted, every permission it granted disappears).

**Regular members can:** see the member list, or **leave the group** (losing every permission the group gave them). Managers cannot simply leave; delete the group instead.

**Nested groups**: a group can contain other groups, and the people inside get every permission granted to the upper group (several levels are allowed). Only a **manager of the upper group** can add one, and only groups **you manage or belong to** can be added. The system does not allow groups to contain each other (it shows "That would make the groups contain each other").

---

## 9. Account security: two-step verification

Two-step verification makes your account safer: even if someone learns your password, they cannot get in without the code on your phone.

Click the account block at the bottom left and choose "**Account security**". At the top of the window is the **sign-in ID** (see [9.5](#95-set-a-sign-in-id-optional)); below it is two-step verification, and, where it is offered, "Mount as a network drive" at the bottom (see [9.6](#96-mount-as-a-network-drive-webdav)):

![Account security](manual-images/21-security.png)

### 9.1 Turn it on

1. Press "**Turn on**" (or "Enable"); a QR code appears:

   ![Set up two-step verification](manual-images/22-2fa-setup.png)

2. In the authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password…) **scan the QR code**. If scanning is not convenient, choose to enter the setup key and type the key shown on screen, or press "Open in authenticator app".
3. Enter the **6-digit code** the app shows and press "Confirm and turn on".
4. The system shows **10 backup codes**. **They are shown only this once!** Press "Download" or write them down and keep them somewhere safe (not together with your password), then press "I have saved them".

### 9.2 How to sign in afterwards

After your email and password you get an "Enter your code" screen. Open the authenticator app and enter the 6-digit code.

- If your phone is not with you, enter one **backup code** instead. Each backup code can be used **only once**.
- The same code can be used only once; after 5 wrong tries in a row you have to start again from the password.
- Codes are calculated from the time, so **your phone's clock must be correct**. If codes keep being rejected, first check that the phone's time is set to automatic.

### 9.3 Turn it off

In the account security window press "Turn off". You must enter your **password** and a **code (or a backup code)** to switch it off.

### 9.4 Lost your phone and have no backup codes?

Contact an administrator. An administrator can **reset** your two-step verification from the Admin area (you are signed out, then sign in with the password only and set it up again). For safety an administrator should first confirm it really is you.

### 9.5 Set a sign-in ID (optional)

A sign-in ID is a name that is easier to remember than an email. Once set, you can sign in with **either the ID or your email** (your password and two-step verification stay the same).

1. Click the account block at the bottom left, choose "Account security", type it in the "Sign-in ID" field at the top, and press "Save".
2. Format: 3 to 32 characters, only letters, digits, dot (`.`), dash (`-`) and underscore (`_`), starting with a letter or digit. It is not case sensitive (`Alice` and `alice` are the same) and cannot be the same as someone else's.
3. **You can set it only once yourself.** After that the field is locked; to change or remove it later, contact an administrator (in "Admin → Users" they press the "Sign-in ID" button on that row).

### 9.6 Mount as a network drive (WebDAV)

You can connect your files to a computer or phone and open, save and drag them in Finder, File Explorer or a WebDAV app **as if they were a disk**.

![Mount as a network drive](manual-images/40-webdav.png)

1. Click the account block at the bottom left, choose "Account security" and scroll to "**Mount as a network drive (WebDAV)**".
2. Enter a device name (for example "Office Mac") and press "**Create WebDAV password**". The password is **shown only once**; copy it straight into the next step. Make one per device; up to 10.
3. Connect on the device with the address and user name shown in the window, and the WebDAV password (**not** your sign-in password):
   - **Mac**: Finder → "Go" → "Connect to Server" (⌘K).
   - **Windows**: File Explorer → "This PC" → "Map network drive", and tick "Connect using different credentials".
   - **iPhone / iPad**: the Files app → "⋯" at the top right → "Connect to Server".

Once connected:

- Your own files are at the top; what others share with you is in the "**與我共用**" (shared with me) folder (items with the same name get the sharer's name added).
- Saving over a file makes a **new version**, and deleting moves it to the **trash**; both can be undone in the web app.
- What you can do follows the sharing rights: a folder you can only view cannot be saved to. A top-level folder shared with you cannot be deleted or moved away, but it can be copied.
- When a device is lost or no longer used, press "**Revoke**" in the same place and it is cut off at once. Resetting your password or two-step verification, or "Sign out everywhere", also revokes every WebDAV password.

> Opening a file on the drive in desktop Word or Excel and saving it sometimes makes a new file instead of a new version. For documents whose full history matters, edit them in the web app.

---

## 10. Cloud sync: keep a folder in step with Google Drive or OneDrive

Cloud sync keeps **one of your folders** in step with a folder in Google Drive or OneDrive. By default it works **in both directions** (files added or changed here are copied to the cloud, and changes in the cloud are copied back); it can also upload only or download only. The system syncs automatically on the schedule you choose, from every few minutes to every few weeks.

> If "Cloud sync" is not in the sidebar, the administrator has not opened it to you (it may not be set up yet, or may be open only to members of certain groups). Please contact an administrator.

### 10.1 Connect a folder

1. Press "**Cloud sync**" in the sidebar.

   ![Cloud sync window: connected folders and the "Connect a folder" form](manual-images/32-sync.png)

   Each connection shows its direction (↔ two-way, → upload only, ← download only), its schedule and when it runs next.

2. Under "Cloud" choose **Google Drive** or **OneDrive**.
3. Under "Folder here" press "Choose…" and pick the folder you want to sync (any folder you have permission for).
4. (Optional) **Share the folder with a group**: pick a group and decide what it may do: "View only", or "View and edit (their edits are synced to the cloud too)". Only members of that group can see the synced files. If the administrator limited cloud sync to certain groups, you **must** pick one here.
5. (Optional) Paste the link of the cloud folder; **if you leave it empty a new empty folder is created in the cloud**.
6. (Optional) Choose the **direction, schedule, exclusions and alerts**, see [10.3](#103-direction-schedule-exclusions-and-alerts). Left as they are, sync is two-way on the administrator's default schedule.

   ![Connect a folder: direction, schedule, exclusions and alerts](manual-images/36-sync-options.png)
7. Press "**Connect Google Drive**" (or OneDrive). You are taken to the Google or Microsoft page to sign in and approve, and then return here automatically.

After that each connection lists its status and "last synced" time, and you can use:

| Button | What it does |
|---|---|
| **Sync now** | Do not wait for the schedule; sync once right now. When it finishes it shows how many were sent, received and conflicted |
| **Pause / Resume** | Stop for a while, then continue later |
| **Settings** | Change this connection's direction, schedule, exclusions and alerts |
| **History** | The last 50 runs: when, what started them (schedule, Sync now, first sync) and the result, including why a run failed |
| **Disconnect** | Stop syncing; files on both sides stay as they are and are not deleted |

### 10.2 The sync rules

- Changed on one side only: it is copied to the other side.
- **The same file changed on both sides**: your copy stays as it is, and the cloud content is saved next to it as "name (sync conflict date).extension". Neither copy is lost; you decide which to keep.
- Deleted on one side: the other side moves it to the **trash** (you can restore it). But if the other side was changed in the meantime it is not deleted; the file is put back instead.
- A move or rename counts as "delete the old one and add a new one", and both trash cans can bring it back.
- **Google Docs, Sheets and Slides (and OneNote notebooks) are not copied**, because they are not ordinary files.
- Safety guard: if **many deletions** show up at once, the system holds off and shows a notice. Check both folders; once you are sure the deletions are normal, disconnect and connect again.
- Large files (for example videos) are sent in pieces, so a whole file never has to be loaded at once. If one large file keeps failing, tell the administrator the error message shown on screen.

### 10.3 Direction, schedule, exclusions and alerts

Press "**Settings**" on a connected folder to change these options at any time, then press "Save and apply":

![A connection's settings](manual-images/37-sync-settings.png)

Press "**History**" to see the recent runs:

![Sync history](manual-images/38-sync-history.png)

- **Direction**
  - **Two-way** (default): copies both ways under the rules in 10.2.
  - **Upload only (this server → cloud)**: this side is the source and the cloud is made to match, good for a backup. Files deleted here are moved to the cloud's trash; files changed or deleted in the cloud are put back from here (the cloud keeps the old version). Files only in the cloud are left alone.
  - **Download only (cloud → this server)**: the cloud is the source and this side is made to match. Files edited here are overwritten with the cloud's content (the previous content stays in the version history). Files only here are left alone.
  - Changing the direction compares both sides afresh; nothing is read as deleted.
- **Schedule**: "Default" (the administrator's setting), "Custom" (every N **minutes / hours / days / weeks**) or "Manual only" (only when you press "Sync now"). The administrator can set a minimum; a shorter schedule cannot be saved.
- **Leave out**: one pattern per line, matched against file and folder **names** (case ignored). `*` matches anything, `?` one character, and a pattern ending in `/` matches folders only. For example `.DS_Store`, `~$*`, `*.tmp`, `node_modules/`. You can also skip files larger than a number of MB. Left-out items are **never copied and never deleted**. Rules the administrator sets for everybody apply as well and are listed below the box.
- **Alerts**: when ticked, you are told once when the sync **starts failing** and once when it **works again** (by email, and in the Telegram / Discord / LINE chats you linked in the AI assistant), not on every retry.

> The administrator must first enter the Google or Microsoft client details under "Admin → Advanced" before this works; see GOOGLE-SYNC.md and M365-SYNC.md. **Google requires the site to use an HTTPS domain name**, so a server reached only by IP address cannot use Google sign-in or Google Drive sync.

---

## 11. AI assistant: manage your files from a chat app

The AI assistant lets you talk to a bot in **Telegram, Discord or LINE** (text or voice) and ask it to find files, read content, create folders, save files and move things inside **the folder you chose**, and even turn photos into Word and PDF documents. You can also connect it to an outside AI (for example Claude Desktop).

The safety points: the AI **can only touch the folder you authorize** (and everything under it), and you decide the permission level and expiry. **It cannot delete anything itself**; it can only "ask to delete", and it happens only after you press "Confirm" (and it only moves things to the trash, so they can be restored).

Open the "AI assistant" page. It has two tabs at the top: **AI model** and **Folder access**.

### 11.1 AI model: who answers

![AI model tab](manual-images/33-ai-model.png)

- **Chat apps**: shows which chat apps the server is connected to (Telegram, Discord, LINE). "Not set" means the administrator has not connected it yet and the bot does not work for now, but you can still create grants in advance.
- **My AI service**: by default the **server's AI** answers your chats. You can switch to **your own AI account**, and the cost is charged to your account:
  1. Choose the AI service (Claude, OpenAI, Google Gemini, OpenRouter).
  2. Enter the **API key**. The key is stored encrypted and **is never shown again after saving**.
  3. Enter the **model name** (for Claude you can leave it empty for the default; for other services it is required, for example a model name listed on the service's website). For Claude you can also set "Reasoning effort".
  4. To confirm it is you, saving or removing a key needs your **current password** (and the code too if you use two-step verification; accounts that signed in through company single sign-on are not asked for a password).
  5. Press "**Save**", then "**Test**": success shows "It works: the AI answered."; a failure only tells you the kind of cause (key rejected, wrong model name, out of credit, cannot connect), so check that service's console.
  6. To go back to the server's AI, press "**Remove**".

> When you change to a different AI service, the current conversation in your chats starts over (conversations cannot carry across services). Each chat still has a daily usage limit. Every save, removal and test of yours is recorded in the "Activity log" (the key is never included).

### 11.2 Folder access: what the AI may touch

![Folder access tab](manual-images/34-ai-access.png)

**A grant = one folder + one permission level + an expiry.**

| Level | What the AI can do |
|---|---|
| **Read only** | List, search, read text files, look at images and PDFs. Cannot change anything |
| **Read & write** | Plus: create folders, save as text files (the same name adds a version, the old one is kept), move and rename, **receive files you send and produce Word / PDF documents** |
| **Can ask to delete** | Plus: ask to move things to the trash. It happens only if you press "Confirm" |

**Create a grant**: under "Create grant" enter a name (for example "Phone Telegram"), choose the level, press "Choose…" to pick the folder, choose an expiry (at most 180 days), and create it.

**Connect a chat app**:

1. On the grant's row press "**Pairing code**" to get a code like `ABCD-EFGH` (valid for 10 minutes, usable once).
2. In Telegram (or LINE, Discord) find your bot and send it a **private message** `/pair ABCD-EFGH`.
   (Discord's input box may intercept text that starts with `/`; you can send `!pair ABCD-EFGH` instead.)
3. When it succeeds, that chat is bound to this grant. From then on just give instructions by text or voice. Handy commands: `/reset` clears this conversation and `/unpair` removes the link.

The bot **only serves paired private chats**; group chats are ignored. "Linked chats" shows which are bound, and pressing "Unlink" disconnects one.

**Outside AI**: press "Outside AI" on the grant's row to create a key that lets an outside AI (MCP) work within that grant's scope. The key is **shown only once**; when you no longer need it, revoke it and access stops immediately.

**Deletions waiting for you**: when the AI asks to delete something, "Deletions waiting for you" appears at the top of the page (and the tab shows a red number). Press "Confirm" and the items move to the trash; if you do nothing, the request expires after 5 minutes.

**Revoke a grant**: press "Revoke" (and confirm once more) and the grant stops at once; chats linked to it are disabled too. The **Activity log** lists every action of the AI (including refused ones); it records only names and results, never file contents.

### 11.3 Send photos and files to the bot

When the grant level is "Read & write" or above, you can send the bot **photos or files** directly (up to 15 MB per file):

- **No caption**: the bot only saves the file in the **`inbox`** folder inside the granted folder and replies that it was saved to the inbox. Then you tell it what to do with it.
- **With a caption** (for example "Turn this receipt into Word and PDF"): the AI looks at the image or PDF, tidies the content, and produces a **Word (.docx)** file, a **PDF**, or both in the folder.

A PDF that contains Chinese text needs a Chinese font on the server (the administrator puts one on the server, see the install manual). Without it such a PDF fails, but Word is not affected.

---

## 12. For administrators: the Admin area

Only administrators see "Admin" in the sidebar. It has five tabs: **System** (two sub-tabs: System status and Overview), **Users, Groups, Audit log, Advanced**. Appearance, updates, mail, sign-in and licence settings are all under "Advanced".

> To protect the system, the server enforces some safeguards: you cannot disable or demote **yourself**; the **last** active administrator cannot be removed; a disabled account is signed out at once and cannot sign in by any means (password, LDAP, SSO), but its files and shares stay exactly as they were.

### 12.1 System → System status

See at a glance whether the server is healthy:

![Host status](manual-images/23-admin-host.png)

- Three half-circle gauges for **CPU, memory and disk**, plus **load average** and **uptime**. The disk is **the disk that holds the data**.
- Below are host information, server process, storage (database and file content size), activity (sign-ins, uploads in progress, requests and errors) and **health checks** (database, data directory writable, file storage).
- If the disk is nearly full, memory or load is too high, or a health check fails, a **"Needs attention"** warning appears at the top.
- While this tab is open it refreshes every 5 seconds, and the charts show the last 5 minutes.

### 12.2 Users

![User management](manual-images/24-admin-users.png)

At the top you can **search** by name or email, and next to it are the totals (how many users, administrators, disabled, space used, and how many are pending approval). Each person has a row showing storage use / limit, role, last sign-in, and a set of action buttons.

**Add user**: press "Add user" at the top right, enter name, email, sign-in ID (optional), password (at least 8 characters) and storage (empty = default), and tick "Make this user an administrator" if needed.

By default **"Require a new password and an authenticator app at first sign-in"** is ticked: the password you set is only temporary. At first sign-in the person must **choose their own new password** (different from the temporary one), scan the QR code with an authenticator app and enter the first code before getting in; the one-time recovery codes are then shown. Until then the user list marks the account "Awaiting 2FA setup". Untick it for an ordinary account that signs in at once with the password you set (the person can still turn on two-step sign-in later under Security).

![Add user](manual-images/28-admin-add-user.png)

**Approve new requests**: people who just registered are marked with a red "**Pending approval**". After you press "**Approve**" they can sign in and set up an authenticator app (their status becomes "Awaiting 2FA setup"); pressing "**Reject**" removes the request, and they can apply again.

> If email is set up, the system emails administrators when a new request arrives (to avoid flooding an inbox, several requests in a short time are merged into one email), and emails the applicant when they are approved. Without email, tell the person yourself.

**Buttons for each person:**

| Button | What it does |
|---|---|
| **Sign-in ID** | Set, change or remove this person's sign-in ID (leave empty to remove). Regular users can set theirs only once; after that an administrator handles every change |
| **Storage…** | Set this person's storage limit: inherit the default, unlimited, or a custom limit |
| **Disable / Enable** | After disabling, the person is signed out at once and cannot sign in; files and shares are kept |
| **Sign out everywhere** | End the person's sign-ins on all devices (they can sign in again afterwards) |
| **Reset password** | Set a new password for a local account; the person is signed out everywhere. Tell them through a secure channel |
| **Reset 2FA** | For when the person lost their phone; see [9.4](#94-lost-your-phone-and-have-no-backup-codes) |
| **Delete** | **Permanently** deletes the account with all its files, versions, share links and so on, and **cannot be undone**; you must type the person's email to confirm. If you may need the data later, use "Disable" instead |
| Role drop-down | Switch between "User" and "Admins" |

The **storage limit** window:

![Storage](manual-images/29-admin-quota.png)

> Usage counts **old versions and things in the trash**; identical files are counted once. If you set a limit lower than what the person already uses, existing files are kept but no new uploads are possible until space is freed. The default limit is set by the server (`FS_DEFAULT_QUOTA_GB`), not changed here.

### 12.3 Groups

![Group storage tiers](manual-images/25-admin-groups.png)

This lists all groups. Press "**Storage tier…**" to give a whole group (including nested groups) a shared storage limit. The rules are:

1. A **personal limit** set for someone on the "Users" page always wins;
2. With no personal setting, the **most generous** of the tiers of the groups the person belongs to is used;
3. If there is none, the server default applies.

Groups themselves are created by users on the "Groups" page; administrators only manage storage tiers here.

### 12.4 Audit log

![Audit log](manual-images/26-admin-audit.png)

Every admin action (creating a user, disabling, resetting a password, changing a limit, approving a request, cleaning up data…) is recorded with: **time, who did it, the action, the target, and details**. Check here when you want to know who changed what.

### 12.5 System → Overview: totals and maintenance

![Overview and maintenance](manual-images/27-admin-overview.png)

- At the top are the totals: number of users, administrators, disabled accounts, stored size, stored objects and unused objects.
- "**Server settings**" shows the settings currently in effect (default storage limit, password sign-in, single sign-on, version retention). These are **decided by the server operator with environment variables and cannot be changed on the web page**.
- "**Maintenance**" has two tools:
  - **Clean up unused data**: removes file content that no version uses, to free space. Data must be "unused" for over an hour before it is actually removed.
  - **Apply version retention policy**: immediately removes old versions according to the server's retention rules. **Removed versions cannot be restored.**

### 12.6 Advanced

![Advanced: sign-in methods](manual-images/35-admin-advanced.png)

Server-level settings are collected here. **They take effect as soon as you save, with no restart**; keys and passwords are stored encrypted and never shown again. The menu on the left is grouped by subject (features the licence does not cover are not shown):

| Group | Item | What it is for |
|---|---|---|
| **Server** | **Email (SMTP)** | Set up sending email (approval notices, password-reset mail) |
| | **Sign-in (SSO / OAuth)** | Lists the sign-in methods (Local accounts, OAuth / OpenID Connect, LDAP / Active Directory); click one to open its settings page, which has a connection test |
| | **License** | Paste the licence (it starts with `FSL1.`); shows who it is for, what it unlocks and when it ends. Single sign-on, cloud sync, WebDAV mounting and the AI assistant only appear while a valid licence covers them |
| **Cloud sync** | **Overview and rules** | See everyone's sync connections, schedules, status and each connection's history (no credentials are shown); limit cloud sync to certain groups; under "**Schedule and rules**" set the default schedule, the minimum time between runs, exclusions for everybody, and whether administrators are told when a sync fails (see below) |
| | **Google Drive**, **OneDrive** | Enter the Google / Microsoft client details so users can use cloud sync |
| **AI assistant** | **Chat apps and AI** | Connect Telegram, Discord and LINE, and set the **server's shared AI** (Claude, or OpenAI, Gemini, OpenRouter, or a self-hosted OpenAI-compatible service). It is used when a user has not entered their own AI |
| **My own** | **My cloud sync** | The administrator's own sync connections (regular users reach theirs from the sidebar) |
| | **My AI assistant** | The administrator's own AI model and folder grants (regular users reach theirs from the sidebar) |

WebDAV mounting needs no settings here: it is on when the licence covers it, and each person makes WebDAV passwords under their own account security (see [9.6](#96-mount-as-a-network-drive-webdav)).

![Cloud sync overview and rules: schedule and rules](manual-images/39-admin-sync-rules.png)

Settings saved on the web page **take priority over** the server's environment variables; pressing "Remove saved settings" returns to the environment-variable value. For details see SSO.md, GOOGLE-SYNC.md, M365-SYNC.md, AGENT.md and the [install manual](INSTALL.en.md).

### 12.7 Appearance: logo, system name and sign-in footer

Under **Advanced → General → Appearance** you can use your own branding. **Changes apply at once, no restart needed**:

- **Logo**: two slots, "Light mode" and "Dark mode (optional)". Press "Upload logo" and pick a file. SVG, PNG, JPEG and WebP work, up to 512 KB; an SVG, or a square PNG of at least 256 px, is best. Without a dark version the light one is used in dark mode too (upload a dark version if your logo disappears on a dark background). "Remove" returns to the built-in blue folder icon.
- **System name**: shown on the sign-in page and at the top left, up to 40 characters; empty uses the built-in name. When a logo is uploaded and no name is typed, only the logo is shown (good for a logo that already contains the name).
- **Sign-in page footer**: one line under the sign-in card, for example your organisation and a support address. Optional.

The logo appears in three places: the **sign-in page** (top of the card), the **menu at the top left** and the **browser tab icon**. An SVG that contains a script is refused.

### 12.8 Updates

Under **Advanced → Server → Updates**: it shows the installed version; only when you press **Check for updates** does it contact the update server (it never connects by itself). A new version is listed with its notes and the result of the signature check. When the signature is valid and this installation meets the requirements, **Update now** is offered: the server makes a backup, installs the update and restarts, and the page reloads by itself after about a minute. If something is wrong afterwards, press **Go back to the previous version**.

The update server address can be changed to your own, and extra trusted signing keys can be added; an update without a valid signature is never installed. The requirements, going back, and publishing your own updates are in [UPDATE.en.md](UPDATE.en.md).

---

## 13. Troubleshooting and FAQ

| Situation | What to do |
|---|---|
| Sign-in shows "Wrong email or password" | Check upper/lower case; too many wrong tries in a row block you for a while ("Too many attempts, try again later"), so try again later |
| Sign-in shows "This account is still waiting for an administrator to approve it" | Normal; wait for an administrator to approve, or contact one directly |
| Sign-in shows "This account has been disabled" | Contact an administrator |
| The code keeps being rejected | Check the phone's time is automatic; the code changes every 30 seconds, so enter the one currently shown; if it still fails use a backup code |
| Forgot password | If the sign-in page has "Forgot your password?" use it; otherwise ask an administrator to "Reset password". Resetting a password does **not** switch off two-step verification |
| Lost phone | Sign in with a backup code first; with no backup code ask an administrator to reset 2FA |
| Upload fails: "Storage quota exceeded" | Delete files you do not need **and empty the trash** (the trash counts too), or ask an administrator to change your limit |
| Upload fails: "File is too large" | Over the server's single-file limit (default 5 GiB) |
| A large upload that was half done vanished after reload | Choose the same file again and it resumes; an unfinished upload expires after 24 hours of no activity |
| "An item with this name already exists here" | One folder cannot hold two folders/files with the same name; pick another name |
| Cannot find a file | It may be in the trash; or you no longer have permission. To protect privacy, "no permission" and "does not exist" show the same message |
| A share link will not open | The link may have expired, been revoked, or the password was typed wrong |
| I deleted or changed a file by mistake | Deleted: restore it from the trash. Changed: restore the older version from the version history |
| No icons on the right of a file row | Move the mouse over that row and they appear |
| I want the English interface | Use the "Language" menu in the account menu at the bottom left (or at the top right of the sign-in page) |
| I want to sign in with an ID but have none | It is not set yet. After signing in, click the account block at the bottom left, choose "Account security" and set it once; see [9.5](#95-set-a-sign-in-id-optional) |
| I need to change my sign-in ID | You can set it only once yourself; ask an administrator to change it in "Admin → Users → Sign-in ID" |
| I want to clear the whole trash at once | Press "Empty trash" at the top right; to delete just a few, tick them and press "Delete forever"; see [chapter 6](#6-trash) |
| "Cloud sync" is not in the sidebar | The administrator has not opened it to you (not set up, or open only to certain groups); contact an administrator |
| Cloud sync says it is not enabled on this server | The administrator has not yet entered the Google / Microsoft details under "Advanced" |
| A large synced file keeps failing | Tell the administrator the error message shown on screen; a "sync conflict" copy appearing when both sides changed a file is not an error |
| The bot does not answer | On "AI assistant → AI model" check that the chat app is shown as on (if not, ask the administrator to set it up); then check the chat was paired with `/pair` and the grant has not expired or been revoked |
| "Test" fails for "My AI service" | Check by the kind of message: key, model name, credit; the password you enter when saving a key must be your current sign-in password |
| I sent a photo and asked for a PDF but it failed | The grant level must be "Read & write" or above; a PDF with Chinese text needs a Chinese font on the server, so ask the administrator to check; Word is not affected |

---

## 14. About the pictures in this manual

- All pictures were taken on a **throwaway demo instance**: a fresh data directory and made-up names and emails (`example.com`), with no real data. Colors and text on screen may differ slightly from your system depending on the version.
- The pictures show the **Traditional Chinese interface**. The same screens exist in English; choose English in the language menu.
- To show every button at once, the "row action icons" picture was taken with the icons always visible; in real use with a mouse they appear only when you point at that row.
- The host name in the "Host status" picture was replaced with a made-up name.
- Pictures retaken or added on 2026-12-10: the file list and folder actions, new folder, multi-select, move, version history, sharing (both tabs), image preview, account security and two-step setup (because of the new "New file" button and WebDAV section), Advanced (now a grouped menu on the left), plus the new "New file" and "Mount as a network drive" pictures. In the WebDAV picture the address was changed to the example `fs.example.com`; the WebDAV password shown existed only in the deleted demo environment.
- Pictures retaken or added on 2026-12-08: sign-in page, sidebar, trash (including selection), account security, user management, cloud sync, AI assistant (both tabs) and Advanced. The "Cloud sync" picture used **made-up client details** to make the form appear and is not connected to Google; in the "AI model" picture the chat apps show "Not set" because the demo has no bot connected.
- **The pictures do not cover**: the upload progress list (progress bars, pause, retry), the online Office editor and the "Unsaved edits" page (they need a separate OnlyOffice server), the code prompt at sign-in, the password-reset email and page (they need email set up), the individual single sign-on (SSO) settings pages, the status of a connected cloud sync, and real bot conversations. The text for these features is written from the interface text and design in the program and **was not tried out one by one**; in particular **real Google / OneDrive sync, and chatting from a chat app with your own AI key, have not been fully tested with real accounts**. If your environment differs from the description, trust what you see on screen, and please report it.
