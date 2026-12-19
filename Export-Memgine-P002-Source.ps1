# Run from the Memgine repository root, or supply -RepoRoot.
param([string]$RepoRoot = (Get-Location).Path)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $RepoRoot).Path.TrimEnd('\','/')
$dirs = @('frontend\src','frontend\app','server\src')
foreach ($dir in $dirs) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $dir) -PathType Container)) {
        throw "Missing $dir. Run from the Memgine repository root or supply -RepoRoot."
    }
}
$names = @('CounterPickupLookup.tsx','CounterOrdersDashboard.tsx','counter-pickup-model.ts','counter-customer-search.ts','counter-api.ts','CounterService.kt','CounterPickupCredential.kt','CounterRoutes.kt','PhoneNormalizer.kt','counter-assisted-verification.test.cjs','counter-partial-search.test.cjs')
if (Test-Path (Join-Path $root 'frontend\tests')) { $dirs += 'frontend\tests' }
$temp = Join-Path $env:TEMP ('Memgine-P002-' + [guid]::NewGuid().ToString('N'))
$zip = Join-Path $env:TEMP 'Memgine-P002-Source.zip'
$files = @(Get-ChildItem -LiteralPath @($dirs | ForEach-Object { Join-Path $root $_ }) -Recurse -File | Where-Object {
    $_.Extension -in @('.kt','.ts','.tsx','.js','.cjs','.java') -and (
        $_.Name -in $names -or $_.Name -match 'otp|staff.?assisted' -or $_.FullName -like '*\frontend\app\counter\*'
    )
})
if ($files.Count -eq 0) { throw 'No matching source files found.' }
try {
    New-Item -ItemType Directory -Path $temp | Out-Null
    foreach ($file in $files) {
        $relative = $file.FullName.Substring($root.Length + 1)
        $target = Join-Path $temp $relative
        New-Item -ItemType Directory -Path (Split-Path $target) -Force | Out-Null
        Copy-Item -LiteralPath $file.FullName -Destination $target -Force
        Write-Host $relative
    }
    Compress-Archive -Path "$temp\*" -DestinationPath $zip -Force
    Write-Host "`nFiles included: $($files.Count)"
    Write-Host "ZIP created: $zip"
    Write-Host ('ZIP size: {0:N1} KB' -f ((Get-Item -LiteralPath $zip).Length / 1KB))
    foreach ($name in $names) {
        if ($name -notin $files.Name) { Write-Warning "Named file not found: $name" }
    }
    Write-Host 'Review the archive for any hardcoded credentials before sharing.'
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
