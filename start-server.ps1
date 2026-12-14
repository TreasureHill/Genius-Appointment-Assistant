# Genius Appointment Assistant - start (or restart) the production server on
# Windows WITHOUT pulling or building. Use it after editing .env, after a
# reboot, or register it as a startup task (docs/vps-deploy-runbook.md §4).
# deploy.ps1 is the full pull + install + build + restart.
#
# Usage (PowerShell, from anywhere):
#   powershell -ExecutionPolicy Bypass -File C:\path\to\Genius-Appointment-Assistant\start-server.ps1
#   ... -ListenHost 127.0.0.1   keeps :4000 off the network when Caddy on this
#                               box proxies to 127.0.0.1:4000 (recommended)

param(
    [int]   $Port       = 4000,
    [string]$ListenHost = ""
)

$ErrorActionPreference = "Stop"
$RepoDir   = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogDir    = Join-Path $RepoDir "logs"
$ServerLog = Join-Path $LogDir  "server.log"
$ServerErr = Join-Path $LogDir  "server.err.log"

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

# Stop whatever is listening on the port (the previous server).
$existing = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
foreach ($conn in $existing) {
    try {
        $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
        if ($proc) {
            Write-Host "   stopping PID $($proc.Id) ($($proc.ProcessName)) on :$Port"
            Stop-Process -Id $proc.Id -Force
        }
    } catch {}
}
if ($existing) { Start-Sleep -Seconds 1 }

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

$HealthHost = if ($ListenHost) { $ListenHost } else { "localhost" }
$ok = $false
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Seconds 1
    try {
        $r = Invoke-WebRequest -UseBasicParsing -Uri "http://${HealthHost}:$Port/api/health" -TimeoutSec 2
        if ($r.StatusCode -eq 200) { $ok = $true; break }
    } catch {}
}
if ($ok) {
    Write-Host "   OK - server is up on http://${HealthHost}:$Port" -ForegroundColor Green
    exit 0
}
Write-Host "   server did not answer within 20 s - last lines of $ServerErr :" -ForegroundColor Yellow
if (Test-Path $ServerErr) { Get-Content $ServerErr -Tail 30 }
exit 1
