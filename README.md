# UrbanOS (VirtualPlanner)

A map-first city planning, infrastructure and digital-twin workspace for Pune. It has seven workspaces: Explore, Design, Underground, Environment, Simulate, Projects and Reports. Product overview: `docs/urbanos/URBANOS_OVERVIEW.md`.

> The traffic model **fails validation** (UK TAG M3.1; see `docs/ENGINEERING_VALIDATION.md`). The app shows this on every traffic, ODME and emissions output. Treat those numbers as estimates for comparing options, not as forecasts.

## Runtime Requirements

- **Node.js 22.x** (see `.nvmrc`) and npm (installs from committed `frontend/package-lock.json` via `npm ci`)
- **Python 3.12.x** (see `.python-version`; dependencies in `backend/requirements.txt` and `backend/requirements-dev.txt`)
- Optional: **Cesium ion token** (without one, the 3D globe uses OpenStreetMap tiles and offline plain ground)
- Optional: **Eclipse SUMO** for micro-simulation (`SUMO_SETUP.md`)

## Team setup (real data)

Clone, double-click **`Setup UrbanOS.bat`** (signs you in to the shared Google Drive folder, downloads and verifies the approved dataset release, writes `.env`, asks for your Cesium ion token), then **`Start UrbanOS.bat`**. Step-by-step: [`docs/urbanos/AUDIT_2026-11/TEAM_SETUP_GUIDE.md`](docs/urbanos/AUDIT_2026-11/TEAM_SETUP_GUIDE.md). New data release: `git pull`, then **`Update UrbanOS Data.bat`**.

## Quick Start — Mode A: Standard Development / Demo Mode

Works on a fresh clone **without** the external ~10 GB research dataset or protected SQLite databases. Uses a deterministic synthetic demo database (`backend/demo_twincity.db`).

### Windows (One-Click)

1. Build `backend/demo_twincity.db` with the manual steps below (`python seed.py --demo`), or run `Setup UrbanOS.bat -Demo`, which also builds it next to the real data.
2. Run **`Start UrbanOS.bat -Mode demo`** (demo mode is never chosen automatically).
3. Double-click **`Stop UrbanOS.bat`** when finished.

### Manual Setup (Windows / macOS / Linux)

```bash
cp .env.example .env
cp frontend/.env.example frontend/.env

cd backend
python -m venv .venv
# Windows: .venv\Scripts\activate   macOS/Linux: source .venv/bin/activate
pip install -r requirements-dev.txt
python seed.py --demo
DATABASE_URL=sqlite:///./demo_twincity.db uvicorn main:app --reload --port 8000
```

In a second terminal:

```bash
cd frontend
npm ci
npm run dev             # http://localhost:5173
```

See **`RUN_URBANOS.md`** for full Windows PowerShell instructions, Demo vs Research Mode details, and troubleshooting.

## Mode B: Full Research Mode (External Datasets)

The complete ~10 GB research corpus (raw downloads, derived rasters/vectors, synthetic demand models, OSM index, and sealed holdout evaluation data) stays **external to Git**. To enable Full Research Mode:

1. Copy a research SQLite database to a **local scratch path** outside Git (never edit protected reference databases in place).
2. Set `URBANOS_MODE=research`, `DATABASE_URL`, `URBANOS_DATA_DIR`, `TWINCITY_OSM_INDEX`, and `TWINCITY_FEAS_LAYERS` in `.env` (see `.env.example` and `RUN_URBANOS.md`).
3. Sealed holdout files (`holdout_sealed/`) must remain external and are excluded by `.gitignore`.

## Verification Checks

- Frontend (from `frontend/`):
  - `npx tsc --noEmit --project tsconfig.app.json` (use `tsconfig.app.json`; `-p .` checks nothing)
  - `npm run lint`
  - `npm test`
  - `npm run build`
- Backend (from `backend/` with `.venv` active):
  - `python -m pytest -v`

## Where Things Are

- **Design** has categorised drawing tools. **Underground** has tunnel and utility alignments with depth profiles and cross-sections. **Projects** coordinates alternatives, assessments, conflicts and decisions.
- Press `Ctrl/⌘ K` to search workspaces, tools, layers and projects.
- Documentation: `docs/urbanos/` covers the redesign. The older module docs are in `docs/`.
