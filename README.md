# UrbanOS (VirtualPlanner)

A map-first city planning, infrastructure, and digital-twin workspace for Pune with seven workspaces: Explore, Design, Underground, Environment, Simulate, Projects, and Reports.

---

## Quick Setup (Windows)

> **Your work stays safe:** Each teammate has their own local database (`%LOCALAPPDATA%\UrbanOS\work\app.db`). Running dataset updates (`Update UrbanOS Data.bat`) **never overwrites your edits, scenarios, or simulation runs**.

### 1. Clone the Repository

Open **PowerShell** and run:

```powershell
git clone https://github.com/Adi-1626/virtualplanner.git C:\dev\urbanos
```
```powershell
explorer C:\dev\urbanos
```

*(Keep the checkout outside OneDrive so files stay fast and SQLite databases do not lock.)*

### 2. Run Automatic Setup

In `C:\dev\urbanos`, double-click **`Setup UrbanOS.bat`**.

All Python dependencies, frontend packages, and approved datasets (~573 MB, SHA-256 verified) are installed and configured automatically. When setup starts, choose either dataset method:

- **Option 1 — Download automatically from Google Drive:**
  1. Press **Enter** (or type `1`).
  2. When a browser tab opens, sign in with the Google account that has Viewer access to the shared **UrbanOS-Data** folder and click **Allow** (read-only access).
  3. *If Google shows `Error 403: rate_limit_exceeded` (or Drive sign-in fails)*, setup will **not** abort — you can immediately pick **Select an already downloaded data folder** right from the fallback menu, or configure a dedicated UrbanOS Google OAuth client (see [Team Setup Guide](docs/urbanos/AUDIT_2026-11/TEAM_SETUP_GUIDE.md)).

- **Option 2 — Select an already downloaded data folder (Folder Picker):**
  1. Download the shared release folder (`2026.12.0` or `UrbanOS-Data`) from Google Drive in your browser and extract the zip if Google Drive compressed it.
  2. Type `2` when setup starts (or run `.\Setup UrbanOS.bat -SelectFolder`).
  3. Select the downloaded folder in the Windows folder picker. Setup still verifies every SHA-256 checksum, extracts the datasets, and creates your local database.

- **Cesium ion token *(optional, Step 6)*:**
  - For satellite imagery and 3D terrain, create a free token at https://ion.cesium.com/tokens, copy your **Default** token (starts with `eyJ`), and paste it when asked.
  - Press **Enter** to skip and use OpenStreetMap street tiles instead.

Wait until the window prints **`UrbanOS setup complete.`**

### 3. Start UrbanOS

Double-click **`Start UrbanOS.bat`**. Your browser will open **http://localhost:5173** automatically.

### 4. Stop UrbanOS

Double-click **`Stop UrbanOS.bat`** when finished.

### 5. Updating Code & Datasets

- **Code updates:** Run `git pull` inside `C:\dev\urbanos`.
- **Dataset updates:** Double-click **`Update UrbanOS Data.bat`** *(preserves your local working database and edits).*

---

## Troubleshooting

| Issue | Fix |
|---|---|
| **Google OAuth `Error 403: rate_limit_exceeded`** | Google's shared rclone OAuth client hit its rate limit. Setup offers the local folder picker automatically, or you can download the release folder manually in your browser and choose **Option 2**, or configure a dedicated UrbanOS Google OAuth client (see [Team Setup Guide](docs/urbanos/AUDIT_2026-11/TEAM_SETUP_GUIDE.md)). |
| **Google Drive access denied / folder not found** | Ask the maintainer to share **UrbanOS-Data** with your Gmail address. To switch Google accounts, run `.\Setup UrbanOS.bat -ReAuth` in PowerShell. |
| **Download interrupted partway through** | Run `Setup UrbanOS.bat` (or `Update UrbanOS Data.bat`) again — completed files are kept and partial downloads resume automatically. |
| **Map shows street tiles instead of satellite** | No Cesium ion token was saved. Run `Setup UrbanOS.bat` again and paste your token when prompted. |
| **Port 8000 or 5173 is already in use** | Double-click `Stop UrbanOS.bat` (or run `scripts\windows\stop-urbanos.ps1 -Force` in PowerShell). |

---

## Further Documentation

- [**Team Setup Guide**](docs/urbanos/AUDIT_2026-11/TEAM_SETUP_GUIDE.md) — snapshots, rollbacks, custom data paths, and maintainer release steps.
- [**RUN_URBANOS.md**](RUN_URBANOS.md) — CLI options, offline demo mode (`Start UrbanOS.bat -Mode demo`), and manual startup.
- [**docs/urbanos/URBANOS_OVERVIEW.md**](docs/urbanos/URBANOS_OVERVIEW.md) — product and workspace architecture overview.
