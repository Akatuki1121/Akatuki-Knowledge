$ErrorActionPreference = 'Stop'
$workerUrl = 'https://akatuki-knowledge.sousou-e1121.workers.dev'
$webhookUrl = "$workerUrl/telegram/webhook"
$secureToken = Read-Host 'Telegram bot token (input is hidden)' -AsSecureString
$tokenPtr = [IntPtr]::Zero
$botToken = $null
$telegramApi = $null
$webhookSecret = $null
$secretBytes = $null
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $tokenPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
    $botToken = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($tokenPtr)
    if ([string]::IsNullOrWhiteSpace($botToken)) { throw 'Bot token is required.' }

    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $secretBytes = New-Object byte[] 32
    $rng.GetBytes($secretBytes)
    $rng.Dispose()
    $webhookSecret = [BitConverter]::ToString($secretBytes).Replace('-', '').ToLowerInvariant()
    $webhookSecret | npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
    if ($LASTEXITCODE -ne 0) { throw 'Could not save TELEGRAM_WEBHOOK_SECRET in Cloudflare.' }

    $telegramApi = "https://api.telegram.org/bot$botToken"
    try {
        $setResult = Invoke-RestMethod -Method Post -Uri "$telegramApi/setWebhook" -Body @{
            url = $webhookUrl
            secret_token = $webhookSecret
            allowed_updates = '["message"]'
            drop_pending_updates = 'false'
        }
    } catch {
        throw 'Telegram API could not register the webhook. Check the token and network connection.'
    }
    if (-not $setResult.ok) { throw 'Telegram did not accept the webhook configuration.' }

    try {
        $info = Invoke-RestMethod -Method Get -Uri "$telegramApi/getWebhookInfo"
    } catch {
        throw 'Telegram API webhook verification failed.'
    }
    if (-not $info.ok -or $info.result.url -ne $webhookUrl) { throw 'Webhook verification did not match the Worker URL.' }
    Write-Output "Telegram webhook registered and verified: $webhookUrl"
    Write-Output "Pending Telegram updates: $($info.result.pending_update_count)"
}
finally {
    if ($tokenPtr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($tokenPtr) }
    $botToken = $null
    $telegramApi = $null
    $webhookSecret = $null
    if ($null -ne $secretBytes) { [Array]::Clear($secretBytes, 0, $secretBytes.Length) }
    $secureToken.Dispose()
    Pop-Location
}
