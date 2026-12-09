# UrbanOS first-time setup (Windows). Double-click "Setup UrbanOS.bat" in the repository root.
#
# What it does, in order (safe to run again at any time; nothing you made is overwritten):
#   1. checks Node.js 22 and Python 3.12 or newer
#   2. creates backend\.venv and installs backend\requirements-dev.txt
#   3. installs the frontend packages from package-lock.json (npm ci)
#   4. lets you choose Google Drive auto-download OR an already-downloaded local folder (with fallback if Drive auth fails)
#   5. downloads/copies the approved dataset release named in data-registry\registry.json, verifies every SHA-256,
#      installs it under your data home (default %LOCALAPPDATA%\UrbanOS) and creates YOUR working database
#      from the approved seed (only if you do not have one yet)
#   6. writes the local .env (paths only, no secrets) and asks for your Cesium ion token
#   7. verifies the whole installation
#
# Options:
#   -DataHome <folder>   where datasets + your working DB live (default %LOCALAPPDATA%\UrbanOS)
#   -Source <spec>       gdrive | folder:<path> (if omitted, setup asks with Drive or a Windows folder picker)
#   -SelectFolder        start directly with the local folder picker
#   -SetupOAuth          prompt to save a dedicated UrbanOS Google OAuth client before Google Drive sign-in
#   -ReAuth              sign in to Google Drive again (other account / expired sign-in)
#   -RecreateVenv        rebuild backend\.venv from scratch
#   -SkipInstall         skip the Python/npm installs (data + .env only)
#   -Demo                ALSO build the small synthetic demo database (for offline UI work; never the default)
#   -NonInteractive      never prompt (no menus, no token prompt; fails instead of opening Google sign-in)
#   -NoPause             do not wait for a key at the end
param(
    [string]$DataHome,
    [string]$Source,
    [switch]$SelectFolder,
    [switch]$SetupOAuth,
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
function Invoke-StaDialog([scriptblock]$dialogScript, $arg1 = $null, $arg2 = $null) {
    if (-not [Environment]::UserInteractive -or $env:URBANOS_NO_GUI_DIALOG -eq '1') { return $null }
    $rs = $null; $ps = $null
    try {
        $rs = [runspacefactory]::CreateRunspace()
        $rs.ApartmentState = [System.Threading.ApartmentState]::STA
        $rs.ThreadOptions = [System.Management.Automation.Runspaces.PSThreadOptions]::ReuseThread
        $rs.Open()
        $ps = [powershell]::Create()
        $ps.Runspace = $rs
        $null = $ps.AddScript($dialogScript).AddArgument($arg1).AddArgument($arg2)
        $res = $ps.Invoke()
        if ($ps.HadErrors -or -not $res) { return $null }
        return ($res | Select-Object -Last 1)
    } catch {
        return $null
    } finally {
        if ($ps) { $ps.Dispose() }
        if ($rs) { try { $rs.Close() } catch {}; $rs.Dispose() }
    }
}
function Show-FolderBrowser([string]$description, [string]$initialDir = $null) {
    return Invoke-StaDialog {
        param($desc, $startDir)
        Add-Type -AssemblyName System.Windows.Forms | Out-Null
        [System.Windows.Forms.Application]::EnableVisualStyles()
        $owner = New-Object System.Windows.Forms.Form
        $owner.TopMost = $true
        $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
        $dlg.Description = $desc
        $dlg.ShowNewFolderButton = $false
        if ($startDir -and (Test-Path -LiteralPath $startDir -PathType Container)) { $dlg.SelectedPath = $startDir }
        try {
            if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {
                return $dlg.SelectedPath
            }
            return $null
        } finally {
            $dlg.Dispose()
            $owner.Dispose()
        }
    } $description $initialDir
}
function Show-JsonFilePicker([string]$title) {
    return Invoke-StaDialog {
        param($t, $unused)
        Add-Type -AssemblyName System.Windows.Forms | Out-Null
        [System.Windows.Forms.Application]::EnableVisualStyles()
        $owner = New-Object System.Windows.Forms.Form
        $owner.TopMost = $true
        $dlg = New-Object System.Windows.Forms.OpenFileDialog
        $dlg.Title = $t
        $dlg.Filter = 'Google OAuth JSON (*.json)|*.json|All files (*.*)|*.*'
        try {
            if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileName) {
                return $dlg.FileName
            }
            return $null
        } finally {
            $dlg.Dispose()
            $owner.Dispose()
        }
    } $title $null
}
function Test-FolderHasZipCandidates([string]$folder) {
    foreach ($pat in (Join-Path $folder 'urbanos-data-*.zip'), (Join-Path $folder '*\urbanos-data-*.zip'), (Join-Path $folder 'releases\*\urbanos-data-*.zip')) {
        if (Test-Path $pat) { return $true }
    }
    return $false
}
function Select-DataFolder([string]$py, [string]$dataTool) {
    while ($true) {
        Write-Host ""
        Write-Host "Opening the Windows Folder Picker..." -ForegroundColor Cyan
        Write-Host "Select the downloaded UrbanOS release folder (containing 'urbanos-data-*.zip', or a '2026.12.0' / 'releases' subfolder)."
        $picked = Show-FolderBrowser 'Select the downloaded UrbanOS dataset folder (e.g. 2026.12.0 or UrbanOS-Data)'
        if (-not $picked) {
            Write-Host "      No folder chosen in the picker window." -ForegroundColor Yellow
            $typed = (Read-Host "Paste folder path manually (or press Enter to go back)").Trim().Trim('"')
            if (-not $typed) { return $null }
            $picked = $typed
        }
        if (-not (Test-Path -LiteralPath $picked -PathType Container)) {
            Write-Host "      Folder does not exist: $picked" -ForegroundColor Red
            continue
        }
        if ($py -and (Test-Path -LiteralPath $py)) {
            if ((Invoke-Native $py @($dataTool, 'inspect-folder', '--path', $picked)) -ne 0) {
                $again = (Read-Host "Pick a different folder? [Y/n]").Trim().ToLower()
                if ($again -eq 'n') { return $null }
                continue
            }
        } elseif (-not (Test-FolderHasZipCandidates $picked)) {
            Write-Host "      WARNING: no 'urbanos-data-*.zip' archives found under $picked." -ForegroundColor Yellow
            $cont = (Read-Host "Use this folder anyway, or pick again? (use / [pick] / back)").Trim().ToLower()
            if ($cont -eq 'back') { return $null }
            if ($cont -ne 'use') { continue }
        }
        return (Resolve-Path -LiteralPath $picked).Path
    }
}
function Configure-OAuthInteractive([string]$py, [string]$dataTool, [string[]]$commonArgs) {
    Write-Host ""
    Write-Host "Dedicated UrbanOS Google OAuth Client Setup" -ForegroundColor Cyan
    Write-Host "  (Credentials are saved locally in %LOCALAPPDATA%\UrbanOS\auth\gdrive-oauth.json, never in git.)"
    Write-Host "  [1] Select downloaded Google Cloud 'client_secret_*.json' file"
    Write-Host "  [2] Paste Client ID and Client Secret manually"
    Write-Host "  [3] Cancel"
    $m = (Read-Host "Choose 1, 2, or 3 [1]").Trim()
    if ($m -eq '3') { return $false }
    if ($m -eq '' -or $m -eq '1') {
        $jsonPath = Show-JsonFilePicker 'Select Google Cloud OAuth client_secret_*.json'
        if (-not $jsonPath) {
            $jsonPath = (Read-Host "Paste full path to client_secret_*.json (or Enter to cancel)").Trim().Trim('"')
        }
        if (-not $jsonPath) { return $false }
        return ((Invoke-Native $py (@($dataTool) + $commonArgs + @('set-oauth', '--json', $jsonPath))) -eq 0)
    }
    if ($m -eq '2') {
        return ((Invoke-Native $py (@($dataTool) + $commonArgs + @('set-oauth'))) -eq 0)
    }
    return $false
}

Write-Host "UrbanOS setup" -ForegroundColor Cyan
Write-Host "  repository: $Root"
if ($Root -match '\\OneDrive\\') {
    Write-Host "  NOTE: this checkout is inside OneDrive. That works, but a short path such as C:\dev\urbanos is faster." -ForegroundColor Yellow
}

$dataToolEarly = Join-Path $Root 'scripts\data\urbanos_data.py'
$selectedMode = $null
if ($SelectFolder) {
    $selectedMode = 'folder'
} elseif ($Source) {
    $selectedMode = if ($Source.StartsWith('folder:')) { 'folder' } else { 'gdrive' }
} elseif (-not $NonInteractive) {
    while ($true) {
        Write-Host ""
        Write-Host "Choose how to obtain the UrbanOS datasets:" -ForegroundColor Cyan
        Write-Host "  [1] Automatically download data from Google Drive (default)"
        Write-Host "  [2] Select an already downloaded data folder using a folder picker"
        $ans = (Read-Host "Enter 1 or 2 [1]").Trim()
        if ($ans -eq '' -or $ans -eq '1') {
            $selectedMode = 'gdrive'
            break
        } elseif ($ans -eq '2') {
            $picked = Select-DataFolder $null $dataToolEarly
            if ($picked) {
                $selectedMode = 'folder'
                $Source = "folder:$picked"
                Ok "Using downloaded folder: $picked"
                break
            }
        } else {
            Write-Host "      Please enter 1 or 2." -ForegroundColor Yellow
        }
    }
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
if ($SelectFolder -and (-not $Source)) {
    $picked = Select-DataFolder $venvPy $dataTool
    if (-not $picked) { Fail 'No local data folder was selected.' 'Run Setup UrbanOS.bat again and choose a folder or Google Drive.' }
    $Source = "folder:$picked"
}
if ($SetupOAuth -and -not $NonInteractive) {
    $null = Configure-OAuthInteractive $venvPy $dataTool $common
}

Step 4 'Dataset source & Google Drive access'
if ($Source -and -not $Source.StartsWith('gdrive')) {
    if ($Source.StartsWith('folder:')) {
        $folderPath = $Source.Substring('folder:'.Length)
        while ((Invoke-Native $venvPy @($dataTool, 'inspect-folder', '--path', $folderPath)) -ne 0) {
            if ($NonInteractive) { Fail "Selected folder does not contain the approved release archives: $folderPath" 'Pass a folder containing the release archives or -Source gdrive.' }
            $retryPick = Select-DataFolder $venvPy $dataTool
            if ($retryPick) {
                $folderPath = $retryPick
                $Source = "folder:$folderPath"
            } else {
                Fail 'Selected folder could not be verified.' 'Download the release folder and re-run Setup UrbanOS.bat.'
            }
        }
    }
    Write-Host "      using data source $Source (no Google sign-in needed)"
} elseif ($NonInteractive) {
    Write-Host '      -NonInteractive: not opening the Google sign-in (an existing sign-in is used if present)'
} else {
    $authOk = $false
    while (-not $authOk) {
        $authArgs = @($dataTool) + $common + @('auth')
        if ($ReAuth) { $authArgs += '--reset' }
        if ((Invoke-Native $venvPy $authArgs) -eq 0) {
            $authOk = $true
            break
        }
        Write-Host ""
        Write-Host "Google Drive sign-in did not succeed (for example: Error 403 rate_limit_exceeded on rclone's shared client, cancelled login, or folder access)." -ForegroundColor Yellow
        Write-Host "How would you like to continue?" -ForegroundColor Cyan
        Write-Host "  [1] Select an already downloaded data folder on this PC (folder picker)"
        Write-Host "  [2] Retry Google Drive sign-in (new browser login)"
        Write-Host "  [3] Configure a dedicated UrbanOS Google OAuth client and retry"
        Write-Host "  [4] Exit setup"
        $fb = (Read-Host "Choose 1, 2, 3, or 4 [1]").Trim()
        if ($fb -eq '' -or $fb -eq '1') {
            $picked = Select-DataFolder $venvPy $dataTool
            if ($picked) {
                $Source = "folder:$picked"
                Ok "Switched to local data folder: $picked"
                $authOk = $true
            }
        } elseif ($fb -eq '2') {
            $ReAuth = $true
        } elseif ($fb -eq '3') {
            if (Configure-OAuthInteractive $venvPy $dataTool $common) { $ReAuth = $true }
        } elseif ($fb -eq '4') {
            Fail 'Google Drive access was cancelled.' 'Run Setup UrbanOS.bat again and select either Google Drive or a local downloaded data folder.'
        }
    }
}

Step 5 'Downloading and verifying the approved datasets'
while ($true) {
    $srcArgs = @()
    if ($Source) { $srcArgs = @('--source', $Source) }
    $provArgs = @($dataTool) + $common + @('provision') + $srcArgs
    if ($NonInteractive) { $provArgs += '--no-auth' }
    if ((Invoke-Native $venvPy $provArgs) -eq 0) { break }
    if ($NonInteractive -or ($Source -and -not $Source.StartsWith('gdrive'))) {
        Fail 'Dataset provisioning did not finish (see the message above).' 'Run Setup UrbanOS.bat again: finished downloads are kept and interrupted ones resume.'
    }
    Write-Host ""
    Write-Host "Google Drive dataset download failed." -ForegroundColor Yellow
    Write-Host "  [1] Select an already downloaded data folder on this PC (folder picker)"
    Write-Host "  [2] Retry Google Drive download"
    Write-Host "  [3] Configure dedicated UrbanOS OAuth client / sign in again, then retry"
    Write-Host "  [4] Exit setup"
    $fb2 = (Read-Host "Choose 1, 2, 3, or 4 [1]").Trim()
    if ($fb2 -eq '' -or $fb2 -eq '1') {
        $picked = Select-DataFolder $venvPy $dataTool
        if ($picked) { $Source = "folder:$picked" }
    } elseif ($fb2 -eq '2') {
        continue
    } elseif ($fb2 -eq '3') {
        $null = Configure-OAuthInteractive $venvPy $dataTool $common
        $null = Invoke-Native $venvPy (@($dataTool) + $common + @('auth', '--reset'))
    } else {
        Fail 'Dataset provisioning did not finish (see the message above).' 'Run Setup UrbanOS.bat again: finished downloads are kept and interrupted ones resume.'
    }
}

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
