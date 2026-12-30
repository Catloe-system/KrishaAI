# scripts/setup-redteam-lab.ps1 — Krisha Red Team Plane, Phase 1 lab setup.
#
# Guided, idempotent setup for the WSL2 Kali hands + isolated lab network.
# Every step checks first and tells you exactly what to do when it cannot
# do it itself — this script NEVER auto-installs anything without showing
# the command it would run.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-redteam-lab.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-redteam-lab.ps1 -SkipInstall
#
# Reference: krisha-redteam-blueprint.md §13 (lab checklist) and §9.2 (network).

param(
    [switch]$SkipInstall,   # only CHECK, never run install commands
    [string]$Distro = 'kali-linux',
    [string]$LabCidr = '192.168.56.0/24',
    [string]$ExpectedHost = '192.168.56.20'
)

$ErrorActionPreference = 'Continue'
$step = 0
function Step($title) { $script:step++; Write-Host "`n=== Step $script:step : $title ===" -ForegroundColor Cyan }

Write-Host 'Krisha Red Team Plane — Phase 1 lab setup' -ForegroundColor Magenta
Write-Host 'Blueprint: krisha-redteam-blueprint.md (repo root), sections 9 + 13'
Write-Host "Mode: $(if ($SkipInstall) { 'CHECK ONLY (no installs)' } else { 'guided (installs shown before running)' })"

# ---------------------------------------------------------------- 1. WSL2
Step 'WSL2 present?'
$wslStatus = & wsl.exe --status 2>$null
if ($LASTEXITCODE -ne 0) {
    Write-Host '  WSL2 is not installed.' -ForegroundColor Yellow
    if (-not $SkipInstall) {
        Write-Host '  Running:  wsl --install   (REBOOT REQUIRED afterwards)' -ForegroundColor Yellow
        & wsl.exe --install
    } else {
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
    Write-Host "  '$Distro' not found (found: $($distros -join ', '))." -ForegroundColor Yellow
    if (-not $SkipInstall) {
        Write-Host "  Running:  wsl --install -d $Distro --no-launch" -ForegroundColor Yellow
        & wsl.exe --install -d $Distro --no-launch
        Write-Host "  NOW launch '$Distro' once from the Start menu to finish first-time setup (creates the user), then re-run this script."
    } else {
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
        Write-Host "  Running inside $Distro:  apt update && apt install -y nmap" -ForegroundColor Yellow
        & wsl.exe -d $Distro -- bash -lc "apt update -qq && apt install -y nmap"
        $nmapOut = & wsl.exe -d $Distro -- bash -lc "nmap --version 2>/dev/null | head -1"
        if ($nmapOut -notmatch 'Nmap') { Write-Host '  nmap install FAILED — install manually and re-run.' -ForegroundColor Red; exit 1 }
    } else {
        Write-Host "  Install it yourself:  wsl -d $Distro -- bash -lc `"apt update && apt install -y nmap`""
        Write-Host '  (Optionally the full top10 set: sudo apt install -y kali-tools-top10)'
        exit 1
    }
}
Write-Host "  $nmapOut" -ForegroundColor Green
Write-Host '  NOTE: later phases want more of the toolbox; a full install inside the distro:'
Write-Host '    wsl -d kali-linux -- bash -lc "apt update && apt install -y kali-tools-top10 sqlmap nikto hydra"'

# ---------------------------------------------------------------- 4. lab network
Step "VirtualBox host-only lab network ($LabCidr)?"
$adapter = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
    $_.InterfaceDescription -like '*VirtualBox Host-Only*' -and $_.Status -eq 'Up'
}
if (-not $adapter) {
    Write-Host '  No active VirtualBox Host-Only adapter found.' -ForegroundColor Yellow
    Write-Host '  Fix (VirtualBox GUI): File > Tools > Network Manager > Host-only Networks > Create,'
    Write-Host '  then in the Metasploitable VM: Settings > Network > Adapter 1 (or 2) > Attached to: Host-only Adapter.'
    Write-Host '  This script cannot create VirtualBox networks for you — it is a GUI/CLI step in VirtualBox.'
    exit 1
}
Write-Host "  Host-only adapter found: $($adapter.Name) ($($adapter.InterfaceDescription))" -ForegroundColor Green

# ---------------------------------------------------------------- 5. routing (the known gotcha)
Step 'WSL2 -> lab routing (the known gotcha)?'
$wslConfig = Join-Path $env:USERPROFILE '.wslconfig'
$hasMirrored = (Test-Path $wslConfig) -and ((Get-Content $wslConfig -Raw) -match 'networkingMode\s*=\s*mirrored')
$winVer = [System.Environment]::OSVersion.Version
$supportsMirrored = ($winVer.Build -ge 22621)   # Windows 11 22H2+

$reach = & wsl.exe -d $Distro -- bash -lc "timeout 8 ping -c 1 -W 3 $($ExpectedHost.Split('/')[0]) >/dev/null 2>&1 && echo REACHABLE || echo UNREACHABLE"
if ($reach -match 'REACHABLE') {
    Write-Host "  Lab host $ExpectedHost is REACHABLE from inside WSL2." -ForegroundColor Green
} else {
    Write-Host "  Lab host $ExpectedHost NOT reachable from WSL2 yet (expected — this is the classic NAT issue)." -ForegroundColor Yellow
    if ($supportsMirrored) {
        if ($hasMirrored) {
            Write-Host '  .wslconfig already has networkingMode=mirrored — try:  wsl --shutdown   then re-run.'
        } else {
            Write-Host '  Recommended fix (Windows 11 22H2+): enable mirrored networking.'
            Write-Host "  This writes $wslConfig (backed up first if it exists):"
            Write-Host '    [wsl2]'
            Write-Host '    networkingMode=mirrored'
            if (-not $SkipInstall) {
                if (Test-Path $wslConfig) { Copy-Item $wslConfig "$wslConfig.bak-redteam" -Force }
                $needsHeader = -not (Test-Path $wslConfig) -or -not ((Get-Content $wslConfig -Raw) -match '\[wsl2\]')
                $line = 'networkingMode=mirrored'
                if ($needsHeader) { Add-Content $wslConfig "[wsl2]" }
                Add-Content $wslConfig $line
                Write-Host '  Written. Now run:  wsl --shutdown   and restart the distro, then re-run this script.' -ForegroundColor Green
            } else {
                Write-Host '  (Check-only mode: nothing written. Add it manually if you approve.)'
            }
        }
    } else {
        Write-Host '  Windows build predates mirrored networking (< 22H2). Options:'
        Write-Host '    a) netsh interface portproxy  for the specific lab ports, or'
        Write-Host '    b) Plan B: run Kali as a VirtualBox VM on the host-only switch and reach it over SSH'
        Write-Host '       (the ExecutorBridge interface already supports swapping the transport).'
        Write-Host '  See krisha-redteam-blueprint.md §9.2.'
    }
    exit 1
}

# ---------------------------------------------------------------- 6. done
Step 'Ready.'
Write-Host 'Setup checks passed. Now run the real-machine check:' -ForegroundColor Green
Write-Host '  npx tsx scripts/phase-redteam-1.check.ts --expect-host --target ' -NoNewline
Write-Host "$ExpectedHost" -ForegroundColor Green
Write-Host ''
Write-Host 'Optional (needs GEMINI_API_KEY in .env, runs ONE real recon engagement vs the lab):'
Write-Host "  npx tsx scripts/phase-redteam-1.check.ts --full --target $ExpectedHost"
Write-Host ''
Write-Host 'Reminder: keep every target inside the lab switch. The RoE gate refuses'
Write-Host 'anything outside the allowlist IN CODE — but the scope itself is yours to keep honest.'
