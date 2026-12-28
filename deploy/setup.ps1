# Installs the Warren hub and agent on the bot PC. Safe to run again: it updates the files and keeps the data.
# -Test runs the hub directly from a throwaway folder and skips PM2, Tailscale and the tray app.
param([string]$Root = 'C:\Bots\Warren', [int]$Port = 8420, [switch]$Test)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
function Stop-Setup($why) { Write-Host "`nSTOPPED: $why" -ForegroundColor Red; exit 1 }
function Say($s) { Write-Host "- $s" -ForegroundColor Magenta }

# ---- check everything first, change nothing yet
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { Stop-Setup 'Node.js was not found on this PC.' }
$major = [int]((& $node --version) -replace '^v(\d+).*', '$1')
if ($major -lt 18) { Stop-Setup "Node.js 18 or newer is needed. This PC has version $major." }
if (-not $Test) {
    $ts = 'C:\Program Files\Tailscale\tailscale.exe'
    if (-not (Test-Path $ts)) { Stop-Setup 'Tailscale is not installed on this PC yet.' }
    $net = (& $ts status --json) -join "`n" | ConvertFrom-Json
    if ($net.BackendState -ne 'Running') { Stop-Setup 'Tailscale is installed but not signed in. Click its icon by the clock and log in.' }
    if (-not $net.CertDomains) { Stop-Setup 'HTTPS is not switched on in the Tailscale admin page (DNS, then Enable HTTPS).' }
    $name = @($net.CertDomains)[0]

    # PM2 keeps the bots alive. Use the same one they use, including its home folder if bots.cmd sets one.
    if (Test-Path 'C:\Bots\bots.cmd') {
        $m = [regex]::Match((Get-Content 'C:\Bots\bots.cmd' -Raw), '(?im)^\s*@?set\s+"?PM2_HOME=([^"\r\n]+)')
        if ($m.Success) { $env:PM2_HOME = [Environment]::ExpandEnvironmentVariables($m.Groups[1].Value.Trim().Replace('%~dp0', 'C:\Bots\')) }
    }
    $pm2 = @((Get-Command pm2.cmd -ErrorAction SilentlyContinue).Source, "$env:APPDATA\npm\pm2.cmd", 'C:\Bots\_system\pm2\node_modules\.bin\pm2.cmd', 'C:\Bots\node_modules\.bin\pm2.cmd') | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
    if (-not $pm2) { Stop-Setup 'PM2 was not found, so I do not know how the bots are run here.' }
    # PM2 writes notices to stderr, which must not count as a failure here.
    function Invoke-Pm2 { $ErrorActionPreference = 'Continue'; & $pm2 @args 2>&1 | Out-Null; $LASTEXITCODE }
    $known = (Invoke-Pm2 describe warren-hub) -eq 0
}
$busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($busy -and -not $known) { Stop-Setup "Port $Port is already used by another program." }

# ---- copy files, never touching saved data
Say "Copying Warren to $Root"
if (-not $Test) {
    Get-Process Warren -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq "$Root\agent\Warren.exe" } | ForEach-Object { Stop-Process -Id $_.Id -Force; [void]$_.WaitForExit(5000) }
}
New-Item -ItemType Directory -Force "$Root\hub\data", "$Root\agent" | Out-Null
Copy-Item "$here\hub\*" "$Root\hub" -Recurse -Force
Copy-Item "$here\agent\*" "$Root\agent" -Recurse -Force
$first = -not (Test-Path "$Root\hub\data\state.json")
if ($first) { Copy-Item "$here\seed.json" "$Root\hub\data\state.json" }

# ---- run it
if ($Test) {
    $p = Start-Process $node -ArgumentList 'server.js', "--port=$Port" -WorkingDirectory "$Root\hub" -WindowStyle Hidden -PassThru
    "TEST PID $($p.Id)"
} else {
    Say 'Starting the hub next to your bots'
    if ($known) { $code = Invoke-Pm2 restart warren-hub } else { $code = Invoke-Pm2 start "$Root\hub\server.js" --name warren-hub --cwd "$Root\hub" }
    if ($code -ne 0) { Stop-Setup "PM2 could not start the hub (code $code)." }
}
$up = $false
foreach ($i in 1..30) { try { if ((Invoke-WebRequest "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200) { $up = $true; break } } catch { Start-Sleep 1 } }
if (-not $up) { Stop-Setup "The hub did not answer. Its log is $Root\hub\data\hub.log" }
Say 'The hub is answering'

# ---- the Bots burrow: joins once with a code made right here, then lives under PM2
Push-Location "$Root\hub"
$env:WARREN_HUB = "http://127.0.0.1:$Port"
if (-not (Test-Path 'data\bots-key.json')) {
    Say 'Letting your bots into the Warren'
    $dc = (& $node server.js --device-code) | Select-Object -Last 1
    & $node bots.js "--pair=$dc"
    if ($LASTEXITCODE -ne 0) { Pop-Location; Stop-Setup 'The bot controls could not join the hub.' }
}
Pop-Location
if (-not $Test) {
    if ((Invoke-Pm2 describe warren-bots) -eq 0) { $code = Invoke-Pm2 restart warren-bots } else { $code = Invoke-Pm2 start "$Root\hub\bots.js" --name warren-bots --cwd "$Root\hub" }
    if ($code -ne 0) { Stop-Setup "PM2 could not start the bot controls (code $code)." }
}

$address = "http://localhost:$Port"
if (-not $Test) {
    if ((Invoke-Pm2 save) -ne 0) { Say 'PM2 could not save its list, so the hub may not come back after a restart' }
    Say 'Opening it to your own Tailscale devices only'
    # Refuse to replace something else that is already shared from this PC.
    $serve = (& $ts serve status --json) -join "`n" | ConvertFrom-Json
    if ($serve.Web -and (($serve.Web | ConvertTo-Json -Depth 8) -notmatch ":$Port")) { Stop-Setup 'Tailscale is already sharing something else from this PC. Nothing there was changed.' }
    & $ts serve --bg $Port | Out-Null
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Tailscale would not share the hub. Right-click 'Set up Warren.bat' and choose Run as administrator, then try again." }
    $address = "https://$name"
}
if (-not $Test) { Start-Process "$Root\agent\Warren.exe" }

Write-Host "`nDONE. Warren lives here now." -ForegroundColor Green
Write-Host "Address:     $address"
if (-not $first) { Write-Host 'Updated. Your devices are all still paired.'; exit 0 }
Push-Location "$Root\hub"; $out = (& $node server.js --code "--port=$Port") -join "`n"; Pop-Location
$owner = [regex]::Match($out, '[A-Z0-9]{4}-[A-Z0-9]{4}').Value
Write-Host "Owner code:  $owner   (15 minutes, works once)"
Write-Host "Open on your main PC:  $address/#$owner"
