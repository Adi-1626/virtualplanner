# Update UrbanOS datasets to the release named in data-registry\registry.json ("Update UrbanOS Data.bat").
#
# Typical use after the maintainer announces a new data release:
#   1. git pull                        (brings the new data-registry manifest)
#   2. double-click Update UrbanOS Data.bat
#
# Your working database (work\app.db under the data home) and everything you created in the app are NEVER
# replaced by an update. Older releases stay installed so you can roll back.
#
# Options:
#   -Release <version>   install/switch to a specific approved release instead of the current one
#   -Rollback            switch back to the previously active release
#   -RollbackTo <ver>    switch to a specific installed release
#   -Repair              re-download a damaged release (the damaged copy is moved aside, not deleted)
#   -AdoptNewSeed        start a fresh working DB from the active release's seed (your current DB is snapshotted first)
#   -Snapshot <label>    save a snapshot of your working database and exit
#   -Status              show what is installed and exit
#   -Verify              re-check every SHA-256 and the databases, then exit
#   -Source <spec>       gdrive (default) | folder:<path>
#   -DataHome <folder>   data home (default: from .env, else %LOCALAPPDATA%\UrbanOS)
#   -NoPause
param(
    [string]$Release,
    [switch]$Rollback,
    [string]$RollbackTo,
    [switch]$Repair,
    [switch]$AdoptNewSeed,
    [string]$Snapshot,
    [switch]$Status,
    [switch]$Verify,
    [string]$Source,
    [string]$DataHome,
    [switch]$NoPause
)
$ErrorActionPreference = 'Stop'
$env:PYTHONUTF8 = '1'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$dataTool = Join-Path $Root 'scripts\data\urbanos_data.py'
$py = Join-Path $Root 'backend\.venv\Scripts\python.exe'

function Done($code) {
    if (-not $NoPause) { Write-Host ""; Write-Host "Press any key to close..."; try { $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown') } catch {} }
    exit $code
}
function Invoke-Tool([string[]]$argv) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { & $py $dataTool @argv | Out-Host; return $LASTEXITCODE } finally { $ErrorActionPreference = $old }
}
if (-not (Test-Path $py)) {
    Write-Host "UrbanOS is not set up on this PC yet (backend\.venv missing). Run 'Setup UrbanOS.bat' first." -ForegroundColor Red
    Done 1
}

$common = @()
if ($DataHome) { $common += @('--home', $DataHome) }
$srcArgs = @()
if ($Source) { $srcArgs = @('--source', $Source) }

Write-Host "UrbanOS data update ($Root)" -ForegroundColor Cyan
$head = (& git -C $Root log -1 --format='%h %cd' --date=short 2>$null)
if ($head) { Write-Host "  code: $head   (run 'git pull' first to receive newly approved data releases)" }

if ($Status) { Done (Invoke-Tool ($common + @('status'))) }
if ($Verify) { Done (Invoke-Tool ($common + @('verify'))) }
if ($Snapshot) { Done (Invoke-Tool ($common + @('db-snapshot', '--label', $Snapshot))) }
if ($Rollback -or $RollbackTo) {
    $a = $common + @('rollback')
    if ($RollbackTo) { $a += @('--to', $RollbackTo) }
    Done (Invoke-Tool $a)
}
if ($AdoptNewSeed) {
    Write-Host "This replaces your working database with the approved seed of the active release."
    Write-Host "Your current database is saved first as a snapshot (work\snapshots)."
    $ans = Read-Host "Type YES to continue"
    if ($ans -ne 'YES') { Write-Host 'Cancelled.'; Done 1 }
    Done (Invoke-Tool ($common + @('adopt-seed', '--yes')))
}

$a = $common + @('update') + $srcArgs
if ($Release) { $a += @('--release', $Release) }
if ($Repair) { $a += '--repair' }
$rc = Invoke-Tool $a
if ($rc -eq 0) {
    Write-Host ""
    Write-Host "Data is up to date. If UrbanOS is running, restart it (Stop UrbanOS.bat, then Start UrbanOS.bat)." -ForegroundColor Green
} else {
    Write-Host ""
    Write-Host "The update did not finish. Run it again: finished downloads are kept and partial ones resume." -ForegroundColor Red
    Write-Host "Your previous data release is still installed and your working database was not changed."
}
Done $rc
