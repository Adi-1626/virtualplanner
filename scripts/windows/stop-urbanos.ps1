# Stops only the processes started by start-urbanos.ps1 (PIDs in .urbanos-run\pids.json), including child trees.
# Hard tree stop (taskkill /T /F) is used; SQLite commits per request, so this is safe in practice.
param([switch]$Force, [switch]$NoPause)
$ErrorActionPreference = 'Continue'
$Root  = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$State = Join-Path $Root '.urbanos-run\pids.json'
$script:bad = $false

function Get-Listener($port) { Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -First 1 }

function Stop-Entry($name, $entry, $allowed, $cmdPattern) {
    if (-not $entry -or -not $entry.pid) { Write-Host "${name}: no PID recorded."; return }
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($entry.pid)" -ErrorAction SilentlyContinue
    if (-not $p) { Write-Host "${name}: PID $($entry.pid) already gone."; return }
    $started = $null; try { $started = [datetime]::Parse($entry.started) } catch {}
    $stale = $started -and $p.CreationDate -and ($p.CreationDate -gt $started.AddMinutes(2))   # PID reused later by something else
    if (($allowed -notcontains $p.Name.ToLower()) -or ($p.CommandLine -notmatch $cmdPattern) -or $stale) {
        Write-Host "${name}: PID $($entry.pid) is '$($p.Name)' and does not match the launcher; NOT killing." -ForegroundColor Yellow
        $script:bad = $true; return
    }
    Write-Host "${name}: stopping PID $($entry.pid) and its children..."
    & taskkill.exe /PID $entry.pid /T /F | Out-Null
}

if (Test-Path $State) {
    $s = Get-Content $State -Raw | ConvertFrom-Json
    Stop-Entry 'Frontend' $s.frontend @('cmd.exe') 'npm run dev'
    Stop-Entry 'Backend'  $s.backend  @('python.exe') 'uvicorn'
    Remove-Item $State -Force -ErrorAction SilentlyContinue
} else { Write-Host "No state file; nothing recorded to stop." }

Start-Sleep -Seconds 2
foreach ($port in 8000, 5173) {
    $l = Get-Listener $port
    if (-not $l) { Write-Host "Port $port is free." -ForegroundColor Green; continue }
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($l.OwningProcess)" -ErrorAction SilentlyContinue
    if ($Force) {
        Write-Host "Port $port held by PID $($l.OwningProcess) ($($p.Name)); -Force: killing." -ForegroundColor Yellow
        & taskkill.exe /PID $l.OwningProcess /T /F | Out-Null
        Start-Sleep -Seconds 1
        if (Get-Listener $port) { Write-Host "Port $port STILL in use." -ForegroundColor Red; $script:bad = $true }
    } else {
        Write-Host "Port $port is still held by PID $($l.OwningProcess) ($($p.Name)) - not started by this launcher; left running (use -Force to kill)." -ForegroundColor Yellow
        $script:bad = $true
    }
}
if (-not $NoPause) {
    if ($script:bad) { Write-Host "Press any key to close..."; $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown') }
    else { Start-Sleep -Seconds 3 }
}
if ($script:bad) { exit 1 } else { exit 0 }
