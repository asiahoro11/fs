# Google Drive sync

Two-way sync between one of your folders and a Google Drive folder.

## Administrator setup (once)

1. In [Google Cloud Console](https://console.cloud.google.com/): enable the **Google Drive API** and configure the OAuth consent screen.
2. Create an **OAuth client ID** of type *Web application*.
3. Add `<FS_PUBLIC_URL>/api/sync/google/callback` as an authorised redirect URI (Admin → Advanced → Google Drive sync shows the exact address).
4. Enter the client ID and secret under **Admin → Advanced → Google Drive sync**, or set `FS_GOOGLE_CLIENT_ID` and `FS_GOOGLE_CLIENT_SECRET`. Values saved in the admin console win. The secret is stored encrypted and never shown again.

`FS_PUBLIC_URL` must be set (Google needs it for the redirect). The app requests the full `drive` scope, because syncing a folder that already exists needs it; for a public Google Workspace deployment this scope requires Google's app verification.

`FS_SYNC_INTERVAL_MIN` sets the minutes between automatic runs (default 5, `0` = only "Sync now").

## Using it

Sidebar → sync button → choose a folder → paste a Drive folder link (empty creates a new Drive folder) → *Connect Google Drive*.

## Rules

- Changed on one side only: copied to the other.
- Changed on both: your file stays; the Drive content is kept beside it as `name (sync conflict YYYY-MM-DD).ext`.
- Deleted on one side: moved to the other side's trash, unless that side changed meanwhile (then it is restored).
- Moves and renames count as delete + new; both trashes can undo it.
- Many deletions at once (more than half of the tracked items, and over 10) are held back.
- Google Docs / Sheets / Slides and files without a checksum are skipped.
- Files up to 512 MB.
- Disconnecting leaves every file on both sides as it is.
