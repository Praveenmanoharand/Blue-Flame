param()
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$stage = Join-Path $root 'camera-uploader-package'
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$files = @('watch-folder.js','ftp-bridge.js','camera-ftp-filesystem.js','delivery-compression.js','mobile-mtp-runner.js')
foreach($name in $files){ Copy-Item -LiteralPath (Join-Path $root $name) -Destination $stage -Force }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'mobile-mtp-import.ps1') -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'camera-uploader-readme.txt') -Destination (Join-Path $stage 'README.txt') -Force
$vendor = Join-Path $stage 'vendor/camera-ftp'
New-Item -ItemType Directory -Force -Path $vendor | Out-Null
foreach($name in @('LICENSE','UPSTREAM.md','package.json','ftp-srv.js','src')){
  Copy-Item -LiteralPath (Join-Path $root "vendor/camera-ftp/$name") -Destination $vendor -Recurse -Force
}
$runtime = Get-Content -Raw -LiteralPath (Join-Path $root 'vendor/camera-ftp/package.json') | ConvertFrom-Json
$bundle = @{name='blueflame-camera-uploader';version='1.2.0';private=$true;engines=@{node='>=20.9.0'};dependencies=$runtime.dependencies}
$bundle.dependencies | Add-Member -NotePropertyName sharp -NotePropertyValue "^0.35.6" -Force
$bundle | ConvertTo-Json -Depth 10 | Set-Content -Encoding utf8 (Join-Path $stage 'package.json')
# Reuse the reviewed root lock and prune dependencies not used in the uploader.
Copy-Item -LiteralPath (Join-Path $root 'package-lock.json') -Destination (Join-Path $stage 'package-lock.json') -Force
Push-Location $stage
try {
  npm install --package-lock-only --offline --ignore-scripts --no-audit --no-fund --cache (Join-Path $env:TEMP 'blueflame-uploader-npm-cache')
  if($LASTEXITCODE -ne 0){throw 'Unable to build uploader dependency lock'}
} finally { Pop-Location }
# Build the Windows graphical launcher and include its reviewed image dependencies.
$csc = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (!(Test-Path -LiteralPath $csc)) { throw 'Windows .NET Framework C# compiler required for desktop bundle' }
$exe = Join-Path $stage 'PicCatchyConnect.exe'
& $csc /nologo /target:winexe /platform:x64 /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll /reference:System.Security.dll "/out:$exe" (Join-Path $root 'desktop-connect/Connect.cs') (Join-Path $root 'desktop-connect/SmartSetup.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop launcher build failed' }
$deps=Join-Path $stage 'node_modules'
New-Item -ItemType Directory -Force -Path (Join-Path $deps '@img') | Out-Null
foreach($dep in @('sharp','detect-libc','semver','@img/colour','@img/sharp-win32-x64')) {
  $dest=Join-Path $deps $dep
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Copy-Item -Path (Join-Path $root "node_modules/$dep/*") -Destination $dest -Recurse -Force
}
$entries = @($files + 'mobile-mtp-import.ps1' + 'README.txt' + 'package.json' + 'package-lock.json' + 'vendor' + 'PicCatchyConnect.exe' + 'node_modules' | ForEach-Object {Join-Path $stage $_})
Compress-Archive -LiteralPath $entries -DestinationPath (Join-Path $root 'public/blueflame-camera-uploader.zip') -Force
Write-Host 'PicCatchy uploader bundle rebuilt.'
$installer=Join-Path $root 'public/piccatchy-connect-setup.exe'
$payload=Join-Path $root 'public/blueflame-camera-uploader.zip'
& $csc /nologo /target:winexe /platform:x64 /reference:System.Windows.Forms.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /reference:Microsoft.CSharp.dll "/out:$installer" "/resource:$payload,PicCatchyPayload" (Join-Path $root 'desktop-connect/Installer.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop installer build failed' }
Write-Host 'PicCatchy Connect Windows installer built.'
