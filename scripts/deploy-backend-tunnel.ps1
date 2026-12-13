<#
.SYNOPSIS
  Re-publish the local Rust backend through a fresh Cloudflare quick tunnel
  and redeploy the frontend (Cloudflare Pages) pointing at it.

.DESCRIPTION
  Quick tunnels get a new random URL on every restart, and the frontend's
  VITE_API_URL is baked in at build time — so after any PC/Docker restart,
  re-run this script: it ensures the Docker backend is up, starts a new
  tunnel, rebuilds the frontend with the new URL, and deploys to Pages.

  The Hex voice bridge (tools/hex-bridge.mjs) intentionally stays local:
  it shells out to the Hex app on this PC and audio never leaves the
  machine. Start it separately with:  npm run hex-bridge
  (Voice guidance/TTS in the app works everywhere via speechSynthesis.)

  For a stable tunnel URL that survives restarts, set up a named tunnel
  (cloudflared tunnel login + a domain in this Cloudflare account) and
  replace the --url quick tunnel below with `cloudflared tunnel run`.
#>
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")

Write-Host "== Ensuring backend containers are up =="
docker compose up -d db rust-api | Out-Null
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 2
  try {
    $h = Invoke-RestMethod "http://127.0.0.1:8787/api/health" -TimeoutSec 5
    if ($h.ok) { break }
  } catch { }
}
if (-not $h.ok) { throw "Backend did not become healthy on http://127.0.0.1:8787" }
Write-Host "Backend healthy."

$cloudflared = "C:\Program Files (x86)\cloudflared\cloudflared.exe"
if (-not (Test-Path $cloudflared)) { ($cloudflared = (Get-Command cloudflared).Source) }
$log = Join-Path $env:TEMP "cloudflared-tunnel.log"
# --protocol http2: QUIC/UDP to the edge times out on this network (Error 1033).
Start-Process $cloudflared -ArgumentList "tunnel", "--url", "http://127.0.0.1:8787", "--no-autoupdate", "--protocol", "http2" `
  -RedirectStandardOutput $log -RedirectStandardError "$log.err" -NoNewWindow | Out-Null

$tunnelUrl = $null
for ($i = 0; $i -lt 45; $i++) {
  Start-Sleep -Seconds 2
  $m = Select-String -Path $log, "$log.err" -Pattern "https://[a-z0-9-]+\.trycloudflare\.com" -ErrorAction SilentlyContinue
  if ($m) { $tunnelUrl = $m[0].Matches[0].Value; break }
}
if (-not $tunnelUrl) { throw "Could not determine tunnel URL from cloudflared log: $log" }
Write-Host "Tunnel URL: $tunnelUrl"

$h = Invoke-RestMethod "$tunnelUrl/api/health" -TimeoutSec 30
if (-not $h.ok) { throw "Tunnel URL did not become healthy" }
Write-Host "Public backend healthy: $tunnelUrl/api/health"

$env:VITE_API_URL = $tunnelUrl
$env:VITE_STUDIO_API_URL = $tunnelUrl
Write-Host "== Building frontend with VITE_API_URL=$tunnelUrl =="
npm run build
if ($LASTEXITCODE -ne 0) { throw "Frontend build failed" }

Write-Host "== Deploying to Cloudflare Pages =="
npx wrangler pages deploy dist --project-name unilorin-map --branch main
if ($LASTEXITCODE -ne 0) { throw "Pages deploy failed" }

Write-Host ""
Write-Host "Done. Backend: $tunnelUrl  Frontend: https://unilorin-map.pages.dev"
Write-Host "Keep this PC + Docker + cloudflared running. Re-run this script after any restart to refresh the tunnel URL."
