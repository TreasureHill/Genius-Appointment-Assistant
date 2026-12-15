# Genius Appointment Assistant - start (or restart) the production server on
# Windows WITHOUT pulling or building. Use it after editing .env, after a
# reboot, or register it as a startup task (docs/vps-deploy-runbook.md, section 4).
# deploy.ps1 is the full pull + install + build + restart.
#
# Usage (elevated PowerShell, from anywhere):
#   powershell -ExecutionPolicy Bypass -File C:\path\to\start-server.ps1
#   -RepoDir C:\apps\Genius-Appointment-Assistant   when this script is a copy
#                               kept outside the repo (recommended for the task)
#   -ListenHost 127.0.0.1       keeps :4000 off the network when Caddy on this
#                               box proxies to 127.0.0.1:4000 (recommended)
#   -NoTask                     start in THIS session even when the task exists
#                               (the task's own action passes it too)
#
# When the "Genius server" scheduled task exists and this script runs
# interactively, it restarts the server THROUGH the task, so node runs as
# SYSTEM and keeps running after you sign out of the RDP session. A server
# started directly from an RDP session dies when that session signs out.
# A run started by the Task Scheduler has no console, so it writes a transcript
# to start-server.log next to this script.

param(
    [int]   $Port       = 4000,
    [string]$ListenHost = "",
    [string]$RepoDir    = "",
    [string]$TaskName   = "Genius server",
    [switch]$NoTask
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$identity  = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$isSystem  = $identity.IsSystem
$isAdmin   = (New-Object System.Security.Principal.WindowsPrincipal($identity)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
$TaskLog   = Join-Path $ScriptDir "start-server.log"
if ($isSystem) { try { Start-Transcript -Path $TaskLog -Append | Out-Null } catch {} }

function Quit($code) {
    if ($isSystem) { try { Stop-Transcript | Out-Null } catch {} }
    exit $code
}

if (-not $RepoDir) { $RepoDir = $ScriptDir }
$RepoDir   = $RepoDir.TrimEnd('\')
$LogDir    = Join-Path $RepoDir "logs"
$ServerLog = Join-Path $LogDir  "server.log"
$ServerErr = Join-Path $LogDir  "server.err.log"

if (-not (Test-Path (Join-Path $RepoDir "package.json"))) {
    Write-Host "!! $RepoDir does not look like the app folder (no package.json) - pass -RepoDir" -ForegroundColor Red
    Quit 1
}
Set-Location $RepoDir
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

if (-not (Test-Path (Join-Path $RepoDir "client\dist\index.html"))) {
    Write-Host "!! client\dist is missing - run deploy.ps1 (or 'npm run build') first" -ForegroundColor Red
    Quit 1
}
if (-not (Test-Path (Join-Path $RepoDir ".env"))) {
    Write-Host "!! .env is missing in $RepoDir - copy .env.example to .env and fill it in" -ForegroundColor Red
    Quit 1
}

# Kills whatever listens on the port. Returns $false when something survived
# (a SYSTEM-owned node can only be stopped from an elevated PowerShell).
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
    if ($existing) {
        Start-Sleep -Seconds 1
        $still = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
        if ($still) {
            Write-Host "!! PID $($still.OwningProcess -join ', ') still listens on :$p - a SYSTEM-owned node can only be stopped from an elevated (Administrator) PowerShell" -ForegroundColor Red
            return $false
        }
    }
    return $true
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

function Wait-TaskNotRunning($name, $seconds) {
    for ($i = 0; $i -lt $seconds; $i++) {
        $t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if (-not $t -or $t.State -ne 'Running') { return $true }
        Start-Sleep -Seconds 1
    }
    return $false
}

# The .ps1 the task's action runs (from its "-File ..." argument), or "".
function Get-TaskScriptPath($t) {
    $arguments = [string]$t.Actions[0].Arguments
    return [regex]::Match($arguments, '-File\s+"?([^"]+?\.ps1)"?').Groups[1].Value
}

$HealthHost = if ($ListenHost) { $ListenHost } else { "localhost" }
$task       = if ($NoTask -or $isSystem) { $null } else { Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }

# Interactive run while the startup task exists: restart through the task.
if ($task) {
    if (-not $isAdmin) {
        Write-Host "!! the '$TaskName' task exists: run this from an elevated (Administrator) PowerShell so the server can be restarted as SYSTEM, or pass -NoTask to start it in this session" -ForegroundColor Red
        Quit 1
    }
    if ($task.State -eq 'Disabled') {
        Write-Host "!! the '$TaskName' task is Disabled - run Enable-ScheduledTask -TaskName '$TaskName' (or Unregister-ScheduledTask), or pass -NoTask" -ForegroundColor Red
        Quit 1
    }
    $taskScript = Get-TaskScriptPath $task
    if ($taskScript -and -not (Test-Path -LiteralPath $taskScript)) {
        Write-Host "!! the '$TaskName' task runs $taskScript, which does not exist - fix the task (runbook section 4), or pass -NoTask" -ForegroundColor Red
        Quit 1
    }
    if ($PSBoundParameters.ContainsKey('ListenHost') -or $PSBoundParameters.ContainsKey('Port')) {
        Write-Host "   note: -ListenHost/-Port are ignored here; the task's own arguments apply: $($task.Actions[0].Arguments)" -ForegroundColor Yellow
    }
    Write-Host "   restarting through scheduled task '$TaskName' (runs as SYSTEM, survives sign-out)"
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not (Stop-PortListener $Port)) { Quit 1 }
    # Start-ScheduledTask is silently ignored while the task still counts as
    # Running (default "do not start a new instance"): wait for it to settle.
    if (-not (Wait-TaskNotRunning $TaskName 15)) {
        Write-Host "!! task '$TaskName' is still Running 15 s after Stop-ScheduledTask - end it in Task Scheduler and re-run" -ForegroundColor Red
        Quit 1
    }
    Start-ScheduledTask -TaskName $TaskName
    Start-Sleep -Seconds 2
    $state = (Get-ScheduledTask -TaskName $TaskName).State
    if ($state -notin @('Running', 'Queued')) {
        Write-Host "!! task '$TaskName' did not start (State: $state, LastTaskResult: $((Get-ScheduledTaskInfo -TaskName $TaskName).LastTaskResult)) - read $taskScript's start-server.log" -ForegroundColor Red
        Quit 1
    }
    if (Wait-Health "localhost" $Port 30) {
        Write-Host "   OK - server is up (task '$TaskName')" -ForegroundColor Green
        Quit 0
    }
    $info  = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    $state = (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State
    $why = switch ($info.LastTaskResult) {
        267009  { "the task is still running (0x41301): node is alive but not answering yet - check $ServerErr, then retry the health URL" }
        0       { "the task's script passed its health check earlier but node has since exited - read $ServerErr" }
        1       { "start-server.ps1 gave up under the task (wrong -RepoDir, missing .env or client\dist, or no answer in 20 s) - read start-server.log next to the task's copy of this script" }
        default { "powershell.exe itself failed - check the -File path in the task's action" }
    }
    Write-Host "   server did not answer within 30 s - task State: $state, LastTaskResult: $($info.LastTaskResult): $why" -ForegroundColor Yellow
    if (Test-Path $ServerErr) { Get-Content $ServerErr -Tail 30 }
    Quit 1
}

# Direct start (this session, -NoTask, or the task itself running as SYSTEM).
if (-not (Stop-PortListener $Port)) { Quit 1 }

# Keep the previous run's logs as .prev.
if (Test-Path $ServerLog) { Move-Item -Force $ServerLog "$ServerLog.prev" }
if (Test-Path $ServerErr) { Move-Item -Force $ServerErr "$ServerErr.prev" }

# npm.cmd: on the PATH of this account, else the official installer's folder.
$npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path
if (-not $npm) { $npm = Join-Path $env:ProgramFiles "nodejs\npm.cmd" }
if (-not (Test-Path -LiteralPath $npm)) {
    Write-Host "!! npm.cmd is not on the PATH of this account and not at $npm - see the machine PATH check in docs/vps-deploy-runbook.md section 4" -ForegroundColor Red
    Quit 1
}

$env:NODE_ENV = "production"
$env:PORT     = "$Port"
$env:HOST     = "$ListenHost"

$proc = Start-Process -FilePath $npm `
    -ArgumentList "start" `
    -WorkingDirectory $RepoDir `
    -RedirectStandardOutput $ServerLog `
    -RedirectStandardError  $ServerErr `
    -WindowStyle Hidden `
    -PassThru
Write-Host "   started node (PID $($proc.Id)); logs: $ServerLog"

if (Wait-Health $HealthHost $Port 20) {
    Write-Host "   OK - server is up on http://${HealthHost}:$Port" -ForegroundColor Green
    Quit 0
}
Write-Host "   server did not answer within 20 s - last lines of $ServerErr :" -ForegroundColor Yellow
if (Test-Path $ServerErr) { Get-Content $ServerErr -Tail 30 }
Quit 1
