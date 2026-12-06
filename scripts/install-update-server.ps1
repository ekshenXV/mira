$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe).Source
$server = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'serve-updates.mjs')).Path
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -Command "& ''{0}'' ''{1}''"' -f $node.Replace("'","''"), $server.Replace("'","''"))
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName 'MeshTalk Update Feed' -Action $action -Principal $principal -Trigger $trigger -Settings $settings -Description 'Serves only signed MeshTalk portable releases on localhost for its HTTPS endpoint.' | Out-Null
