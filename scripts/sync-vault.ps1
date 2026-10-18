param(
  [string]$Vault = 'C:\Users\sou\Documents\Obsidian Vault',
  [switch]$SetToken,
  [switch]$Force,
  [switch]$Unattended
)

$ErrorActionPreference = 'Stop'
$stateDirectory = Join-Path $env:LOCALAPPDATA 'AkatukiKnowledge'
$tokenFile = Join-Path $stateDirectory 'api-token.dpapi'
$logFile = Join-Path $stateDirectory 'sync.log'
$needsSave = $false

function Write-SyncLog([string]$Message) {
  if (-not $Unattended) { Write-Host $Message; return }
  New-Item -ItemType Directory -Path $stateDirectory -Force | Out-Null
  Add-Content -LiteralPath $logFile -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message) -Encoding UTF8
}

if ($Unattended -and (Test-Path -LiteralPath $logFile) -and ((Get-Item -LiteralPath $logFile).Length -gt 512KB)) {
  Move-Item -LiteralPath $logFile -Destination "$logFile.old" -Force
}

if (-not $SetToken -and (Test-Path -LiteralPath $tokenFile)) {
  $secureToken = ConvertTo-SecureString (Get-Content -LiteralPath $tokenFile -Raw).Trim()
} elseif ($Unattended) {
  Write-SyncLog 'ERROR: 保存済みAPI_TOKENがありません。一度 sync-vault.ps1 を対話実行して保存してください。'
  exit 3
} else {
  $secureToken = Read-Host 'Worker API_TOKEN (入力は非表示)' -AsSecureString
  if ($secureToken.Length -eq 0) { throw 'API_TOKEN cannot be empty.' }
  $needsSave = $true
}

$previousUrl = $env:KNOWLEDGE_URL
$previousToken = $env:KNOWLEDGE_API_TOKEN
$pointer = [IntPtr]::Zero
$exitCode = 0
try {
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
  $env:KNOWLEDGE_URL = 'https://akatuki-knowledge.sousou-e1121.workers.dev'
  $env:KNOWLEDGE_API_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  $syncArgs = @($Vault)
  if ($Force) { $syncArgs += '--force' }
  if ($Unattended) {
    # node の警告(stderr)で例外にならないよう、この間だけ Continue にする
    $ErrorActionPreference = 'Continue'
    $lines = & node (Join-Path $PSScriptRoot 'sync-bidirectional.mjs') @syncArgs 2>&1
    $syncExitCode = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    # 変更・警告・失敗だけログに残す（毎回の「0件」でログを肥大させない）
    foreach ($line in $lines) {
      $text = "$line"
      $quietSummary = $text -match 'complete: 0 sent, 0 written to Vault, \d+ unchanged, 0 archived, 0 conflicts preserved, 0 oversized'
      $quietNote = $text -match '^Telegram notes are exported under'
      if ($syncExitCode -ne 0 -or (-not $quietSummary -and -not $quietNote)) { Write-SyncLog $text }
    }
    if ($syncExitCode -ne 0) { Write-SyncLog "ERROR: 同期が終了コード $syncExitCode で失敗しました。"; $exitCode = $syncExitCode }
  } else {
    & node (Join-Path $PSScriptRoot 'sync-bidirectional.mjs') @syncArgs
    $syncExitCode = $LASTEXITCODE
    if ($syncExitCode -ne 0) { throw "Sync failed with exit code $syncExitCode." }
  }

  if ($needsSave) {
    New-Item -ItemType Directory -Path $stateDirectory -Force | Out-Null
    $secureToken | ConvertFrom-SecureString | Set-Content -LiteralPath $tokenFile -NoNewline
    Write-Host 'API_TOKENをこのWindowsユーザー用に暗号化して保存しました。'
  }
} catch {
  if ($Unattended) { Write-SyncLog "ERROR: $($_.Exception.Message)"; $exitCode = 1 } else { throw }
} finally {
  if ($null -eq $previousUrl) { Remove-Item Env:KNOWLEDGE_URL -ErrorAction SilentlyContinue } else { $env:KNOWLEDGE_URL = $previousUrl }
  if ($null -eq $previousToken) { Remove-Item Env:KNOWLEDGE_API_TOKEN -ErrorAction SilentlyContinue } else { $env:KNOWLEDGE_API_TOKEN = $previousToken }
  if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  if ($null -ne $secureToken) { $secureToken.Dispose() }
}
if ($Unattended) { exit $exitCode }
