# OneDrive (Microsoft 365) sync

Two-way sync between one of your folders and a OneDrive folder (personal, work or school). The rules are the same as for [Google Drive sync](GOOGLE-SYNC.md).

## Administrator setup (once)

1. In the [Microsoft Entra admin center](https://entra.microsoft.com/): **App registrations → New registration**. Choose the account types you want to allow, and add a **Web** redirect URI: `<FS_PUBLIC_URL>/api/sync/m365/callback` (Admin → Advanced → OneDrive sync shows the exact address).
2. **API permissions → Add → Microsoft Graph → Delegated**: `Files.ReadWrite.All` and `offline_access`. For a work or school tenant an administrator may need to grant consent.
3. **Certificates & secrets → New client secret**; copy its **Value** (not the secret ID).
4. Enter the application (client) ID, the secret value and, if needed, the tenant under **Admin → Advanced → OneDrive sync**, or set `FS_M365_CLIENT_ID`, `FS_M365_CLIENT_SECRET` and `FS_M365_TENANT`. Values saved in the admin console win. The secret is stored encrypted and never shown again.

Tenant: empty = `common` (work, school and personal accounts), `organizations` (work or school only), `consumers` (personal only), or a tenant ID / domain for one organisation.

`FS_PUBLIC_URL` must be set. Client secrets expire (up to 24 months): renew it in Entra and save the new value here before it does.

## Using it

Sidebar → sync button → pick *OneDrive* → choose a folder → optionally type a OneDrive path such as `Documents/Work` (empty creates a new folder) → *Connect*.

## Notes

- Microsoft replaces the refresh token on every renewal; the new one is saved automatically. A connection that is not used for 90 days must be reconnected.
- OneNote notebooks, shortcuts to other drives and files without a hash are skipped. Files up to 512 MB.
- Deleted files go to the OneDrive recycle bin.
