param([switch]$Remove)

$ErrorActionPreference = 'Stop'
$taskName = 'AkatukiKnowledgeSync'

if ($Remove) {
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host "タスク $taskName を削除しました。"
  } else {
    Write-Host "タスク $taskName は登録されていません。"
  }
  return
}

$script = Join-Path $PSScriptRoot 'sync-vault.ps1'
if (-not (Test-Path -LiteralPath $script)) { throw "sync-vault.ps1 が見つかりません: $script" }

# conhost --headless でコンソール窓を出さずに実行する
$arguments = "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$script`" -Unattended"
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arguments
$logon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($logon, $repeat) -Settings $settings -Principal $principal `
  -Description 'Akatuki Knowledge(D1)とObsidian Vaultを5分ごとに双方向同期する。YAOSがVaultをiPhoneへ運ぶ。' -Force | Out-Null
Write-Host "タスク $taskName を登録しました（ログオン時と5分ごと）。ログ: $env:LOCALAPPDATA\AkatukiKnowledge\sync.log"
