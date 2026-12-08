# Portable one-click launcher for UrbanOS (Windows).
# Starts FastAPI backend (:8000) and Vite frontend (:5173) in the background.
# Modes:
#   -Mode auto     (default): research when the .env written by Setup UrbanOS.bat says URBANOS_MODE=research (or a
#                  non-demo DATABASE_URL is set). With no configuration at all it STOPS and asks you to run setup:
#                  it never falls back to the synthetic demo silently.
#   -Mode demo     the small synthetic `backend/demo_twincity.db`, only when asked for explicitly.
#   -Mode research the real datasets; before starting, the data installation is checked (scripts/data/urbanos_data.py
#                  check) and the start is refused if anything is missing, so features never silently disappear.
#   -SkipDataCheck start research mode even if the data check fails (diagnosis only).
param(
    [ValidateSet('auto', 'demo', 'research')]
    [string]$Mode = 'auto',
    [switch]$NoBrowser,
    [switch]$NoPause,
    [switch]$SkipDataCheck,
    [int]$TimeoutSec = 90
)
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$RunDir = Join-Path $Root '.urbanos-run'
$LogDir = Join-Path $RunDir 'logs'
$StateFile = Join-Path $RunDir 'pids.json'
$Url = 'http://localhost:5173/'

function Fail($msg) {
    Write-Host ""
    Write-Host "FAILED: $msg" -ForegroundColor Red
    if (-not $NoPause) { Write-Host "Press any key to close..."; $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown') }
    exit 1
}
function Tail($f) { if (Test-Path $f) { Write-Host "--- last lines of $f ---"; Get-Content $f -Tail 25 | ForEach-Object { Write-Host $_ } } }
function Get-Listener($port) { Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -First 1 }
function Test-Backend {
    try { $r = Invoke-WebRequest 'http://127.0.0.1:8000/' -UseBasicParsing -TimeoutSec 3; return ($r.Content -match '"status"\s*:\s*"online"') } catch { return $false }
}
function Test-Frontend {
    foreach ($h in 'localhost', '127.0.0.1') {
        try { $r = Invoke-WebRequest "http://${h}:5173/" -UseBasicParsing -TimeoutSec 3; if ($r.Content -match '@vite/client|id="root"') { return $true } } catch {}
    }
    return $false
}
function Describe-Owner($port) {
    $l = Get-Listener $port
    if (-not $l) { return 'unknown' }
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($l.OwningProcess)" -ErrorAction SilentlyContinue
    "PID $($l.OwningProcess) ($($p.Name))"
}
function Import-DotEnv($path) {
    if (-not (Test-Path $path)) { return }
    Get-Content $path | ForEach-Object {
        $line = $_.Trim()
        if (-not $line -or $line.StartsWith('#')) { return }
        $idx = $line.IndexOf('=')
        if ($idx -lt 1) { return }
        $key = $line.Substring(0, $idx).Trim()
        $val = $line.Substring($idx + 1).Trim()
        if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
            if ($val.Length -ge 2) { $val = $val.Substring(1, $val.Length - 2) }
        }
        $existing = [Environment]::GetEnvironmentVariable($key, 'Process')
        if ([string]::IsNullOrWhiteSpace($existing) -and -not [string]::IsNullOrWhiteSpace($val)) {
            [Environment]::SetEnvironmentVariable($key, $val, 'Process')
        }
    }
}

# Load repo-root .env and backend/.env (process env vars already set win)
Import-DotEnv (Join-Path $Root '.env')
Import-DotEnv (Join-Path $Root 'backend\.env')

# --- prerequisites ---
$py = Join-Path $Root 'backend\.venv\Scripts\python.exe'
if (-not (Test-Path $py)) { Fail "Backend venv python not found: $py. Run 'Setup UrbanOS.bat' first." }
if (-not (Test-Path (Join-Path $Root 'frontend\node_modules'))) { Fail "frontend\node_modules missing. Run 'Setup UrbanOS.bat' (or 'npm ci' in frontend/)." }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail "node is not on PATH. Install Node.js 22.x." }

# Resolve operating mode
$effectiveMode = $Mode
if ($effectiveMode -eq 'auto') {
    $envMode = ($env:URBANOS_MODE + '').Trim().ToLower()
    if ($envMode -eq 'research') {
        $effectiveMode = 'research'
    } elseif ($env:DATABASE_URL -and ($env:DATABASE_URL -notmatch 'demo_twincity\.db')) {
        $effectiveMode = 'research'
    } elseif ($envMode -eq 'demo') {
        $effectiveMode = 'demo'   # demo chosen explicitly in .env
    } else {
        Fail ("UrbanOS is not set up on this PC: no data configuration was found (.env from Setup UrbanOS.bat is missing).`n" +
              "        Run 'Setup UrbanOS.bat' first. It downloads the approved datasets and writes the configuration.`n" +
              "        (Only for the small synthetic demo without real data: Start UrbanOS.bat -Mode demo)")
    }
}

if ($effectiveMode -eq 'demo') {
    $demoDb = Join-Path $Root 'backend\demo_twincity.db'
    if (-not $env:DATABASE_URL -or ($env:DATABASE_URL -match 'demo_twincity\.db')) {
        $demoDbSlash = $demoDb -replace '\\', '/'
        $env:DATABASE_URL = "sqlite:///$demoDbSlash"
    }
    if (-not (Test-Path $demoDb)) {
        Write-Host "Initializing synthetic demo database at $demoDb..." -ForegroundColor Cyan
        & $py (Join-Path $Root 'backend\seed.py') --demo --db $demoDb
        if ($LASTEXITCODE -ne 0) { Fail "Failed to generate demo database." }
    }
    Write-Host "Mode: DEMO (synthetic database: $demoDb)" -ForegroundColor Cyan
} else {
    $defaultResearchDb = Join-Path $Root 'backend\twincity.db'
    if (-not $env:DATABASE_URL) {
        if (-not (Test-Path $defaultResearchDb)) {
            Fail "Research mode requires DATABASE_URL (pointing to a scratch DB copy) or an existing backend\twincity.db."
        }
    } elseif ($env:DATABASE_URL -match '^sqlite:///(.+)$') {
        $sqlitePath = $matches[1]
        if (-not [IO.Path]::IsPathRooted($sqlitePath)) {
            $sqlitePath = Join-Path (Join-Path $Root 'backend') $sqlitePath
        }
        if (-not (Test-Path $sqlitePath)) {
            Fail "Configured DATABASE_URL SQLite file does not exist: $sqlitePath"
        }
    }
    # Data preflight: refuse to start with a partial dataset installation (that is how terrain/metro/infra used to
    # vanish silently, e.g. the 2026-12-02 terrain 503s).
    if ($env:URBANOS_DATA_RELEASE) {
        if (-not $SkipDataCheck) {
            Write-Host "Checking the UrbanOS data installation (release $($env:URBANOS_DATA_RELEASE))..."
            $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
            & $py (Join-Path $Root 'scripts\data\urbanos_data.py') check
            $rc = $LASTEXITCODE; $ErrorActionPreference = $old
            if ($rc -ne 0) {
                Fail ("The data installation is incomplete (problems listed above), so UrbanOS was NOT started.`n" +
                      "        Fix: double-click 'Update UrbanOS Data.bat' (use -Repair if files are damaged), or run Setup UrbanOS.bat again.")
            }
        }
    } else {
        # Hand-made research environment (e.g. a maintainer's own env script): at least the data roots must exist.
        $missing = @()
        foreach ($k in 'URBANOS_DATA_DIR', 'TWINCITY_OSM_INDEX') {
            $v = [Environment]::GetEnvironmentVariable($k, 'Process')
            if (-not $v) { $missing += "$k is not set" } elseif (-not (Test-Path $v)) { $missing += "$k points to a missing path: $v" }
        }
        if ($missing.Count -gt 0 -and -not $SkipDataCheck) {
            Fail ("Research mode without a complete data configuration:`n        - " + ($missing -join "`n        - ") +
                  "`n        Run 'Setup UrbanOS.bat' (recommended) or fix your environment variables.")
        }
        Write-Host "  (custom research environment: not managed by Setup UrbanOS.bat)" -ForegroundColor Yellow
    }
    Write-Host "Mode: RESEARCH" -ForegroundColor Cyan
    if ($env:URBANOS_DATA_RELEASE) { Write-Host "  Data release:       $($env:URBANOS_DATA_RELEASE)" }
    if ($env:URBANOS_DATA_DIR) { Write-Host "  URBANOS_DATA_DIR:   $($env:URBANOS_DATA_DIR)" }
    if ($env:TWINCITY_OSM_INDEX) { Write-Host "  TWINCITY_OSM_INDEX: $($env:TWINCITY_OSM_INDEX)" }
    if ($env:DATABASE_URL) { Write-Host "  DATABASE_URL:       $($env:DATABASE_URL)" }
}

New-Item -ItemType Directory -Force $LogDir | Out-Null

$state = @{ started = (Get-Date).ToString('o'); root = $Root; mode = $effectiveMode; backend = $null; frontend = $null }
if (Test-Path $StateFile) { try { $o = Get-Content $StateFile -Raw | ConvertFrom-Json; $state.backend = $o.backend; $state.frontend = $o.frontend } catch {} }
function Save-State { ($state | ConvertTo-Json -Depth 5) | Set-Content -Path $StateFile -Encoding utf8 }

# --- backend ---
$beLog = Join-Path $LogDir 'backend.log'; $beErr = Join-Path $LogDir 'backend.err.log'
if (Test-Backend) {
    Write-Host "Backend already running on :8000 - reusing."
} elseif (Get-Listener 8000) {
    Fail "Port 8000 is in use by $(Describe-Owner 8000), which is not UrbanOS. Free it or run Stop UrbanOS.bat -Force."
} else {
    Write-Host "Starting backend..."
    $p = Start-Process -FilePath $py -ArgumentList '-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', '8000' `
        -WorkingDirectory (Join-Path $Root 'backend') -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $beLog -RedirectStandardError $beErr
    $state.backend = @{ pid = $p.Id; started = (Get-Date).ToString('o'); exe = 'python.exe' }
    Save-State
}

# --- frontend ---
$feLog = Join-Path $LogDir 'frontend.log'; $feErr = Join-Path $LogDir 'frontend.err.log'
if (Test-Frontend) {
    Write-Host "Frontend already running on :5173 - reusing."
} elseif (Get-Listener 5173) {
    Fail "Port 5173 is in use by $(Describe-Owner 5173), which is not the UrbanOS frontend. Free it or run Stop UrbanOS.bat -Force."
} else {
    Write-Host "Starting frontend..."
    $p = Start-Process -FilePath "$env:ComSpec" -ArgumentList '/c', 'npm run dev -- --strictPort' `
        -WorkingDirectory (Join-Path $Root 'frontend') -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $feLog -RedirectStandardError $feErr
    $state.frontend = @{ pid = $p.Id; started = (Get-Date).ToString('o'); exe = 'cmd.exe' }
    Save-State
}

# --- readiness ---
$sw = [Diagnostics.Stopwatch]::StartNew()
$beOk = $false; $feOk = $false
Write-Host -NoNewline "Waiting for services"
while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
    if (-not $beOk) { $beOk = Test-Backend }
    if ($beOk -and -not $feOk) { $feOk = Test-Frontend }
    if ($beOk -and $feOk) { break }
    Write-Host -NoNewline "."; Start-Sleep -Seconds 2
}
Write-Host ""
if (-not $beOk) { Tail $beErr; Tail $beLog; Fail "Backend not healthy within $TimeoutSec s (http://127.0.0.1:8000/)." }
if (-not $feOk) { Tail $feErr; Tail $feLog; Fail "Frontend not responding within $TimeoutSec s ($Url)." }

Write-Host ""
Write-Host "UrbanOS is running ($effectiveMode mode)." -ForegroundColor Green
Write-Host "  App:      $Url"
Write-Host "  API:      http://localhost:8000/  (docs: /docs)"
Write-Host "  Logs:     $LogDir"
Write-Host "  Stop:     run 'Stop UrbanOS.bat' (or scripts\windows\stop-urbanos.ps1)"
if (-not $NoBrowser) { Start-Process $Url }
if (-not $NoPause) { Start-Sleep -Seconds 4 }
exit 0
