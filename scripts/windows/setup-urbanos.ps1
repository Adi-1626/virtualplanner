# UrbanOS first-time setup (Windows). Double-click "Setup UrbanOS.bat" in the repository root.
#
# What it does, in order (safe to run again at any time; nothing you made is overwritten):
#   1. checks Node.js 22 and Python 3.12 or newer
#   2. creates backend\.venv and installs backend\requirements-dev.txt
#   3. installs the frontend packages from package-lock.json (npm ci)
#   4. signs you in to the shared Google Drive folder (your own Google account, read-only)
#   5. downloads the approved dataset release named in data-registry\registry.json, verifies every SHA-256,
#      installs it under your data home (default %LOCALAPPDATA%\UrbanOS) and creates YOUR working database
#      from the approved seed (only if you do not have one yet)
#   6. writes the local .env (paths only, no secrets) and asks for your Cesium ion token
#   7. verifies the whole installation
#
# Options:
#   -DataHome <folder>   where datasets + your working DB live (default %LOCALAPPDATA%\UrbanOS)
#   -Source <spec>       gdrive (default) | folder:<path> (e.g. a Google Drive for desktop folder or a USB copy)
#   -ReAuth              sign in to Google Drive again (other account / expired sign-in)
#   -RecreateVenv        rebuild backend\.venv from scratch
#   -SkipInstall         skip the Python/npm installs (data + .env only)
#   -Demo                ALSO build the small synthetic demo database (for offline UI work; never the default)
#   -NonInteractive      never prompt (no token prompt; fails instead of opening the Google sign-in)
#   -NoPause             do not wait for a key at the end
param(
    [string]$DataHome,
    [string]$Source,
    [switch]$ReAuth,
    [switch]$RecreateVenv,
    [switch]$SkipInstall,
    [switch]$Demo,
    [switch]$NonInteractive,
    [switch]$NoPause
)
$ErrorActionPreference = 'Stop'
$env:PYTHONUTF8 = '1'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$LogDir = Join-Path $Root '.urbanos-run\logs'
New-Item -ItemType Directory -Force $LogDir | Out-Null
$LogFile = Join-Path $LogDir ("setup-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
try { Start-Transcript -Path $LogFile -Append | Out-Null } catch {}

function Step($n, $msg) { Write-Host ""; Write-Host "[$n/7] $msg" -ForegroundColor Cyan }
function Ok($msg) { Write-Host "      $msg" -ForegroundColor Green }
function Done($code) {
    try { Stop-Transcript | Out-Null } catch {}
    if (-not $NoPause) { Write-Host ""; Write-Host "Press any key to close..."; try { $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown') } catch {} }
    exit $code
}
function Fail($msg, $hint) {
    Write-Host ""
    Write-Host "SETUP STOPPED: $msg" -ForegroundColor Red
    if ($hint) { Write-Host "WHAT TO DO:    $hint" -ForegroundColor Yellow }
    Write-Host "Log: $LogFile"
    Done 1
}
# Run a native program without PowerShell 5.1 turning its stderr into a terminating error.
function Invoke-Native([string]$exe, [string[]]$argv) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { & $exe @argv | Out-Host; return $LASTEXITCODE } finally { $ErrorActionPreference = $old }
}
function Get-NativeOutput([string]$exe, [string[]]$argv) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & $exe @argv 2>$null; if ($LASTEXITCODE -ne 0) { return $null }; return ($out | Out-String).Trim() } catch { return $null } finally { $ErrorActionPreference = $old }
}
function Test-SupportedPythonVersion([string]$ver) {
    if ($ver -match '^(\d+)\.(\d+)(?:\.|$)') {
        $maj = [int]$matches[1]; $min = [int]$matches[2]
        return ($maj -gt 3) -or ($maj -eq 3 -and $min -ge 12)
    }
    return $false
}

Write-Host "UrbanOS setup" -ForegroundColor Cyan
Write-Host "  repository: $Root"
if ($Root -match '\\OneDrive\\') {
    Write-Host "  NOTE: this checkout is inside OneDrive. That works, but a short path such as C:\dev\urbanos is faster." -ForegroundColor Yellow
}

# ---------------------------------------------------------------------------------------- 1. toolchain
Step 1 'Checking Node.js and Python'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js is not installed.' 'Install Node.js 22 LTS from https://nodejs.org (or: winget install OpenJS.NodeJS.LTS), then run this setup again.' }
$nodeVer = Get-NativeOutput 'node' @('-v')
if ($nodeVer -notmatch '^v(\d+)\.') { Fail "Could not run node ($nodeVer)." 'Reinstall Node.js 22 LTS.' }
if ([int]$matches[1] -lt 20) { Fail "Node.js $nodeVer is too old." 'Install Node.js 22 LTS from https://nodejs.org.' }
if ([int]$matches[1] -ne 22) { Write-Host "      Node.js $nodeVer found; UrbanOS is tested with Node 22 (.nvmrc). Continuing." -ForegroundColor Yellow } else { Ok "Node.js $nodeVer" }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail 'npm is not on PATH.' 'Reinstall Node.js 22 LTS (npm is included).' }

$pyExe = $null; $pyArgs = @(); $pyVer = $null
if (Get-Command py -ErrorAction SilentlyContinue) {
    $list = Get-NativeOutput 'py' @('-0p')   # lists installed versions; never fails on a missing one
    $candidates = @()
    if ($list) {
        foreach ($line in ($list -split "`r?`n")) {
            if ($line -match '^\s*(-(V:(?:[^/\s]+/)?)?((\d+)\.(\d+)(?:-[^\s]+)?))\b') {
                $tag = $matches[1]; $maj = [int]$matches[4]; $min = [int]$matches[5]
                if (($maj -gt 3) -or ($maj -eq 3 -and $min -ge 12)) {
                    $shortTag = "-$($matches[4]).$($matches[5])"
                    $archRank = if ($tag -match '-32$') { 1 } else { 0 }
                    $candidates += [pscustomobject]@{
                        SortKey   = ($maj * 1000 + $min) * 10 + $archRank
                        ArgsToTry = @($shortTag, $tag) | Select-Object -Unique
                    }
                }
            }
        }
    }
    foreach ($c in ($candidates | Sort-Object SortKey)) {
        foreach ($arg in $c.ArgsToTry) {
            $v = Get-NativeOutput 'py' @($arg, '-c', 'import sys; print(sys.version.split()[0])')
            if (Test-SupportedPythonVersion $v) { $pyExe = 'py'; $pyArgs = @($arg); $pyVer = $v; break }
        }
        if ($pyExe) { break }
    }
    if (-not $pyExe) {
        $v = Get-NativeOutput 'py' @('-c', 'import sys; print(sys.version.split()[0])')
        if (Test-SupportedPythonVersion $v) { $pyExe = 'py'; $pyVer = $v }
    }
}
if (-not $pyExe) {
    foreach ($cmd in 'python', 'python3') {
        if (Get-Command $cmd -ErrorAction SilentlyContinue) {
            $v = Get-NativeOutput $cmd @('-c', 'import sys; print(sys.version.split()[0])')
            if (Test-SupportedPythonVersion $v) { $pyExe = $cmd; $pyVer = $v; break }
            elseif ($v) { Write-Host "      '$cmd' on PATH is $v (UrbanOS requires Python 3.12 or newer)." -ForegroundColor Yellow }
        }
    }
}
if (-not $pyExe) { Fail 'Python 3.12 or newer was not found.' 'Install Python 3.12 or newer from https://www.python.org/downloads/ (tick "Add python.exe to PATH" and keep the "py launcher"), then run this setup again.' }
$pyLabel = if ($pyArgs.Count) { "$pyExe $($pyArgs -join ' ')" } else { $pyExe }
Ok "Python $pyVer ($pyLabel)"

$backendDir = Join-Path $Root 'backend'
$venvDir = Join-Path $backendDir '.venv'
$venvPy = Join-Path $venvDir 'Scripts\python.exe'
$frontendDir = Join-Path $Root 'frontend'
$dataTool = Join-Path $Root 'scripts\data\urbanos_data.py'

# ---------------------------------------------------------------------------------------- 2. backend
Step 2 'Backend Python environment (backend\.venv)'
if (-not $SkipInstall) {
    if ($RecreateVenv -and (Test-Path $venvDir)) { Write-Host '      removing the old backend\.venv ...'; Remove-Item $venvDir -Recurse -Force }
    if (Test-Path $venvPy) {
        $vv = Get-NativeOutput $venvPy @('-c', 'import sys; print(sys.version.split()[0])')
        if (-not (Test-SupportedPythonVersion $vv)) {
            Fail "backend\.venv exists but uses an unsupported Python version (found '$vv'; requires Python 3.12 or newer)." 'Run: Setup UrbanOS.bat -RecreateVenv'
        }
    } else {
        Write-Host '      creating backend\.venv ...'
        if ((Invoke-Native $pyExe ($pyArgs + @('-m', 'venv', $venvDir))) -ne 0) { Fail 'Could not create backend\.venv.' 'Check that Python was installed with the venv module (python.org installer).' }
    }
    Write-Host '      installing backend packages (a few minutes the first time) ...'
    if ((Invoke-Native $venvPy @('-m', 'pip', 'install', '--disable-pip-version-check', '--upgrade', 'pip')) -ne 0) { Fail 'pip upgrade failed.' 'Check the internet connection and run setup again.' }
    if ((Invoke-Native $venvPy @('-m', 'pip', 'install', '--disable-pip-version-check', '-r', (Join-Path $backendDir 'requirements-dev.txt'))) -ne 0) {
        Fail 'Installing backend\requirements-dev.txt failed.' 'Check the internet connection and run setup again; see the log for the package that failed.'
    }
    if ((Invoke-Native $venvPy @('-c', 'import fastapi, uvicorn, sqlalchemy, rasterio, pyogrio, pandas, dotenv, pytest, httpx')) -ne 0) {
        Fail 'Backend packages are installed but cannot be imported.' 'Run: Setup UrbanOS.bat -RecreateVenv'
    }
    Ok 'backend packages installed'
} else { Write-Host '      skipped (-SkipInstall)' }
if (-not (Test-Path $venvPy)) { Fail 'backend\.venv is missing.' 'Run setup without -SkipInstall.' }

# ---------------------------------------------------------------------------------------- 3. frontend
Step 3 'Frontend packages (npm ci from package-lock.json)'
if (-not $SkipInstall) {
    $lock = Join-Path $frontendDir 'package-lock.json'
    $stamp = Join-Path $frontendDir 'node_modules\.urbanos-lock.sha256'
    $lockSha = (Get-FileHash $lock -Algorithm SHA256).Hash
    if ((Test-Path $stamp) -and ((Get-Content $stamp -Raw).Trim() -eq $lockSha)) {
        Ok 'node_modules already matches package-lock.json'
    } else {
        Push-Location $frontendDir
        try { $rc = Invoke-Native 'npm.cmd' @('ci', '--no-audit', '--no-fund') } finally { Pop-Location }
        if ($rc -ne 0) { Fail 'npm ci failed.' 'Close programs that may lock frontend\node_modules (editors, a running app: Stop UrbanOS.bat), check the internet connection, and run setup again.' }
        Set-Content -Path $stamp -Value $lockSha -Encoding ascii
        Ok 'frontend packages installed'
    }
} else { Write-Host '      skipped (-SkipInstall)' }

# ---------------------------------------------------------------------------------------- 4-5. data
$common = @()
if ($DataHome) { $common += @('--home', $DataHome) }
Step 4 'Google Drive access'
$srcArgs = @()
if ($Source) { $srcArgs = @('--source', $Source) }
if ($Source -and -not $Source.StartsWith('gdrive')) {
    Write-Host "      using data source $Source (no Google sign-in needed)"
} elseif ($NonInteractive) {
    Write-Host '      -NonInteractive: not opening the Google sign-in (an existing sign-in is used if present)'
} else {
    $authArgs = @($dataTool) + $common + @('auth')
    if ($ReAuth) { $authArgs += '--reset' }
    if ((Invoke-Native $venvPy $authArgs) -ne 0) { Fail 'Google Drive access is not working (see the message above).' 'Fix the step named above, then run Setup UrbanOS.bat again. Nothing needs to be deleted.' }
}

Step 5 'Downloading and verifying the approved datasets'
$provArgs = @($dataTool) + $common + @('provision') + $srcArgs
if ($NonInteractive) { $provArgs += '--no-auth' }
if ((Invoke-Native $venvPy $provArgs) -ne 0) { Fail 'Dataset provisioning did not finish (see the message above).' 'Run Setup UrbanOS.bat again: finished downloads are kept and interrupted ones resume.' }

# ---------------------------------------------------------------------------------------- 6. env + token
Step 6 'Local configuration (.env) and your Cesium ion token'
Ok '.env written by the data tool (paths only; no secrets)'
if (-not $NonInteractive) {
    if ((Invoke-Native $venvPy @($dataTool, 'set-token', '--if-missing')) -ne 0) { Write-Host '      token step skipped' -ForegroundColor Yellow }
}
if ($Demo) {
    Write-Host '      -Demo: also building the synthetic demo database (backend\demo_twincity.db) ...'
    if ((Invoke-Native $venvPy @((Join-Path $backendDir 'seed.py'), '--demo')) -ne 0) { Fail 'Demo database seed failed.' '' }
}

# ---------------------------------------------------------------------------------------- 7. verify
Step 7 'Verifying the installation (every SHA-256, databases, configuration)'
if ((Invoke-Native $venvPy (@($dataTool) + $common + @('verify'))) -ne 0) { Fail 'Verification found problems (listed above).' 'Run Update UrbanOS Data.bat -Repair, or ask the maintainer with the log file.' }

Write-Host ""
Write-Host "UrbanOS setup complete." -ForegroundColor Green
Write-Host "  Start the app:      double-click 'Start UrbanOS.bat'  (opens http://localhost:5173)"
Write-Host "  New data released:  git pull, then double-click 'Update UrbanOS Data.bat'"
Write-Host "  Setup log:          $LogFile"
Done 0
