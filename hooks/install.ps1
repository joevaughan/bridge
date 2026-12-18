# Thin wrapper (Windows PowerShell 5.1 compatible): finds Python 3 and runs bridge_hooks.py.
# Usage: .\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token
# Decisions (docs/PHASE2.md 3.1), either spelling:
#   .\install.ps1 install ... -Decisions on -SessionRules on -DecideUrl https://bridge.8ty20.net -DecideTimeout 43200
#   .\install.ps1 install ... --decisions on --session-rules on --decide-url https://bridge.8ty20.net
# Tools (docs/PHASE2.md 8.1): -Tools on|off (same as --tools on|off)
# Controller (docs/PHASE4.md 5): .\install.ps1 controller install -Dir C:\path\to\agent --host fyre --url https://bridge.8ty20.net --token-file $HOME\.bridge-controller-token
#   add -Allow all|reads|none (default reads): tools allowed without asking, in the agent folder only
#   then: .\install.ps1 controller status   /   .\install.ps1 controller uninstall
$script = Join-Path $PSScriptRoot 'bridge_hooks.py'
# PowerShell-style names for the decisions flags; everything else is passed through unchanged.
$map = @{ '-Decisions' = '--decisions'; '-SessionRules' = '--session-rules'; '-DecideUrl' = '--decide-url'; '-DecideTimeout' = '--decide-timeout'; '-Tools' = '--tools'; '-Dir' = '--dir'; '-Allow' = '--allow' }
$pass = @()
foreach ($a in $args) {
    $s = [string]$a
    if ($map.ContainsKey($s)) { $pass += $map[$s] } else { $pass += $s }
}
$candidates = @(@('py', '-3'), @('python'), @('python3'))
foreach ($c in $candidates) {
    $cmd = Get-Command $c[0] -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    $pre = @()
    if ($c.Count -gt 1) { $pre = @($c[1..($c.Count - 1)]) }
    & $cmd.Source @pre -c 'import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)' 2>$null
    if ($LASTEXITCODE -ne 0) { continue }
    & $cmd.Source @pre $script @pass
    exit $LASTEXITCODE
}
Write-Error 'install.ps1: Python 3 not found (tried py -3, python, python3)'
exit 1
