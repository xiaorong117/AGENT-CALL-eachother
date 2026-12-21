$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$env:CODEX_NON_INTERACTIVE = '1'
$env:Path = "$env:WINDIR\System32;$env:Path"
$installer = Join-Path ([IO.Path]::GetTempPath()) ("cpa-codex-" + [Guid]::NewGuid().ToString('N') + ".ps1")
try {
    Invoke-WebRequest -UseBasicParsing -Uri 'https://chatgpt.com/codex/install.ps1' -OutFile $installer -TimeoutSec 35
    if ((Get-AuthenticodeSignature -LiteralPath $installer).Status -ne 'Valid') {
        throw 'Official installer signature validation failed'
    }
    & $installer -Release '@RELEASE@'
    if (-not $?) { exit 1 }
    $official = Join-Path $env:LOCALAPPDATA 'Programs/OpenAI/Codex/bin/codex.exe'
    & $official --version
    exit $LASTEXITCODE
} finally {
    if (Test-Path -LiteralPath $installer) { Remove-Item -LiteralPath $installer -Force }
}
