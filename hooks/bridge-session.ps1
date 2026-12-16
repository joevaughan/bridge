<#
.SYNOPSIS
  Start Claude Code with a Bridge label (fyre / Windows).
.EXAMPLE
  .\bridge-session.ps1 -Project tintean -Role dev -Directory C:\src\tintean -ClaudeArgs '--model','opus'
#>
param(
    [Parameter(Mandatory = $true, Position = 0)][string]$Project,
    [Parameter(Mandatory = $true, Position = 1)][string]$Role,
    [Parameter(Position = 2)][string]$Directory = (Get-Location).Path,
    [string[]]$ClaudeArgs
)
$ErrorActionPreference = 'Stop'
foreach ($p in @(@('Project', $Project), @('Role', $Role))) {
    if ($p[1] -cnotmatch '^[a-z0-9][a-z0-9-]*$') {
        Write-Error ("bad {0} '{1}': use lowercase letters, digits and '-' only" -f $p[0], $p[1])
        exit 1
    }
}
if (-not (Test-Path -LiteralPath $Directory -PathType Container)) {
    Write-Error "directory '$Directory' does not exist"
    exit 1
}
$label = "$Project/$Role"
$oldLabel = $env:BRIDGE_LABEL
$oldTitle = $Host.UI.RawUI.WindowTitle
try {
    $env:BRIDGE_LABEL = $label
    $Host.UI.RawUI.WindowTitle = $label
    Push-Location -LiteralPath $Directory
    if ($null -eq $ClaudeArgs) { $ClaudeArgs = @() }
    & claude @ClaudeArgs
    exit $LASTEXITCODE
}
finally {
    Pop-Location
    $env:BRIDGE_LABEL = $oldLabel
    $Host.UI.RawUI.WindowTitle = $oldTitle
}
