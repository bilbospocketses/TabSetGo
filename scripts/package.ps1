# Builds the store-submission zip for TabSetGo (Chrome Web Store / Edge Add-ons).
# Runtime files only - no repo/dev tooling. Uses only PowerShell built-ins.
param(
    [string]$Repo = (Split-Path $PSScriptRoot -Parent)
)

$ErrorActionPreference = 'Stop'

$manifest = Get-Content (Join-Path $Repo 'manifest.json') -Raw | ConvertFrom-Json
$version = $manifest.version
$name = $manifest.name

$dist = Join-Path $Repo 'dist'
$staging = Join-Path $dist 'staging'
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Force $staging | Out-Null

# Everything the extension references at runtime. welcome.html needs
# changes.txt (linked) and images/screenshots (intro slide previews).
$include = @(
    'manifest.json',
    'main.html',
    'options.html',
    'welcome.html',
    'changes.txt',
    'LICENSE',
    'css',
    'fonts',
    'images',
    'js'
)

foreach ($item in $include) {
    $src = Join-Path $Repo $item
    if (-not (Test-Path $src)) { throw "Missing expected file/dir: $item" }
    Copy-Item $src -Destination $staging -Recurse
}

# Source-only artifacts inside otherwise-runtime dirs. No page loads them: the
# pages use font-awesome.min.css, and only DevTools asks for a source map.
$sourceOnly = @(
    'images/README.md',
    'css/font-awesome.css',
    'js/vendor/angular/angular.min.js.map',
    'js/vendor/angular/angular-loader.min.js.map',
    'js/sync/providers/fake.js'
)
foreach ($item in $sourceOnly) {
    Remove-Item (Join-Path $staging $item) -Force
}

# fake.js is the e2e suite's sync provider. The worker would not start with its
# file gone and its line still there, so the line goes too, and exactly one.
$worker = Join-Path $staging 'js/background.js'
$lines = [System.IO.File]::ReadAllLines($worker)
$kept = @($lines | Where-Object { $_.Trim() -cne "'sync/providers/fake.js'," })
if ($lines.Count - $kept.Count -ne 1) {
    throw "Expected exactly one line loading sync/providers/fake.js in js/background.js, found $($lines.Count - $kept.Count)"
}
if ($kept -match 'fake\.js') { throw 'js/background.js still mentions fake.js' }
[System.IO.File]::WriteAllText($worker, ($kept -join "`n") + "`n")

$zip = Join-Path $dist ("{0}-v{1}.zip" -f $name, $version)
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $staging '*') -DestinationPath $zip
Remove-Item $staging -Recurse -Force

$size = [math]::Round((Get-Item $zip).Length / 1MB, 2)
Write-Output "Packaged $zip ($size MB)"
