$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$version = (Get-Content -LiteralPath (Join-Path $projectRoot 'package.json') -Raw | ConvertFrom-Json).version
$archive = Join-Path $projectRoot "dist/Mira-$version-source.zip"
$tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$qaDir = Join-Path $tempRoot ('MeshTalk-build-' + [guid]::NewGuid().ToString('N'))
Expand-Archive -LiteralPath $archive -DestinationPath $qaDir
$rebuilt = Join-Path $qaDir 'Mira'
$previousPath = $env:PATH
try {
    $localGo = Join-Path $projectRoot '.tools/go/bin'
    if (Test-Path (Join-Path $localGo 'go.exe')) { $env:PATH = $localGo + ';' + $env:PATH }
    Push-Location $rebuilt
    try { & ./scripts/build.ps1 } finally { Pop-Location }
    foreach ($file in Get-ChildItem (Join-Path $projectRoot 'dist') -File -Filter "Mira-$version-*" | Where-Object Extension -In '.zip','.exe') {
        $other = Join-Path (Join-Path $rebuilt 'dist') $file.Name
        if ((Get-FileHash -LiteralPath $other).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) {
            throw ("Binary difference in " + $file.Name + ". Clean rebuild at " + $rebuilt)
        }
        Write-Output ('Identical SHA-256: ' + $file.Name)
    }
} finally { $env:PATH = $previousPath }
$verified = (Resolve-Path -LiteralPath $qaDir).Path
if ([IO.Path]::GetDirectoryName($verified).TrimEnd('\') -ne $tempRoot.TrimEnd('\') -or
    [IO.Path]::GetFileName($verified) -notmatch '^MeshTalk-build-[0-9a-f]{32}$') { throw 'Unexpected scratch directory' }
Remove-Item -LiteralPath $verified -Recurse -Force
