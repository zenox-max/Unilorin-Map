<#
.SYNOPSIS
  Keeps the public backend alive: Docker API + Cloudflare quick tunnel +
  frontend (Pages) pointing at the current tunnel URL. Auto-redeploys the
  frontend whenever the tunnel URL changes (e.g. after a PC restart).

.DESCRIPTION
  Run once in the background:
    powershell -ExecutionPolicy Bypass -File scripts\backend-supervisor.ps1
  Stop it by closing its window / Ctrl+C, or:  Stop-Process via the PID in
  %TEMP%\unilorin-backend-supervisor\supervisor.pid

  Why a supervisor? A named Cloudflare Tunnel needs a domain zone in the
  account (pages.dev projects are not zones), and quick tunnels get a new
  random URL per restart. This loop absorbs both: it restarts dead pieces
  and repoints the deployed frontend automatically.

  The Hex voice bridge is deliberately NOT managed here: it must run on
  this PC against the locally installed Hex app (audio never leaves the
  machine). Start it separately with:  npm run hex-bridge
#>
$ErrorActionPreference = "Continue"
Set-Location (Join-Path $PSScriptRoot "..")

$stateDir = Join-Path $env:TEMP "unilorin-backend-supervisor"
New-Item -ItemType Directory -Force $stateDir | Out-Null
$logFile = Join-Path $stateDir "supervisor.log"
$stateFile = Join-Path $stateDir "state.json"
$cfLog = Join-Path $stateDir "cloudflared.log"
Set-Content (Join-Path $stateDir "supervisor.pid") $PID

function Log($msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
  Write-Host $line
  Add-Content $logFile $line
}
function Test-BackendLocal {
  try { return (Invoke-RestMethod "http://127.0.0.1:8787/api/health" -TimeoutSec 5).ok } catch { return $false }
}
function Test-Tunnel($url) {
  if (-not $url) { return $false }
  # curl.exe, not Invoke-RestMethod: Cloudflare's bot rules intermittently
  # block PowerShell/.NET user agents on trycloudflare hostnames (HTTP 530),
  # while curl and real browsers pass consistently.
  $out = curl.exe -s -m 10 "$url/api/health" 2>$null
  return ($out -match '"ok":true')
}
function Wait-TunnelHealthy($url, $attempts) {
  for ($i = 0; $i -lt $attempts; $i++) {
    if (Test-Tunnel $url) { return $true }
    Start-Sleep -Seconds 5
  }
  return $false
}

$cloudflared = "C:\Program Files (x86)\cloudflared\cloudflared.exe"
if (-not (Test-Path $cloudflared)) { $cloudflared = (Get-Command cloudflared).Source }

$tunnelProc = $null
$tunnelUrl = $null
if (Test-Path $stateFile) {
  try {
    $st = Get-Content $stateFile -Raw | ConvertFrom-Json
    if ($st.tunnelPid -and (Get-Process -Id $st.tunnelPid -ErrorAction SilentlyContinue)) {
      $tunnelProc = Get-Process -Id $st.tunnelPid
      $tunnelUrl = $st.url
      Log "Reattached to existing tunnel pid=$($st.tunnelPid) url=$tunnelUrl"
    }
  } catch { }
}

Log "Supervisor started (pid $PID)."

while ($true) {
  # 1) Backend containers
  if (-not (Test-BackendLocal)) {
    Log "Backend unhealthy locally ? docker compose up -d db rust-api"
    docker compose up -d db rust-api 2>&1 | ForEach-Object { Log $_ }
    Start-Sleep -Seconds 10
    if (-not (Test-BackendLocal)) { Log "Backend still unhealthy; retry next cycle."; Start-Sleep -Seconds 30; continue }
  }

  # 2) Tunnel process + public health
  $tunnelAlive = $false
  if ($null -ne $tunnelProc -and -not $tunnelProc.HasExited) { $tunnelAlive = $true }
  if ($tunnelAlive -and -not (Test-Tunnel $tunnelUrl)) {
    Log "Tunnel alive but public health failing - giving it time to propagate..."
    if (-not (Wait-TunnelHealthy $tunnelUrl 12)) { Log "Tunnel still unhealthy after waiting; will restart it."; $tunnelAlive = $false }
  }
  if (-not $tunnelAlive) {
    if ($tunnelProc -and -not $tunnelProc.HasExited) { Stop-Process -Id $tunnelProc.Id -Force -ErrorAction SilentlyContinue }
    Log "Starting cloudflared quick tunnel..."
    # --protocol http2: QUIC/UDP to the edge times out on this network
    # (cloudflared log: "Failed to dial a quic connection ... timeout"),
    # which surfaces as Cloudflare Error 1033 on the public hostname.
    $tunnelProc = Start-Process $cloudflared -ArgumentList "tunnel", "--url", "http://127.0.0.1:8787", "--no-autoupdate", "--protocol", "http2" `
      -RedirectStandardOutput $cfLog -RedirectStandardError "$cfLog.err" -NoNewWindow -PassThru
    $tunnelUrl = $null
    for ($i = 0; $i -lt 45; $i++) {
      Start-Sleep -Seconds 2
      $m = Select-String -Path $cfLog, "$cfLog.err" -Pattern "https://[a-z0-9-]+\.trycloudflare\.com" -ErrorAction SilentlyContinue
      if ($m) { $tunnelUrl = $m[0].Matches[0].Value; break }
      if ($tunnelProc.HasExited) { break }
    }
    if (-not $tunnelUrl) { Log "Tunnel did not report a URL; retry next cycle."; Start-Sleep -Seconds 30; continue }
    Log "Tunnel URL: $tunnelUrl (pid $($tunnelProc.Id))"
    @{ tunnelPid = $tunnelProc.Id; url = $tunnelUrl } | ConvertTo-Json | Set-Content $stateFile
  }

  # 3) Repoint frontend whenever the deployed URL differs from the live tunnel
  $marker = Join-Path $stateDir "deployed-url.txt"
  $deployed = ""
  if (Test-Path $marker) { $deployed = (Get-Content $marker -Raw).Trim() }
  if ($tunnelUrl -and $deployed -ne $tunnelUrl) {
    if (Wait-TunnelHealthy $tunnelUrl 12) {
      Log "Frontend does not point at $tunnelUrl yet - rebuilding + redeploying..."
      $env:VITE_API_URL = $tunnelUrl
      $env:VITE_STUDIO_API_URL = $tunnelUrl
      npm run build 2>&1 | ForEach-Object { Log $_ }
      if ($LASTEXITCODE -eq 0) {
        npx wrangler pages deploy dist --project-name unilorin-map --branch main 2>&1 | ForEach-Object { Log $_ }
        if ($LASTEXITCODE -eq 0) {
          Set-Content $marker $tunnelUrl
          Log "Frontend redeployed pointing at $tunnelUrl"
        } else { Log "Pages deploy failed; will retry next cycle." }
      } else { Log "Frontend build failed; will retry next cycle." }
    } else { Log "Tunnel URL not healthy yet; will re-check." }
  }
  Start-Sleep -Seconds 30
}
