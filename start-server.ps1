# Genius Appointment Assistant - start (or restart) the production server on
# Windows WITHOUT pulling or building. Use it after editing .env, after a
# reboot, or register it as a startup task (docs/vps-deploy-runbook.md, section 4).
# deploy.ps1 is the full pull + install + build + restart.
#
# Usage (PowerShell, from anywhere):
#   powershell -ExecutionPolicy Bypass -File C:\path\to\start-server.ps1
#   -RepoDir C:\apps\Genius-Appointment-Assistant   when this script is a copy
#                               kept outside the repo (recommended for the task)
#   -ListenHost 127.0.0.1       keeps :4000 off the network when Caddy on this
#                               box proxies to 127.0.0.1:4000 (recommended)
#   -NoTask                     start in THIS session even when the task exists
#
# When the "Genius server" scheduled task exists and you run this script
# interactively, it restarts the server THROUGH the task, so node runs as
# SYSTEM and keeps running after you sign out of the RDP session. A server
# started directly from an RDP session dies when that session signs out.

param(
    [int]   $Port       = 4000,
    [string]$ListenHost = "",
    [string]$RepoDir    = "",
    [string]$TaskName   = "Genius server",
    [switch]$NoTask
)

$ErrorActionPreference = "Stop"
if (-not $RepoDir) { $RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
$LogDir    = Join-Path $RepoDir "logs"
$ServerLog = Join-Path $LogDir  "server.log"
$ServerErr = Join-Path $LogDir  "server.err.log"

if (-not (Test-Path (Join-Path $RepoDir "package.json"))) {
    Write-Host "!! $RepoDir does not look like the app folder (no package.json) - pass -RepoDir" -ForegroundColor Red
    exit 1
}
Set-Location $RepoDir
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

if (-not (Test-Path (Join-Path $RepoDir "client\dist\index.html"))) {
    Write-Host "!! client\dist is missing - run deploy.ps1 (or 'npm run build') first" -ForegroundColor Red
    exit 1
}
if (-not (Test-Path (Join-Path $RepoDir ".env"))) {
    Write-Host "!! .env is missing in $RepoDir - copy .env.example to .env and fill it in" -ForegroundColor Red
    exit 1
}

function Stop-PortListener($p) {
    $existing = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
    foreach ($conn in $existing) {
        try {
            $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
            if ($proc) {
                Write-Host "   stopping PID $($proc.Id) ($($proc.ProcessName)) on :$p"
                Stop-Process -Id $proc.Id -Force
            }
        } catch {}
    }
    if ($existing) { Start-Sleep -Seconds 1 }
}

function Wait-Health($hostName, $p, $seconds) {
    for ($i = 0; $i -lt $seconds; $i++) {
        Start-Sleep -Seconds 1
        try {
            $r = Invoke-WebRequest -UseBasicParsing -Uri "http://${hostName}:$p/api/health" -TimeoutSec 2
            if ($r.StatusCode -eq 200) { return $true }
        } catch {}
    }
    return $false
}

$HealthHost = if ($ListenHost) { $ListenHost } else { "localhost" }
$isSystem   = [System.Security.Principal.WindowsIdentity]::GetCurrent().IsSystem
$task       = if ($NoTask) { $null } else { Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }

# Interactive run while the startup task exists: restart through the task.
if ($task -and -not $isSystem) {
    Write-Host "   restarting through scheduled task '$TaskName' (runs as SYSTEM, survives sign-out)"
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Stop-PortListener $Port
    Start-ScheduledTask -TaskName $TaskName
    if (Wait-Health "localhost" $Port 30) {
        Write-Host "   OK - server is up (task '$TaskName')" -ForegroundColor Green
        exit 0
    }
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    Write-Host "   server did not answer within 30 s - task LastTaskResult: $($info.LastTaskResult); last lines of $ServerErr :" -ForegroundColor Yellow
    if (Test-Path $ServerErr) { Get-Content $ServerErr -Tail 30 }
    exit 1
}

# Direct start (this session, or the task itself running as SYSTEM).
Stop-PortListener $Port

# Keep the previous run's logs as .prev.
if (Test-Path $ServerLog) { Move-Item -Force $ServerLog "$ServerLog.prev" }
if (Test-Path $ServerErr) { Move-Item -Force $ServerErr "$ServerErr.prev" }

$env:NODE_ENV = "production"
$env:PORT     = "$Port"
$env:HOST     = "$ListenHost"

$proc = Start-Process -FilePath "npm.cmd" `
    -ArgumentList "start" `
    -WorkingDirectory $RepoDir `
    -RedirectStandardOutput $ServerLog `
    -RedirectStandardError  $ServerErr `
    -WindowStyle Hidden `
    -PassThru
Write-Host "   started node (PID $($proc.Id)); logs: $ServerLog"

if (Wait-Health $HealthHost $Port 20) {
    Write-Host "   OK - server is up on http://${HealthHost}:$Port" -ForegroundColor Green
    exit 0
}
Write-Host "   server did not answer within 20 s - last lines of $ServerErr :" -ForegroundColor Yellow
if (Test-Path $ServerErr) { Get-Content $ServerErr -Tail 30 }
exit 1
