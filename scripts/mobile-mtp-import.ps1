param(
  [Parameter(Mandatory=$true)][string]$OutputRoot,
  [string]$DeviceNamePattern='TECNO|CAMON',
  [string]$SourceFolder='DCIM/Camera',
  [ValidateRange(2,30)][int]$PollSeconds=3,
  [ValidateRange(0,10000)][int]$MaxNewPhotos=0,
  [ValidateRange(0,86400)][int]$RunSeconds=0,
  [string]$StopFile='',
  [int]$ParentPid=0
)
$ErrorActionPreference='Stop'
if($env:OS -ne 'Windows_NT'){throw 'Windows MTP importer requires Windows.'}
$root=[IO.Path]::GetFullPath($OutputRoot)
if(-not (Test-Path -LiteralPath $root)){New-Item -ItemType Directory -Path $root | Out-Null}
if((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Use a dedicated, non-linked output directory.'}
$photos=Join-Path $root 'photos'; $stage=Join-Path $root 'staging'; $statePath=Join-Path $root 'mtp-state.json'
foreach($dir in @($photos,$stage)){if(-not (Test-Path -LiteralPath $dir)){New-Item -ItemType Directory -Path $dir|Out-Null}; if((Get-Item -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Linked output folder refused.'}}
$lock=[IO.File]::Open((Join-Path $root 'mtp.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
$sha=[Security.Cryptography.SHA256]::Create()
function HashText([string]$s){return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($s)))).Replace('-','').ToLowerInvariant()}
function NormalizeSource([string]$value){
  $value=$value.Trim().Replace('\','/')
  if($value.Length -gt 240 -or $value -notmatch '^[^/]+(?:/[^/]+){0,7}$'){throw 'Enter a relative phone folder such as DCIM/Camera.'}
  foreach($part in $value.Split('/')){if($part -eq '.' -or $part -eq '..' -or $part -ne $part.Trim() -or $part -match '[\x00-\x1f<>:"|?*]' -or $part.EndsWith('.')){throw 'Invalid phone folder path.'}}
  return $value
}
function AtomicJson([string]$file,$value){
  if((Test-Path -LiteralPath $file) -and ((Get-Item -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Linked recovery file refused.'}
  $tmp=$file+'.'+[Guid]::NewGuid().ToString('N')+'.tmp';[IO.File]::WriteAllText($tmp,($value|ConvertTo-Json -Compress -Depth 4),[Text.UTF8Encoding]::new($false))
  if(Test-Path -LiteralPath $file){[IO.File]::Replace($tmp,$file,[NullString]::Value)}else{[IO.File]::Move($tmp,$file)}
}
function SelectRecoveryPath([string]$root,[string]$source){
  $source=NormalizeSource $source;$marker=Join-Path $root 'mtp-selection.json'
  if(Test-Path -LiteralPath $marker){
    if((Get-Item -LiteralPath $marker).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Linked source selection refused.'}
    $record=Get-Content -LiteralPath $marker -Raw|ConvertFrom-Json
    if($record.version -ne 1 -or $record.state -notmatch '^mtp-state(?:-[a-f0-9]{32})?\.json$' -or (NormalizeSource $record.source) -cne $record.source){throw 'Invalid source recovery selection.'}
    if($record.source -ieq $source){return (Join-Path $root $record.state)}
  }elseif($source -ieq 'DCIM/Camera'){
    AtomicJson $marker @{version=1;source=$source;state='mtp-state.json'};return (Join-Path $root 'mtp-state.json')
  }
  $state='mtp-state-'+[Guid]::NewGuid().ToString('N')+'.json'
  AtomicJson $marker @{version=1;source=$source;state=$state};return (Join-Path $root $state)
}
function GetSource {
  $shell=New-Object -ComObject Shell.Application; $computer=$shell.NameSpace(17)
  if($null -eq $computer){return}
  $devices=@($computer.Items()|Where-Object {$_.Name -match $DeviceNamePattern -and $_.IsFolder -and -not $_.IsFileSystem})
  $sources=@()
  foreach($device in $devices){$cameras=@();try{
  foreach($storage in @($device.GetFolder.Items()|Where-Object {$_.IsFolder})){
    $folder=$storage.GetFolder;$leaf=$null;$valid=$true
    foreach($part in $SourceFolder.Split('/')){
      $matches=@($folder.Items()|Where-Object {$_.IsFolder -and $_.Name -ieq $part})
      if($matches.Count -ne 1){$valid=$false;break};$leaf=$matches[0];$folder=$leaf.GetFolder
    }
    if($valid -and $null -ne $leaf){$cameras+=@($leaf)}
  }
  if($cameras.Count -eq 1 -and $device.Path -and $cameras[0].Path){$sources+=@(@{Shell=$shell;Folder=$cameras[0].GetFolder;Identity=(HashText ($device.Path+'|'+$cameras[0].Path))})}
  }catch{}}
  if($sources.Count -eq 1){return $sources[0]}
}
function SaveState {
  $tmp=$statePath+'.tmp'; $json=@{version=1;identity=$identity;seen=@($seen.Keys)}|ConvertTo-Json -Compress -Depth 4
  [IO.File]::WriteAllText($tmp,$json,[Text.UTF8Encoding]::new($false))
  if(Test-Path -LiteralPath $statePath){[IO.File]::Replace($tmp,$statePath,[NullString]::Value)}else{[IO.File]::Move($tmp,$statePath)}
}
function IsJpeg([string]$file,[long]$expected){
  $stream=[IO.File]::Open($file,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
  try{if($stream.Length -ne $expected -or $stream.Length -lt 4){return $false};$a=$stream.ReadByte();$b=$stream.ReadByte();[void]$stream.Seek(-2,[IO.SeekOrigin]::End);return ($a -eq 255 -and $b -eq 216 -and $stream.ReadByte() -eq 255 -and $stream.ReadByte() -eq 217)}finally{$stream.Dispose()}
}
$seen=@{}; $pending=@{}; $failures=@{}; $identity=''; $count=0; $start=[DateTime]::UtcNow
try {
  $SourceFolder=NormalizeSource $SourceFolder; $statePath=SelectRecoveryPath $root $SourceFolder
  if((Test-Path -LiteralPath $statePath) -and ((Get-Item -LiteralPath $statePath).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Linked recovery state refused.'}
  if(Test-Path -LiteralPath $statePath){$record=Get-Content -LiteralPath $statePath -Raw|ConvertFrom-Json;if($record.version -ne 1 -or $record.identity -notmatch '^[a-f0-9]{64}$'){throw 'Invalid recovery state.'};$identity=$record.identity;foreach($k in @($record.seen)){if($k -notmatch '^[a-f0-9]{64}$'){throw 'Invalid recovery entry.'};$seen[$k]=$true}}
  $waiting=$false; $announced=$false
  while(($RunSeconds -eq 0 -or ([DateTime]::UtcNow-$start).TotalSeconds -lt $RunSeconds) -and -not ($StopFile -and (Test-Path -LiteralPath $StopFile)) -and ($ParentPid -eq 0 -or (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue))){
    $source=$null;try{$source=GetSource}catch{}
    if($null -eq $source){if(-not $waiting){Write-Output 'WAITING: connect one unlocked phone in File Transfer mode and confirm the selected folder exists.';$waiting=$true};Start-Sleep -Seconds $PollSeconds;continue}
    if($identity -and $source.Identity -ne $identity){throw 'Source device/folder changed. Use a new dedicated output directory; no photos copied.'}
    $items=@($source.Folder.Items()|Where-Object {-not $_.IsFolder})
    if(-not $identity){$identity=$source.Identity;foreach($item in $items){$seen[(HashText ([string]$item.Name).ToLowerInvariant())]=$true};SaveState;$announced=$true;$waiting=$false;Write-Output ('READY: existing files excluded: '+$seen.Count+'. Take a new JPEG now.');Start-Sleep -Seconds $PollSeconds;continue}
    if($waiting -or -not $announced){Write-Output 'READY: resumed same source; existing baseline retained.';$waiting=$false;$announced=$true}
    $current=@{}
    foreach($item in $items){
      if($StopFile -and (Test-Path -LiteralPath $StopFile)){return}
      if($ParentPid -gt 0 -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)){return}
      $name=[string]$item.Name;$id=HashText ($name.ToLowerInvariant());if($seen.ContainsKey($id)){continue};$current[$id]=$true
      if($failures.ContainsKey($id) -and $failures[$id] -ge 3){continue}
      $ext=[string]$item.ExtendedProperty('System.FileExtension');if($ext -notmatch '^\.jpe?g$'){continue}
      $size=0L;try{$size=[long]$item.ExtendedProperty('System.Size')}catch{};if($size -lt 4 -or $size -gt 64000000){continue}
      if(-not $pending.ContainsKey($id) -or $pending[$id] -ne $size){$pending[$id]=$size;continue} # two independent observations before copying
      $job=Join-Path $stage ([Guid]::NewGuid().ToString('N'));New-Item -ItemType Directory -Path $job|Out-Null
      try {
        $dest=$source.Shell.NameSpace($job);if($null -eq $dest){throw 'Staging unavailable.'};$dest.CopyHere($item,1556)
        $deadline=[DateTime]::UtcNow.AddSeconds(60);$verified=$null
        while([DateTime]::UtcNow -lt $deadline){
          if(($StopFile -and (Test-Path -LiteralPath $StopFile)) -or ($ParentPid -gt 0 -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue))){return}
          Start-Sleep -Milliseconds 400
          $files=@(Get-ChildItem -LiteralPath $job -File -ErrorAction SilentlyContinue)
          if($files.Count -eq 1 -and $files[0].Length -eq $size -and $files[0].Extension -match '^\.jpe?g$' -and -not ($files[0].Attributes -band [IO.FileAttributes]::ReparsePoint)){
            try{if(IsJpeg $files[0].FullName $size){$verified=$files[0];break}}catch{}
          }
        }
        if($null -eq $verified){throw 'Transfer incomplete; no file published.'}
        $digest=(Get-FileHash -LiteralPath $verified.FullName -Algorithm SHA256).Hash.ToLowerInvariant();$target=Join-Path $photos ($digest+'.jpg')
        if(Test-Path -LiteralPath $target){if((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant() -ne $digest){throw 'Existing destination integrity mismatch.'};Remove-Item -LiteralPath $verified.FullName}else{[IO.File]::Move($verified.FullName,$target)}
        $seen[$id]=$true;try{SaveState}catch{$seen.Remove($id);throw};$pending.Remove($id);$failures.Remove($id);$count++;Write-Output ('IMPORTED: '+$count+' new JPEG; '+$size+' bytes; original retained on phone.')
        if(-not (Get-ChildItem -LiteralPath $job -Force)){Remove-Item -LiteralPath $job}
        if($MaxNewPhotos -gt 0 -and $count -ge $MaxNewPhotos){return}
      }catch{$failures[$id]=1+[int]$failures[$id];if($failures[$id] -ge 3){Write-Warning 'Three failed attempts. Import paused for this item; restart after checking the cable and staging.'}else{Write-Warning 'Transfer or recovery state not confirmed; unpublished staging retained. Will retry on next scan.'}}
    }
    foreach($id in @($pending.Keys)){if(-not $current.ContainsKey($id)){$pending.Remove($id)}}
    Start-Sleep -Seconds $PollSeconds
  }
}finally{$sha.Dispose();$lock.Dispose();Write-Output ('STOPPED: '+$count+' new JPEG imports verified.')}
