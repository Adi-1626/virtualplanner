# Running UrbanOS Locally (Portable Team Guide)

> **Teammates: follow [`docs/urbanos/AUDIT_2026-11/TEAM_SETUP_GUIDE.md`](docs/urbanos/AUDIT_2026-11/TEAM_SETUP_GUIDE.md).** It is the step-by-step version of this page (clone → `Setup UrbanOS.bat` → Google sign-in → Cesium token → `Start UrbanOS.bat`).

UrbanOS runs from a fresh clone with **zero machine-specific paths**. Two operating modes:

- **Research mode (what `Setup UrbanOS.bat` configures, the normal team setup):** the approved dataset release named in `data-registry/registry.json` (1.81 GB: app database seed, OSM roads/signals/buildings/metro index, infrastructure and tree indexes, terrain, environment, feasibility and synthetic demand), downloaded from the private shared Google Drive folder, SHA-256 verified, installed under `%LOCALAPPDATA%\UrbanOS`, plus your own working database copied once from the seed. The generated `.env` sets `URBANOS_DATA_DIR`, `DATABASE_URL`, `TWINCITY_OSM_INDEX`, `TWINCITY_FEAS_LAYERS`, `TWINCITY_OVERPASS_CACHE` and the other paths.
- **Demo mode (explicit only):** a small deterministic synthetic database (`backend/demo_twincity.db`) for offline UI work and CI. `Start UrbanOS.bat` uses it only with `-Mode demo`; it never falls back to demo silently.

Data registry, versions and the provisioning tool: `data-registry/` and `scripts/data/urbanos_data.py` (see its `--help`).

---

## 1. Prerequisites

- **Node.js 22.x** (`.nvmrc` = `22`; e.g., `nvm use 22` or Node 22 LTS Windows installer)
- **Python 3.12 or newer** (3.12, 3.13, 3.14+; Windows `py` launcher or `python` on `PATH`; CI uses 3.12)
- **A Google account** with access to the shared **UrbanOS-Data** Drive folder, and your own **Cesium ion token** (https://ion.cesium.com/tokens)
- **Shell (Windows):** Use **Windows PowerShell** or **Command Prompt** (never run `npm ci` or `npm install` from WSL against a Windows checkout — it replaces win32 native bindings).

---

## 2. First-Time Setup (Windows)

From the repository root:

### Option 1: One-click setup

Double-click **`Setup UrbanOS.bat`** (or run `powershell -File scripts\windows\setup-urbanos.ps1`). This will:

1. Check Node.js 22 and Python 3.12+ (via `py -0p`, without failing on a missing version).
2. Create `backend\.venv` and install `backend\requirements-dev.txt` (includes `requirements.txt` + `pytest` + `httpx`).
3. Run `npm ci` in `frontend\` from the committed `package-lock.json` (skipped when `node_modules` already matches the lock file).
4. Sign you in to Google Drive with **your own** account, read-only (pinned, SHA-256-checked rclone; token stored in `%LOCALAPPDATA%\UrbanOS\auth`, never in the repo).
5. Download the approved dataset release (resumable, retried, size- and SHA-256-verified), install it, and create your working DB from the seed if you have none.
6. Write the root `.env` (paths only) and ask for your Cesium ion token (`frontend\.env`).
7. Verify every file hash, the databases and the configuration.

Options: `-DataHome <folder>`, `-Source folder:<path>` (install from a local copy of the release folder), `-ReAuth`, `-RecreateVenv`, `-SkipInstall`, `-Demo` (also build the synthetic demo DB), `-NonInteractive`.

New dataset release approved? `git pull`, then **`Update UrbanOS Data.bat`** (also `-Rollback`, `-Repair`, `-Status`, `-Verify`, `-Snapshot <label>`, `-AdoptNewSeed`).

### Option 2: Manual setup, demo mode only (Windows PowerShell)

```powershell
Copy-Item .env.example .env
Copy-Item frontend\.env.example frontend\.env

cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install --upgrade pip
pip install -r requirements-dev.txt
python seed.py --demo

cd ..\frontend
npm ci
```

---

## 3. Running the App

### One-Click Start / Stop (Windows)

- **Start:** double-click **`Start UrbanOS.bat`** (or run `powershell -File scripts\windows\start-urbanos.ps1`).
  - Uses **Research Mode** from the `.env` written by Setup and first runs a data check (`scripts/data/urbanos_data.py check`); it refuses to start if data is missing. With no configuration it stops and asks you to run Setup (no silent demo fallback).
  - Pass `-Mode demo` or `-Mode research` to choose explicitly (`Start UrbanOS.bat -Mode demo`).
  - Starts backend (`http://127.0.0.1:8000`) and frontend (`http://localhost:5173`), waits up to 90 s, and opens the browser.
- **Stop:** double-click **`Stop UrbanOS.bat`** (stops only processes started by the launcher; pass `-Force` to free ports 8000/5173 if needed).
- **Logs / state:** stored in gitignored `.urbanos-run\`.

### Manual Two-Terminal Start (Demo Mode)

**Terminal 1 — Backend API (`http://localhost:8000`):**

```powershell
cd backend
.\.venv\Scripts\Activate.ps1
$env:DATABASE_URL = "sqlite:///./demo_twincity.db"
uvicorn main:app --host 127.0.0.1 --port 8000
```

**Terminal 2 — Frontend UI (`http://localhost:5173`):**

```powershell
cd frontend
npm run dev
```

---

## 4. Mode A: Standard Development / Demo Database

- **Never silently creates an empty DB:** `backend/database/connection.py` fails loudly if `DATABASE_URL` is unset and `backend/twincity.db` does not exist.
- **Deterministic synthetic seed:** Running `python backend/seed.py --demo` creates `backend/demo_twincity.db` (< 1 MB) containing:
  - Baseline (`base`) and a synthetic proposal (`demo_bus_priority`)
  - A 4-road connected street grid, 4 junctions, 4 synthetic buildings, 2 demand zones, 2 gateways, 1 underground utility alignment, and 1 saved study area
  - Standard reference tables (PCU factor sets, clearance rules, environment catalogue, dataset registry)
- **Resetting the demo DB:** `python backend\seed.py --demo --reset` recreates `backend\demo_twincity.db` cleanly.
- **Safety guard:** `seed.py --demo` refuses to write to `backend/twincity.db` unless `--force` is explicitly passed.

---

## 5. Mode B: Full Research Mode (External ~10 GB Dataset)

The full research dataset (~10 GB) and sealed holdout validation artifacts (`holdout_sealed/`) must remain **external to the Git repository**.

### Required External Layout

Obtain the approved research dataset bundle from your team's shared storage (e.g., `urbanos-data/` alongside or outside the repo):

```text
<URBANOS_DATA_DIR>/
├── raw/          # Raw downloaded sources + manifest.json
├── derived/      # Processed rasters/vectors + infra_index/<ver>/infra_index.sqlite
├── estimated/    # Estimated traffic & validation-v1 inputs
└── synthetic/    # Synthetic landuse-v1 and demand-v1/demand-v3 outputs
```

Optional local OSM databases (built via `python -m osm.build_index` / `python -m feasibility.build_layers`, or placed from team storage):

- `TWINCITY_OSM_INDEX`: path to `osm_index.db`
- `TWINCITY_FEAS_LAYERS`: path to `feasibility_layers.db`

### Configuring Research Mode

In your gitignored root `.env`:

```env
URBANOS_MODE=research
# Always point DATABASE_URL to a SCRATCH COPY of the project SQLite DB (forward slashes on Windows)
DATABASE_URL=sqlite:///C:/path/to/scratch/app-twincity.db
URBANOS_DATA_DIR=C:/path/to/urbanos-data
TWINCITY_OSM_INDEX=C:/path/to/osm_index.db
TWINCITY_FEAS_LAYERS=C:/path/to/feasibility_layers.db
```

> **Important:** Never point `DATABASE_URL` directly at a protected reference database, and never place `holdout_sealed/` or raw research data inside tracked Git paths.

---

## 6. Cesium Ion Token vs OpenStreetMap / Offline Fallback

- **With `VITE_CESIUM_ION_TOKEN` set in `frontend/.env`:** Google Maps Satellite imagery and Cesium World Terrain are available.
- **Without `VITE_CESIUM_ION_TOKEN`:** The 3D viewport skips Cesium Ion (zero 401 requests) and loads **OpenStreetMap standard tiles**.
- **Offline mode:** Set `TWINCITY_OFFLINE=1` for the backend (uses cached/local OSM only) and the browser automatically renders neutral plain ground if offline.

---

## 7. Verification Commands

From `frontend/`:

```powershell
npx tsc --noEmit --project tsconfig.app.json
npm run lint
npm test
npm run build
```

From `backend/` (with `.venv` activated):

```powershell
python -m pytest -v
```

---

## 8. Features Kept Disabled by Default (Pending Validation Approval)

Pre-registered Batch 5 model-behavior candidate fixes remain **feature-flagged OFF by default** (`harness-tools/rules/RULE_b13_b16.md`):

- `activityHourlyFix` / `hourlyFix` (`modeSplit.ts` / `StudyDemand.ts` / `AreaDemand.ts`) — **OFF**
- `groupByBearing` (`odmeAssignment.ts`) — **OFF**
- `redistributeSmallThroughCells` (`AreaDemand.ts`) — **OFF**
- `deterministicTermination` (`staticAssignment.ts`) — **OFF**
- Alternative sourced occupancy/peak-share tables (`tripRates.ts`) — **OFF** (`PUNE_TRIP_RATES` unchanged)
