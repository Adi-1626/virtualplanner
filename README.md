# UrbanOS (VirtualPlanner)

A map-first city planning, infrastructure and digital-twin workspace for Pune. It has seven workspaces: Explore, Design, Underground, Environment, Simulate, Projects and Reports.

> **Important note:** The traffic model **fails validation** (UK TAG M3.1; see `docs/ENGINEERING_VALIDATION.md`). The app shows this warning on traffic outputs—treat numbers as estimates for comparing options, not forecasts.

---

## Quick Setup (Windows)

Follow these steps to get UrbanOS running on your PC with all approved datasets.

> **Your work stays safe:** Each teammate gets their own local database (`%LOCALAPPDATA%\UrbanOS\work\app.db`). Running dataset updates (`Update UrbanOS Data.bat`) **never overwrites your saved edits, scenarios, or runs**.

### 1. Install Required Tools (One-Time)

Install these three tools before starting:

1. **Git for Windows:** https://git-scm.com/download/win (default options are fine)
2. **Python 3.12 or 3.13:** https://www.python.org/downloads/
   - During installation, **tick "Add python.exe to PATH"** and keep **"py launcher"** ticked.
3. **Node.js 22 LTS:** https://nodejs.org/ (download the **LTS** installer)

Also make sure your Google account has been given Viewer access to the shared **UrbanOS-Data** Google Drive folder by the maintainer.

### 2. Download the Project

Open **PowerShell** (Start menu → type `PowerShell` → open it) and run these two commands:

```powershell
git clone https://github.com/Adi-1626/virtualplanner.git C:\dev\urbanos
```
```powershell
explorer C:\dev\urbanos
```

*(Keep the folder outside OneDrive so files stay fast and databases do not lock.)*

### 3. Run Automatic Setup

In the `C:\dev\urbanos` folder that opened, double-click **`Setup UrbanOS.bat`**.

All Python packages, frontend packages, and required datasets (~573 MB download, SHA-256 verified) are installed automatically. You only need to do two quick prompts:

1. **Google Drive sign-in:** A browser tab opens. Sign in with the Google account that has access to **UrbanOS-Data** and click **Allow** (read-only access).
2. **Cesium ion token *(optional)*:**
   - For satellite imagery and 3D terrain, create a free account at https://ion.cesium.com/tokens, copy your **Default** token (starts with `eyJ`), and paste it into the setup window when asked.
   - **Optional:** Press **Enter** to skip. UrbanOS still works using OpenStreetMap street tiles.

Wait until the window says **`UrbanOS setup complete.`**

### 4. Start the App

Double-click **`Start UrbanOS.bat`**.

Your browser will open **http://localhost:5173** automatically.

### 5. Stop the App

When you are done, double-click **`Stop UrbanOS.bat`**.

### 6. Future Updates

When new code or datasets are announced:

- **Code updates:** Open PowerShell in `C:\dev\urbanos` and run:
  ```powershell
  git pull
  ```
- **Dataset updates:** Double-click **`Update UrbanOS Data.bat`**.
  *(Your local working database and edits are preserved automatically.)*

### Common Setup Problems

| Problem | How to Fix |
|---|---|
| **"Python 3.12 or 3.13 was not found"** | Re-run the Python installer, tick **"Add python.exe to PATH"** and **"py launcher"**, then run `Setup UrbanOS.bat` again. |
| **Google Drive access denied / folder not found** | Ask the maintainer to share **UrbanOS-Data** with your Gmail address. To switch accounts, run `.\Setup UrbanOS.bat -ReAuth` in PowerShell. |
| **Download stopped partway through** | Run `Setup UrbanOS.bat` (or `Update UrbanOS Data.bat`) again—finished files are kept and partial downloads resume automatically. |
| **Map shows street tiles instead of satellite** | You skipped the Cesium ion token. Run `Setup UrbanOS.bat` again and paste your token when prompted. |
| **Port 8000 or 5173 is busy** | Double-click `Stop UrbanOS.bat` (or run `scripts\windows\stop-urbanos.ps1 -Force` in PowerShell). |

For advanced options (snapshots, rollbacks, custom folders, or maintainer release steps), see the full [**Team Setup Guide**](docs/urbanos/AUDIT_2026-11/TEAM_SETUP_GUIDE.md).

---

## Developer & Manual Reference

- **Runtime:** Node.js 22.x (`.nvmrc`), Python 3.12 / 3.13 (`.python-version`, `backend/requirements.txt`, `backend/requirements-dev.txt`), optional Eclipse SUMO (`SUMO_SETUP.md`).
- **Full CLI & Demo Mode:** See `RUN_URBANOS.md` for manual PowerShell setup, offline demo mode (`Start UrbanOS.bat -Mode demo`), and Mode B full research configuration.
- **Product overview:** `docs/urbanos/URBANOS_OVERVIEW.md` (redesign docs in `docs/urbanos/`, older module docs in `docs/`).

### Verification Checks

- Frontend (from `frontend/`):
  - `npx tsc --noEmit --project tsconfig.app.json` (use `tsconfig.app.json`; `-p .` checks nothing)
  - `npm run lint`
  - `npm test`
  - `npm run build`
- Backend (from `backend/` with `.venv` active):
  - `python -m pytest -v`
