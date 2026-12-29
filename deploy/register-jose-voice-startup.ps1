# Register only after the private WSL service and office approval are verified.
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9_.-]+$')][string]$Distribution,
    [Parameter(Mandatory)][PSCredential]$Credential
)
$ErrorActionPreference = 'Stop'
$taskName = 'Jose Private Voice WSL'
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    throw 'The task already exists. Review it before making changes.'
}
if (-not $PSCmdlet.ShouldProcess($taskName, 'Register Windows startup task')) { return }
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wsl.exe" -Argument "--distribution $Distribution --user root --exec /usr/bin/systemctl --wait start jose-private-voice.service"
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
# Task Scheduler stores the logon credential for headless startup.
$password = $Credential.GetNetworkCredential().Password
try {
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -User $Credential.UserName -Password $password | Out-Null
} finally {
    $password = $null
}
