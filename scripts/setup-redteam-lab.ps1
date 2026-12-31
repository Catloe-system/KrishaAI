# scripts/setup-redteam-lab.ps1 - Krisha Red Team Plane, Phase 1 lab setup.
#
# Guided, idempotent setup for the WSL2 Kali hands + isolated lab network.
# Every step checks first and tells you exactly what to do when it cannot
# do it itself - this script NEVER auto-installs anything without showing
# the command it would run.
#
# NOTE: this file is ASCII-only on purpose. Windows PowerShell 5.1 reads
# UTF-8 files without a BOM as ANSI, which mangles non-ASCII characters and
# can break string parsing. Keep it that way when editing.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-redteam-lab.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-redteam-lab.ps1 -SkipInstall
#
# Reference: krisha-redteam-blueprint.md section 13 (lab checklist) and 9.2 (network).

param(
    [switch]$SkipInstall,   # only CHECK, never run install commands
    [string]$Distro = 'kali-linux',
    [string]$LabCidr = '192.168.56.0/24',
    [string]$ExpectedHost = '192.168.56.20'
)

$ErrorActionPreference = 'Continue'
$script:step = 0
function Step($title) {
    $script:step++
    Write-Host ""
    Write-Host "=== Step $script:step : $title ===" -ForegroundColor Cyan
}

Write-Host 'Krisha Red Team Plane - Phase 1 lab setup' -ForegroundColor Magenta
Write-Host 'Blueprint: krisha-redteam-blueprint.md (repo root), sections 9 + 13'
$mode = 'guided (installs shown before running)'
if ($SkipInstall) { $mode = 'CHECK ONLY (no installs)' }
Write-Host "Mode: $mode"

# ---------------------------------------------------------------- 1. WSL2
Step 'WSL2 present?'
$wslStatus = & wsl.exe --status 2>$null
if ($LASTEXITCODE -ne 0) {
    Write-Host '  WSL2 is not installed (or not responding).' -ForegroundColor Yellow
    if (-not $SkipInstall) {
        Write-Host '  Running:  wsl --install   (REBOOT REQUIRED afterwards)' -ForegroundColor Yellow
        & wsl.exe --install
    }
    else {
        Write-Host '  Install it yourself:  wsl --install   then reboot.'
    }
    Write-Host '  Re-run this script after the reboot.' -ForegroundColor Yellow
    exit 1
}
Write-Host '  WSL2 is available.' -ForegroundColor Green

# ---------------------------------------------------------------- 2. distro
Step "Kali distro ($Distro) present?"
$distros = (& wsl.exe -l -q 2>$null | ForEach-Object { ($_ -replace "\0", '').Trim() }) | Where-Object { $_ }
if ($distros -notcontains $Distro) {
    $found = $distros -join ', '
    if (-not $found) { $found = 'none' }
    Write-Host "  '$Distro' not found (found: $found)." -ForegroundColor Yellow
    if (-not $SkipInstall) {
        Write-Host "  Running:  wsl --install -d $Distro --no-launch" -ForegroundColor Yellow
        & wsl.exe --install -d $Distro --no-launch
        Write-Host "  NOW launch '$Distro' once from the Start menu to finish first-time setup"
        Write-Host '  (creates the user), then re-run this script.'
    }
    else {
        Write-Host "  Install it yourself:  wsl --install -d $Distro --no-launch"
    }
    exit 1
}
Write-Host "  '$Distro' is installed." -ForegroundColor Green

# ---------------------------------------------------------------- 3. tooling
Step 'Offensive tooling inside the distro (nmap)?'
$nmapOut = & wsl.exe -d $Distro -- bash -lc "nmap --version 2>/dev/null | head -1"
if ($nmapOut -notmatch 'Nmap') {
    Write-Host '  nmap is missing inside the distro.' -ForegroundColor Yellow
    if (-not $SkipInstall) {
        Write-Host "  Running inside ${Distro}:  apt update && apt install -y nmap" -ForegroundColor Yellow
        & wsl.exe -d $Distro -- bash -lc "apt update -qq && apt install -y nmap"
        $nmapOut = & wsl.exe -d $Distro -- bash -lc "nmap --version 2>/dev/null | head -1"
        if ($nmapOut -notmatch 'Nmap') {
            Write-Host '  nmap install FAILED - install manually and re-run.' -ForegroundColor Red
            exit 1
        }
    }
    else {
        Write-Host "  Install it yourself:  wsl -d $Distro -- bash -lc `"apt update && apt install -y nmap`""
        Write-Host '  (Optionally the full top10 set: sudo apt install -y kali-tools-top10)'
        exit 1
    }
}
Write-Host "  $nmapOut" -ForegroundColor Green
Write-Host '  NOTE: later phases want more of the toolbox. Full install inside the distro:'
Write-Host '    wsl -d kali-linux -- bash -lc "apt update && apt install -y kali-tools-top10 sqlmap nikto hydra"'

# ---------------------------------------------------------------- 4. lab network
Step "VirtualBox host-only lab network ($LabCidr)?"
$adapter = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
    $_.InterfaceDescription -like '*VirtualBox Host-Only*' -and $_.Status -eq 'Up'
}
if (-not $adapter) {
    Write-Host '  No active VirtualBox Host-Only adapter found.' -ForegroundColor Yellow
    Write-Host '  Fix (VirtualBox GUI): File > Tools > Network Manager > Host-only Networks > Create,'
    Write-Host '  then in the Metasploitable VM: Settings > Network > Adapter > Attached to: Host-only Adapter.'
    Write-Host '  This script cannot create VirtualBox networks for you - it is a GUI/CLI step in VirtualBox.'
    exit 1
}
Write-Host "  Host-only adapter found: $($adapter.Name) ($($adapter.InterfaceDescription))" -ForegroundColor Green

# ---------------------------------------------------------------- 5. routing (the known gotcha)
Step 'WSL2 -> lab routing (the known gotcha)?'
$wslConfig = Join-Path $env:USERPROFILE '.wslconfig'
$hasMirrored = $false
if (Test-Path $wslConfig) {
    $raw = Get-Content $wslConfig -Raw
    if ($raw -match 'networkingMode\s*=\s*mirrored') { $hasMirrored = $true }
}
$winBuild = [System.Environment]::OSVersion.Version.Build
$supportsMirrored = $winBuild -ge 22621   # Windows 11 22H2+

$pingTarget = $ExpectedHost
if ($pingTarget -match '/') { $pingTarget = $pingTarget.Split('/')[0] }
$reach = & wsl.exe -d $Distro -- bash -lc "timeout 8 ping -c 1 -W 3 $pingTarget >/dev/null 2>&1 && echo REACHABLE || echo UNREACHABLE"
if ("$reach" -match 'REACHABLE') {
    Write-Host "  Lab host $pingTarget is REACHABLE from inside WSL2." -ForegroundColor Green
}
else {
    Write-Host "  Lab host $pingTarget NOT reachable from WSL2 yet (expected - this is the classic NAT issue)." -ForegroundColor Yellow
    if ($supportsMirrored) {
        if ($hasMirrored) {
            Write-Host '  .wslconfig already has networkingMode=mirrored.'
            Write-Host '  Try:  wsl --shutdown   then relaunch the distro, then re-run this script.'
        }
        else {
            Write-Host '  Recommended fix (Windows 11 22H2+): enable mirrored networking.'
            Write-Host "  This appends to $wslConfig (backed up first if it exists):"
            Write-Host '    [wsl2]'
            Write-Host '    networkingMode=mirrored'
            if (-not $SkipInstall) {
                if (Test-Path $wslConfig) { Copy-Item $wslConfig "$wslConfig.bak-redteam" -Force }
                $needsHeader = $true
                if (Test-Path $wslConfig) {
                    $raw = Get-Content $wslConfig -Raw
                    if ($raw -match '\[wsl2\]') { $needsHeader = $false }
                }
                if ($needsHeader) { Add-Content $wslConfig '[wsl2]' }
                Add-Content $wslConfig 'networkingMode=mirrored'
                Write-Host '  Written. Now run:  wsl --shutdown   and relaunch the distro, then re-run this script.' -ForegroundColor Green
            }
            else {
                Write-Host '  (Check-only mode: nothing written. Add it manually if you approve.)'
            }
        }
    }
    else {
        Write-Host '  Windows build predates mirrored networking (before 22H2). Options:'
        Write-Host '    a) netsh interface portproxy  for the specific lab ports, or'
        Write-Host '    b) Plan B: run Kali as a VirtualBox VM on the host-only switch and reach it over SSH'
        Write-Host '       (the ExecutorBridge interface already supports swapping the transport).'
        Write-Host '  See krisha-redteam-blueprint.md section 9.2.'
    }
    exit 1
}

# ---------------------------------------------------------------- 6. done
Step 'Ready.'
Write-Host 'Setup checks passed. Now run the real-machine check:' -ForegroundColor Green
Write-Host "  npx tsx scripts/phase-redteam-1.check.ts --expect-host --target $ExpectedHost" -ForegroundColor Green
Write-Host ''
Write-Host 'Optional (needs GEMINI_API_KEY in .env, runs ONE real recon engagement vs the lab):'
Write-Host "  npx tsx scripts/phase-redteam-1.check.ts --full --target $ExpectedHost"
Write-Host ''
Write-Host 'Reminder: keep every target inside the lab switch. The RoE gate refuses'
Write-Host 'anything outside the allowlist IN CODE - but the scope itself is yours to keep honest.'
