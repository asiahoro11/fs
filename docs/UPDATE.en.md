# Updates (English)

**English** · [繁體中文](UPDATE.md)

The **Updates** tab in the admin area checks whether a new version exists and installs it with one click. This page explains how it works, what it needs, how to change the update source, and how to go back when an update goes wrong.

## 1. How it works

1. Only when you press **Check for updates** does the server contact the update server and read a small `latest.json` (version, notes, package address, sha256, signature). **It never connects by itself and sends nothing about this installation.**
2. The **signature** is verified: the package must be signed by a publisher key this installation trusts. An update whose signature does not match is **never installed**, so even a compromised update server cannot make your system install malicious code.
3. After you press **Update now** the server: downloads the package → checks sha256 and size → inspects the archive (no links, nothing outside the folder) → unpacks it to a scratch folder → runs the backup (`deploy/backup.sh`, it stops if the backup fails) → runs `npm ci` if the dependencies changed → renames the old version to `fs-app.prev` and puts the new one in place → restarts.
4. After the restart the page is unavailable for about a minute and reloads by itself when it is back.

If any step fails, it stops **before** the new version is put in place and the system stays as it was.

## 2. Requirements

"Update now" appears only when all of these hold; otherwise the tab says why. You can still "Check for updates" and update by hand as described in [INSTALL.en.md](INSTALL.en.md).

| Requirement | Why |
|---|---|
| Run as a **systemd** service (see [INSTALL.en.md, section 4](INSTALL.en.md)) | The service manager (`Restart=always`) starts the program again after the update |
| The data folder (`FS_DATA_DIR`) is **outside** the program folder | An update replaces the whole program folder; the data must live elsewhere (`~/fs-data` is recommended) |
| `tar` on the server; and access to npm when the package changes the dependencies | Unpacking and installing packages |

## 3. Update source and trusted keys

Default source: `https://github.com/asiahoro11/fs/releases/latest/download/latest.json`. An administrator can change it at the bottom of the Updates tab to their own address (`http://` or `https://`); leaving it empty returns to the default.

- **Built-in key**: the publisher's public key is in the program (`packages/core/src/update-defaults.ts`). Nothing to configure with the default source.
- **Additional trusted keys**: when you run your own update server and sign with your own key, paste its public key (44 characters of base64, one per line) into "Additional trusted publisher keys". The built-in key keeps working.
- An update without a signature, with a signature that does not match, or that is not newer than the installed version **cannot be installed**. There is no "skip verification" option.

## 4. Going back to the previous version

After a successful update the old version stays in `fs-app.prev`, and the tab offers **Go back to the previous version**. The server then swaps the old version back and restarts (the faulty new one is renamed `fs-app.bad`; keep it to find out what went wrong, then delete it).

**Note**: if the new version changed the database layout, the old version may not be able to read what the new one wrote. Then restore the backup made before the update (see [INSTALL.en.md, section 8](INSTALL.en.md)) instead of only the program.

If the new version does not even start and the web page is gone, go back by hand on the server:

```bash
cd ~
mv fs-app fs-app.bad && mv fs-app.prev fs-app
systemctl --user restart fs
```

## 5. Publishing updates yourself (for anyone running an update server)

The format of `latest.json`:

```json
{
  "version": "0.2.0",
  "releasedAt": "2026-12-20",
  "notes": "Release notes (plain text)",
  "package": { "url": "fs-0.2.0.tar.gz", "sha256": "<64 hex digits>", "size": 4836638 },
  "signature": "<base64, Ed25519, over 'fs-update\n<version>\n<sha256>\n<size>\n'>"
}
```

`package.url` may be relative (to `latest.json`). The package is a `.tar.gz` holding the contents of the program folder (with the built `apps/web/dist` and `package-lock.json`); it may contain only regular files and directories.

Packages are made and signed by the project maintainers with a dedicated tool; you only need to provide the `latest.json` and `.tar.gz` described above.
