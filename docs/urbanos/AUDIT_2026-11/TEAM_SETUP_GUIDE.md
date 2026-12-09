# UrbanOS — Team Setup Guide

**For:** every developer who needs UrbanOS running on their own Windows PC with the **same data and features** as everyone else.
**Time:** about 20–40 minutes the first time, mostly waiting for downloads.
**You need no technical knowledge beyond double-clicking files and copying one token.**

How the project is organised:

| What | Where | Who changes it |
|---|---|---|
| Source code | the private GitHub repository | everyone, through pull requests |
| Approved datasets (roads, buildings, terrain, …) | the shared Google Drive folder **UrbanOS-Data** | only the maintainer, as numbered releases (for example `2026.12.0`) |
| Which dataset release to use | `data-registry/registry.json` in the repository | the maintainer, through a reviewed pull request |
| **Your** database (your edits, scenarios, runs) | your own PC only (`%LOCALAPPDATA%\UrbanOS\work\app.db`) | you |

There is no shared server and no shared live database. Everyone starts from the same approved database seed and then works on their own copy.

---

## Part A — First-time setup

### A1. Install these once

| Program | Where to get it | Notes |
|---|---|---|
| **Git for Windows** | https://git-scm.com/download/win | default options are fine |
| **Node.js 22 LTS** | https://nodejs.org | choose the "LTS" button |
| **Python 3.12 or newer** (3.12, 3.13, 3.14, ...) | https://www.python.org/downloads/ | in the installer, tick **"Add python.exe to PATH"** and keep **"py launcher"** ticked |

Also make sure you have:
- **A Google account that the maintainer has added to the UrbanOS-Data folder.** Send the maintainer the Gmail address you want to use. You need Viewer access only.
- **Access to the private GitHub repository** (the maintainer invites your GitHub account).
- **About 5 GB of free disk space.** That covers 1.8 GB of datasets, about 0.6 GB of temporary downloads, and about 0.8 GB of program packages.

### A2. Get the code

Open **PowerShell** (Start menu → type `PowerShell` → open it) and run:

```powershell
git clone https://github.com/Adi-1626/virtualplanner.git C:\dev\urbanos
```
If the latest team setup changes are still on the improvement branch (`improve/web-data-audit`) before being merged into `main`, switch to it first:
```powershell
git -C C:\dev\urbanos checkout improve/web-data-audit
```
```powershell
explorer C:\dev\urbanos
```

A folder short path such as `C:\dev\urbanos` is best. Avoid OneDrive folders: they slow everything down and can lock database files.

### A3. Run the setup

In the folder that opened, double-click **`Setup UrbanOS.bat`**.

At the start of setup, choose how to provide the datasets:
- **`[1]` Automatically download from Google Drive (default)** — opens a browser tab at Step 4 to sign in read-only with the Google account that has Viewer access to **UrbanOS-Data**.
- **`[2]` Select an already downloaded data folder using a folder picker** — if you downloaded the `2026.12.0` (or `UrbanOS-Data`) folder in your browser or copied it from a USB drive, select that folder in the Windows folder picker (all SHA-256 checks, extraction, and local DB setup still run automatically).

If Google Drive sign-in fails at Step 4 (for example, `Error 403: rate_limit_exceeded` on rclone's shared client), setup will **not** terminate — choose the local folder picker, configure a dedicated UrbanOS Google OAuth client, or retry right from the menu.

You only have to act at two points (or one, if using a local folder):

1. **Step 4: Google sign-in (if Option 1 was chosen).** A browser tab opens. Choose the Google account the folder was shared with and press **Allow**. UrbanOS asks for **read-only** access to your Drive. The sign-in is stored only on your PC (`%LOCALAPPDATA%\UrbanOS\auth\`), never in the repository.
2. **Step 6: Cesium ion token** (this gives the app satellite imagery and 3D terrain):
   1. Go to https://ion.cesium.com/tokens and create a free account.
   2. Copy your **Default** token. It is a long text starting with `eyJ`.
   3. Paste it into the setup window. Right-click pastes in PowerShell, and the text stays hidden. Press **Enter**.

   You can press Enter without a token: the app still works, with OpenStreetMap maps instead of satellite imagery. You can add the token later by running setup again.

Wait for **`UrbanOS setup complete.`** in green. The first run downloads about 573 MB of datasets and checks every file against its SHA-256 fingerprint.

If the window says **SETUP STOPPED**, read the **WHAT TO DO** line underneath and see Part E. You can always run setup again: nothing is lost, and interrupted downloads continue where they stopped.

### A4. Start UrbanOS

Double-click **`Start UrbanOS.bat`**. Before starting, it checks your data. The browser then opens **http://localhost:5173**. Use `localhost`, not `127.0.0.1`.

The start window should say `Mode: RESEARCH` and `Data release: 2026.12.0` (or newer).

To stop the app, double-click **`Stop UrbanOS.bat`**.

### A5. Quick check that everything works

In the app you should see:
- the city of Pune with **roads and buildings**. The Explore panel shows about **2,303 road km, 2,445 buildings and 17,743 junctions**;
- **satellite imagery and 3D terrain** if you added a Cesium token (otherwise OpenStreetMap tiles);
- **metro lines and stations**: in Explore, turn on the layer *Existing metro (OSM, reference)*;
- the **Environment** workspace (trees, land cover, rainfall, air quality), **terrain** readouts, **feasibility** layers, **synthetic demand** and **traffic simulation**.

If something is missing, run **`Update UrbanOS Data.bat -Verify`**. It tells you exactly what is wrong.

---

## Part B — Everyday use

| I want to… | Do this |
|---|---|
| start / stop the app | `Start UrbanOS.bat` / `Stop UrbanOS.bat` |
| get the latest code | `git pull` in PowerShell inside the folder (or use GitHub Desktop) |
| see what data I have | `Update UrbanOS Data.bat -Status` |
| check every file and database | `Update UrbanOS Data.bat -Verify` |
| save a copy of my database | `Update UrbanOS Data.bat -Snapshot "before big edit"` |

To pass options to a `.bat` file, open PowerShell in the folder (in Explorer: **File → Open Windows PowerShell**) and type, for example:

```powershell
& ".\Update UrbanOS Data.bat" -Status
```

---

## Part C — When a new dataset release is announced

The maintainer will say something like "data release 2026.12.1 is approved". Then:

1. `git pull` (this brings the new release description into `data-registry/`)
2. double-click **`Update UrbanOS Data.bat`**
3. restart UrbanOS (`Stop UrbanOS.bat`, then `Start UrbanOS.bat`)

What the update does:
- It downloads only the parts that changed. Unchanged parts are reused from the release you already have.
- It verifies every file (size and SHA-256), installs the release next to the old one, and only then switches over.
- It **never touches your working database** or anything you created in the app.
- It keeps the previous release, so you can go back.

If the new release contains a **new database seed**, the update tells you, but it does not apply it. To start fresh from the new seed:

```powershell
& ".\Update UrbanOS Data.bat" -AdoptNewSeed
```

Your current database is saved as a snapshot first.

**Going back (rollback):**
```powershell
& ".\Update UrbanOS Data.bat" -Rollback
```
Run `Update UrbanOS Data.bat` again to return to the current release.

---

## Part D — Your database, snapshots and sharing work

- **Where it is:** `%LOCALAPPDATA%\UrbanOS\work\app.db`. It is created once from the approved seed and is yours.
- **Never** put it in Google Drive, OneDrive or GitHub. Syncing a live SQLite database corrupts it and overwrites other people's work.
- **Snapshots** are consistent copies, safe even while the app runs. They go to `%LOCALAPPDATA%\UrbanOS\work\snapshots\`, each with a `.json` that lists its SHA-256 and object counts:
  ```powershell
  & ".\Update UrbanOS Data.bat" -Snapshot "scenario-hinjewadi-v2"
  ```
- **Restore a snapshot** (the app must be stopped; your current DB is snapshotted first):
  ```powershell
  backend\.venv\Scripts\python scripts\data\urbanos_data.py db-restore "$env:LOCALAPPDATA\UrbanOS\work\snapshots\<file>.db" --yes
  ```
- **Sharing objects or scenarios with the team:**
  1. Make a snapshot.
  2. Send the `.db` and `.json` files to the maintainer privately. For example, upload them to the Drive subfolder `UrbanOS-Data/submissions/<your-name>/` if the maintainer gave you upload access there.
  3. The maintainer reviews the snapshot and, if it is approved, publishes it as the seed of a **new dataset release** (Part F4).
  4. Everyone else gets it through `git pull` + `Update UrbanOS Data.bat` + `-AdoptNewSeed`.

---

## Part E — Problems and what to do

| Message | Meaning | Fix |
|---|---|---|
| `UrbanOS is not set up on this PC` (Start) | no configuration yet | run `Setup UrbanOS.bat` |
| `The data installation is incomplete … NOT started` (Start) | a dataset file is missing or damaged | `Update UrbanOS Data.bat -Repair` |
| `Python 3.12 or newer was not found` | Python missing, older than 3.12, or not on PATH | install Python 3.12 or newer (Part A1), tick "Add to PATH", run setup again |
| `Google OAuth Error 403: rate_limit_exceeded` | rclone's shared OAuth client hit Google's limit | choose the local folder picker in the fallback menu (download the release folder in your browser), OR configure a dedicated UrbanOS Google OAuth client (Part F1b) |
| `Your Google account cannot read the UrbanOS data folder` / `not in the shared Drive folder` | the folder is not shared with the account you signed in with | send the maintainer your Gmail address; signed in with the wrong account? run `Setup UrbanOS.bat -ReAuth` |
| `Your Google Drive sign-in has expired` | the token was revoked or expired | `Setup UrbanOS.bat -ReAuth` |
| `The Google Drive folder ID is not set` | the maintainer has not finished publishing | tell the maintainer (Part F2) |
| `SHA-256 mismatch` | a download was corrupted, or the Drive file is not the approved one | run again; if it repeats, tell the maintainer (do not use the file) |
| `Not enough free disk space` | — | free space, or use another drive: `Setup UrbanOS.bat -DataHome D:\UrbanOS` |
| `shell environment overrides …` | an old variable is set in your terminal | open a new PowerShell window |
| map is OpenStreetMap, no satellite | no Cesium token | run setup again and paste the token |
| port 8000 or 5173 busy | the app is already running, or another program uses the port | `Stop UrbanOS.bat` (or `scripts\windows\stop-urbanos.ps1 -Force`) |

Logs: `.urbanos-run\logs\` in the repository (setup and app windows) and `%LOCALAPPDATA%\UrbanOS\logs\urbanos.log` (backend).

---

## Part F — Maintainer: publishing a dataset release

Only the maintainer does this. Approved releases are **immutable**: never replace or edit a file of a published version. Any change is a new version.

### F1. One-time: shared Google Drive folder

1. In https://drive.google.com create the folder **`UrbanOS-Data`** with the subfolder **`releases`**.
2. **Share → add each teammate's Google address as Viewer.** Keep **General access: Restricted**. **Never** use "Anyone with the link": the release contains layers with non-commercial or unknown licences (see `docs/urbanos/DATA_SOURCES_AND_LICENSES.md`).
3. Copy the folder ID from the address bar (`https://drive.google.com/drive/folders/<ID>`). Put it in `data-registry/registry.json` → `sources.gdrive.folder_id` and merge that change. The ID is not a secret: only people on the sharing list can read the folder. (Configured for `UrbanOS-Data`: `1hV1xMWAWEKZcs7PrAur-ZAgqTWAm7ZJ7`.)

### F1b. Dedicated UrbanOS Google OAuth client (avoids `Error 403: rate_limit_exceeded`)

By default, rclone uses its shared public OAuth client ID, which Google occasionally rate-limits (`Error 403: rate_limit_exceeded`). To use a dedicated UrbanOS Google OAuth client (never committed to Git):

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create/select a project (e.g. `UrbanOS-Data`).
2. **APIs & Services → Library →** search **Google Drive API → Enable**.
3. **Google Auth Platform / OAuth consent screen →** choose **External**, enter an App name (e.g. `UrbanOS Data Setup`), add scope `https://www.googleapis.com/auth/drive.readonly`, and under **Test users** add each teammate's Gmail address.
4. **APIs & Services → Credentials → + Create Credentials → OAuth client ID → Application type: Desktop app** → **Create** → **Download JSON** (`client_secret_*.json`).
5. On each teammate's PC (share the JSON or Client ID/Secret privately — **never** commit it to GitHub):
   - Either select option `[3]` during `Setup UrbanOS.bat` fallback / run `Setup UrbanOS.bat -SetupOAuth`, OR run:
     ```powershell
     backend\.venv\Scripts\python scripts\data\urbanos_data.py set-oauth --json "C:\path\to\client_secret_....json"
     ```
   Credentials are stored only in `%LOCALAPPDATA%\UrbanOS\auth\gdrive-oauth.json` (or `URBANOS_GDRIVE_CLIENT_ID` / `URBANOS_GDRIVE_CLIENT_SECRET` env vars), completely outside Git.

### F2. Built release `2026.12.0` (uploaded, verified, and approved)

Release `2026.12.0` (5 archives, `MANIFEST.json`, and `SHA256SUMS`; `572.7 MB` download / `1,805.9 MB` installed) is built at `C:\Users\adity\UrbanOS-data-release\2026.12.0\`, uploaded to `UrbanOS-Data/releases/2026.12.0/`, remote-verified against its manifest, and marked `approved` in `data-registry/registry.json`.

To re-verify or upload a future release from the maintainer staging folder:
- **Option 1, browser:** open `UrbanOS-Data/releases/` in Drive, create the folder `<version>`, and upload all 7 files once (Drive allows duplicate names, and `verify-remote` refuses duplicates).
- **Option 2, command line** (resumable; never overwrites):
  ```powershell
  backend\.venv\Scripts\python scripts\data\urbanos_data.py upload --version <version> --dir C:\Users\adity\UrbanOS-data-release\<version>
  ```

Then check the Drive copy against the manifest (size + MD5 for every archive):
```powershell
backend\.venv\Scripts\python scripts\data\urbanos_data.py verify-remote --version <version>
```
Finally, mark the release approved, then commit and merge `data-registry/`:
```powershell
backend\.venv\Scripts\python scripts\data\urbanos_data.py approve <version>
```

### F3. A new dataset version

1. Put the new or changed source files in the maintainer data store, and update `data-registry/release-spec.json` (source → destination path).
2. Build the release (it refuses a version number that already exists):
   ```powershell
   backend\.venv\Scripts\python scripts\data\urbanos_data.py build-release --version 2026.12.1 --source-root "C:\Users\adity\OneDrive\Desktop\Final_Year New\UbranOS" --out C:\Users\adity\UrbanOS-data-release --set-current --notes "what changed and why"
   ```
   `build-release` compares every source file with the audited SHA-256 values in the spec and stops on any difference. If a change is intended, re-run with `--accept-changed` and say why in `--notes`. Update the spec's `audit_*` values afterwards.
3. Upload (F2), run `verify-remote`, run `approve`, and open a pull request with the changed `data-registry/` files. When it is merged, announce: "git pull, then Update UrbanOS Data.bat".

### F4. A new database seed from an approved snapshot

```powershell
backend\.venv\Scripts\python scripts\data\urbanos_data.py build-release --version 2026.12.2 --source-root "C:\Users\adity\OneDrive\Desktop\Final_Year New\UbranOS" --out C:\Users\adity\UrbanOS-data-release --seed "<path to the approved snapshot .db>" --set-current --notes "seed: <whose changes, what was reviewed>"
```

Teammates keep their own databases until they choose `-AdoptNewSeed`.

### F5. What is deliberately NOT distributed

The complete list is in `data-registry/inventory.json`:
- **Research and processing data:** raw downloads, build inputs, harness runs and the OSM `.pbf`, 8.9 GB in total. Profile `research`, **pending licence approval**, not yet published.
- **Protected and sealed material:** `holdout_sealed`, the protected run artifacts and databases, copyrighted DPR/CMP PDFs, and `estimated/web-v1`. Custodian only, never uploaded.
- **Generated local files:** the working DB, caches and logs.

---

## Part G — Reference

**What the default ("complete") setup downloads: release 2026.12.0**

| Archive | Download | Installed | Enables |
|---|--:|--:|---|
| `core-db-osm` | 51.8 MB | 319.6 MB | database seed (20,736 objects); OSM roads, signals, buildings, **metro**; feasibility layers |
| `infra-index` | 191.4 MB | 817.9 MB | Explore municipal layers, merged buildings, underground screening, census wards |
| `trees-index` | 146.9 MB | 457.4 MB | Environment tree census (4.0 million trees) |
| `terrain-environment` | 176.9 MB | 204.2 MB | terrain (DEM v3), subsurface evidence, land cover, Sentinel-2, surface water, soil, air quality, rainfall |
| `synthetic-demand` | 5.7 MB | 6.9 MB | synthetic travel demand v1–v3 + trip ends |
| **Total** | **572.7 MB** | **1,805.9 MB** | 61 files, every one SHA-256 verified |

Setup also downloads Python packages from PyPI, npm packages from the npm registry, and **rclone 1.76.0** (the official build from downloads.rclone.org, about 32 MB). rclone is checked against the SHA-256 pinned in `data-registry/registry.json`.

**Files on your PC** (default data home `%LOCALAPPDATA%\UrbanOS`):

```
datasets\releases\<version>\   installed datasets (read-only) = URBANOS_DATA_DIR
datasets\active.json           active release + history (rollback)
downloads\                     temporary archives (*.part = resumable)
work\app.db                    your working database
work\snapshots\                your snapshots + automatic backups
cache\  logs\                  disposable
auth\rclone.conf               your Google sign-in (private; delete it to sign out)
tools\rclone\                  verified rclone
```

**The tool behind the .bat files:** `backend\.venv\Scripts\python scripts\data\urbanos_data.py <command>`. Commands: `provision`, `update`, `rollback`, `check`, `verify [--live]`, `status`, `auth [--reset]`, `set-token`, `db-snapshot`, `db-restore`, `adopt-seed`. Maintainer commands: `build-release`, `approve`, `upload`, `verify-remote`. `--source folder:<path>` installs from a local copy of the release folder: Google Drive for desktop, a USB disk, or the maintainer's staging folder.
