param([string]$Executable, [switch]$Initialize, [string]$FeedDirectory)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$root = Split-Path $PSScriptRoot -Parent
$release = Join-Path $env:LOCALAPPDATA 'MeshTalk.Release'
$privateKey = Join-Path $release 'update-key.dpapi'
$publicKey = Join-Path $root 'desktop/UpdateKey.xml'
$feed = if ($FeedDirectory) { $FeedDirectory } else { Join-Path $release 'feed' }
$rsa = [Security.Cryptography.RSACryptoServiceProvider]::new(
    3072, [Security.Cryptography.CspParameters]::new(24)
)
$rsa.PersistKeyInCsp = $false

function Write-Atomic([string]$Path, [byte[]]$Bytes) {
    $temp = $Path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllBytes($temp, $Bytes)
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temp, $Path, [NullString]::Value) }
        else { [IO.File]::Move($temp, $Path) }
    } finally { [IO.File]::Delete($temp) }
}

try {
    if ($Initialize -and !(Test-Path -LiteralPath $privateKey)) {
        if (Test-Path -LiteralPath $publicKey) { throw 'Restore the existing update signing key before publishing.' }
        [IO.Directory]::CreateDirectory($release) | Out-Null
        $clear = [Text.Encoding]::UTF8.GetBytes($rsa.ToXmlString($true))
        try {
            $encrypted = [Security.Cryptography.ProtectedData]::Protect($clear, $null, 'CurrentUser')
            Write-Atomic $privateKey $encrypted
        } finally { [Array]::Clear($clear, 0, $clear.Length) }
    }
    if (!(Test-Path -LiteralPath $privateKey)) { throw 'The Windows user has no MeshTalk update signing key.' }
    $clear = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($privateKey), $null, 'CurrentUser')
    try { $rsa.FromXmlString([Text.Encoding]::UTF8.GetString($clear)) }
    finally { [Array]::Clear($clear, 0, $clear.Length) }
    $expected = $rsa.ToXmlString($false)
    if ($Initialize -and !(Test-Path -LiteralPath $publicKey)) {
        Write-Atomic $publicKey ([Text.Encoding]::ASCII.GetBytes($expected))
    }
    if ([IO.File]::ReadAllText($publicKey).Trim() -cne $expected) { throw 'Signing key differs from the public key in the application.' }
    [IO.Directory]::CreateDirectory($feed) | Out-Null
    if (!$Executable) { return }

    $exe = Get-Item -LiteralPath $Executable
    if ($exe.Name -notmatch '^(?:Mira|MeshTalk)-(\d+\.\d+\.\d+)-win-x64-portable\.exe$') { throw 'Expected the portable release EXE.' }
    $version = $Matches[1]
    if ($exe.VersionInfo.ProductVersion -cne $version -or $exe.Length -ge 1000000) { throw 'Invalid portable release.' }
    $manifestPath = Join-Path $feed 'latest.json'
    $data = [IO.File]::ReadAllBytes($exe.FullName)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash($data)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
    if (Test-Path -LiteralPath $manifestPath) {
        $existing = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
        $latest = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($existing.payload)) | ConvertFrom-Json
        if ([version]$latest.version -gt [version]$version) { throw 'Publishing would downgrade the update feed.' }
        if ($latest.version -eq $version -and $latest.sha256 -cne $hash) { throw 'A published version is immutable. Increment the version.' }
    }
    $payload = [Text.Encoding]::UTF8.GetBytes(([ordered]@{
        version = $version
        size = $data.Length
        sha256 = $hash
    } | ConvertTo-Json -Compress))
    $signature = $rsa.SignData($payload, 'SHA256')
    $manifest = @{ payload = [Convert]::ToBase64String($payload); signature = [Convert]::ToBase64String($signature) }
    # Mira clients ask for Mira-*.exe; versions released as MeshTalk still ask for MeshTalk-*.exe.
    foreach ($prefix in 'Mira', 'MeshTalk') { Write-Atomic (Join-Path $feed "$prefix-$version-win-x64-portable.exe") $data }
    Write-Atomic $manifestPath ([Text.Encoding]::UTF8.GetBytes(($manifest | ConvertTo-Json -Compress)))
    foreach ($prefix in 'Mira', 'MeshTalk') {
        Get-ChildItem -LiteralPath $feed -File -Filter "$prefix-*-win-x64-portable.exe" |
            Where-Object Name -Match "^$prefix-\d+\.\d+\.\d+-win-x64-portable\.exe$" |
            Sort-Object { [version]($_.Name.Split('-')[1]) } -Descending |
            Select-Object -Skip 2 | ForEach-Object { [IO.File]::Delete($_.FullName) }
    }
    Write-Output "Published Mira $version to the update feed."
} finally { $rsa.Dispose() }
