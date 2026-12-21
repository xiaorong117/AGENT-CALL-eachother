$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Continue'
Write-Output 'FLEET_LINK=online'
$settingsFile = Join-Path $env:USERPROFILE '.config/cliproxy-ai-bridge/settings.json'
$settings = $null
if (Test-Path -LiteralPath $settingsFile) {
    try { $settings = Get-Content -Raw -LiteralPath $settingsFile | ConvertFrom-Json } catch {}
}
$codex = if ($settings) { $settings.codex_executable }
if (-not $codex -or -not (Test-Path -LiteralPath $codex)) {
    $codex = (Get-Command codex.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
}
if ($codex -and (Test-Path -LiteralPath $codex)) {
    $v = & $codex --version 2>$null | Select-Object -First 1
    Write-Output "FLEET_CLI=$v"
    $d = & $codex app-server daemon version 2>$null | Select-Object -First 1
    Write-Output "FLEET_DAEMON=$d"
    $m = & $codex --profile cliproxy-ai-bridge mcp get ai_bridge 2>$null
    if ($m | Where-Object { $_ -match '^\s*enabled:\s*true' }) {
        Write-Output 'FLEET_MCP=registered'
    } else {
        Write-Output 'FLEET_MCP=not_detected'
    }
}
$claude = if ($settings) { $settings.claude_executable }
if (-not $claude -or -not (Test-Path -LiteralPath $claude)) {
    $claude = Join-Path $env:USERPROFILE '.local/bin/claude.exe'
}
if (Test-Path -LiteralPath $claude) {
    $v = & $claude --version 2>$null | Select-Object -First 1
    Write-Output "FLEET_CLAUDE=$v"
}
$g = curl.exe --noproxy '*' -sS -o NUL -w '%{http_code}' --connect-timeout 2 --max-time 4 '@GATEWAY@/v1/models' 2>$null
Write-Output "FLEET_GATEWAY=$g"
