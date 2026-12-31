$ErrorActionPreference='Stop'
# Syntax and pure local helper tests. No COM device access and no network.
$tokens=$null;$errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts/mobile-mtp-import.ps1'),[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'MTP importer syntax error'}
foreach($name in @('HashText','SaveState','IsJpeg','NormalizeSource','AtomicJson','SelectRecoveryPath')){
  $fn=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)
  if(-not $fn){throw 'Required helper missing'}
  . ([scriptblock]::Create($fn.Extent.Text))
}
$root=Join-Path $env:TEMP ('pc-mtp-synthetic-'+[Guid]::NewGuid().ToString('N'));New-Item -ItemType Directory -Path $root|Out-Null
$sha=[Security.Cryptography.SHA256]::Create()
try{
  $identity=HashText 'synthetic-device';$seen=@{};$statePath=Join-Path $root 'state.json'
  $seen[(HashText 'old')]=$true;SaveState;$seen[(HashText 'new')]=$true;SaveState
  $record=Get-Content -LiteralPath $statePath -Raw|ConvertFrom-Json
  if($record.seen.Count -ne 2 -or $record.identity -ne $identity){throw 'State replacement failed'}
  $file=Join-Path $root 'synthetic.jpg';[IO.File]::WriteAllBytes($file,[byte[]](255,216,10,20,255,217))
  if(-not (IsJpeg $file 6) -or (IsJpeg $file 5)){throw 'JPEG framing or size check failed'}
  [IO.File]::WriteAllBytes($file,[byte[]](255,216,10,20,255,0));if(IsJpeg $file 6){throw 'Truncation guard failed'}
  if((NormalizeSource 'DCIM\Camera') -ne 'DCIM/Camera'){throw 'Source normalization failed'}
  foreach($bad in @('../Camera','DCIM/../Camera','C:/Photos','/DCIM','DCIM//Camera','DCIM/*')){
    $rejected=$false;try{NormalizeSource $bad|Out-Null}catch{$rejected=$true};if(-not $rejected){throw 'Unsafe source accepted'}
  }
  $default=SelectRecoveryPath $root 'DCIM/Camera';if((Split-Path -Leaf $default) -ne 'mtp-state.json'){throw 'Legacy baseline not retained'}
  if((SelectRecoveryPath $root 'dcim/camera') -ne $default){throw 'Same source was reset'}
  $changed=SelectRecoveryPath $root 'DCIM/Insta360';if($changed -eq $default -or (Test-Path -LiteralPath $changed)){throw 'New source did not get a fresh baseline'}
  if((SelectRecoveryPath $root 'DCIM/Insta360') -ne $changed){throw 'Same source recovery lost'}
  $back=SelectRecoveryPath $root 'DCIM/Camera';if($back -eq $default -or $back -eq $changed){throw 'Returning to old folder did not baseline again'}
  Write-Output 'PASS safe source switching, legacy recovery, no previous-folder backfill, path validation.'
  Write-Output 'PASS importer syntax, durable state replacement, size and JPEG framing checks. Synthetic local only.'
}finally{
  $sha.Dispose()
  foreach($name in @('state.json','state.json.tmp','synthetic.jpg','mtp-selection.json')){$p=Join-Path $root $name;if(Test-Path -LiteralPath $p){Remove-Item -LiteralPath $p}}
  Remove-Item -LiteralPath $root
}
