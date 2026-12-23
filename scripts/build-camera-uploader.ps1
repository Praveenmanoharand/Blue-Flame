param()
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$stage = Join-Path $root 'camera-uploader-package'
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$files = @('watch-folder.js','ftp-bridge.js','camera-ftp-filesystem.js')
foreach($name in $files){ Copy-Item -LiteralPath (Join-Path $root $name) -Destination $stage -Force }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'camera-uploader-readme.txt') -Destination (Join-Path $stage 'README.txt') -Force
'{"name":"blueflame-camera-uploader","version":"1.0.0","private":true,"engines":{"node":">=18"},"dependencies":{"ftp-srv":"4.6.3"}}' | Set-Content -Encoding utf8 (Join-Path $stage 'package.json')
$entries = @($files + 'README.txt' + 'package.json' | ForEach-Object {Join-Path $stage $_})
Compress-Archive -LiteralPath $entries -DestinationPath (Join-Path $root 'public/blueflame-camera-uploader.zip') -Force
Write-Host 'BlueFlame uploader bundle rebuilt.'
