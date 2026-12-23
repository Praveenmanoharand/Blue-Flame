param([switch]$Save)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
$secret = Read-Host 'Enter the actual Supabase DATABASE password (hidden)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($plain))
    if ($Save) {
        $encoded | node --env-file=.env scripts/check-db-password.js --save
    } else {
        $encoded | node --env-file=.env scripts/check-db-password.js
    }
    $result = $LASTEXITCODE
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    Remove-Variable plain, encoded, secret -ErrorAction SilentlyContinue
    Pop-Location
}
exit $result
