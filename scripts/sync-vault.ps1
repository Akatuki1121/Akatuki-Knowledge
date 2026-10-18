param(
  [string]$Vault = 'C:\Users\sou\Documents\Obsidian Vault',
  [switch]$SetToken,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$tokenFile = Join-Path $env:LOCALAPPDATA 'AkatukiKnowledge\api-token.dpapi'
$tokenDirectory = Split-Path -Parent $tokenFile
$needsSave = $false

if (-not $SetToken -and (Test-Path -LiteralPath $tokenFile)) {
  $secureToken = ConvertTo-SecureString (Get-Content -LiteralPath $tokenFile -Raw).Trim()
} else {
  $secureToken = Read-Host 'Worker API_TOKEN (入力は非表示)' -AsSecureString
  if ($secureToken.Length -eq 0) { throw 'API_TOKEN cannot be empty.' }
  $needsSave = $true
}

$previousUrl = $env:KNOWLEDGE_URL
$previousToken = $env:KNOWLEDGE_API_TOKEN
$pointer = [IntPtr]::Zero
try {
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
  $env:KNOWLEDGE_URL = 'https://akatuki-knowledge.sousou-e1121.workers.dev'
  $env:KNOWLEDGE_API_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  $syncArgs = @($Vault)
  if ($Force) { $syncArgs += '--force' }
  & node (Join-Path $PSScriptRoot 'sync-bidirectional.mjs') @syncArgs
  $syncExitCode = $LASTEXITCODE
  if ($syncExitCode -ne 0) { throw "Sync failed with exit code $syncExitCode." }

  if ($needsSave) {
    New-Item -ItemType Directory -Path $tokenDirectory -Force | Out-Null
    $secureToken | ConvertFrom-SecureString | Set-Content -LiteralPath $tokenFile -NoNewline
    Write-Host 'API_TOKENをこのWindowsユーザー用に暗号化して保存しました。'
  }
} finally {
  if ($null -eq $previousUrl) { Remove-Item Env:KNOWLEDGE_URL -ErrorAction SilentlyContinue } else { $env:KNOWLEDGE_URL = $previousUrl }
  if ($null -eq $previousToken) { Remove-Item Env:KNOWLEDGE_API_TOKEN -ErrorAction SilentlyContinue } else { $env:KNOWLEDGE_API_TOKEN = $previousToken }
  if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  if ($null -ne $secureToken) { $secureToken.Dispose() }
}
