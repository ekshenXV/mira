param([switch]$Publish)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE" }
}
Invoke-Checked npm.cmd @('ci','--no-fund')
Invoke-Checked npm.cmd @('run','build')
Invoke-Checked dotnet @('restore','desktop/MeshTalk.csproj','--locked-mode')
Invoke-Checked dotnet @('build','desktop/MeshTalk.csproj','-c','Release','--no-restore')
Invoke-Checked python @('scripts/package.py')
if ($Publish) {
    $version = (Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json).version
    & ./scripts/publish-update.ps1 -Executable "dist/Mira-$version-win-x64-portable.exe"
}
