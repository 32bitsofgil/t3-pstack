# Codex's hooks file passes no runtime. Antigravity's, which the installer
# writes on Windows, passes `antigravity`, and hooks/opencode.mjs passes
# `opencode`, which prints plain text as Codex's does.
param([ValidateSet('codex', 'antigravity', 'opencode')] [string] $Runtime = 'codex')
$ErrorActionPreference = 'Stop'

# One sheet per machine. Until the installer moves an older home's sheet
# there, that home's sheet still counts. No released version read a sheet in
# an Antigravity home.
$configRoot = $env:XDG_CONFIG_HOME
if (-not $configRoot) {
    $configRoot = Join-Path $env:USERPROFILE '.config'
}
$sheet = Join-Path $configRoot 't3-pstack\models.md'
if ($Runtime -eq 'codex' -and -not (Test-Path -LiteralPath $sheet -PathType Leaf)) {
    $sheetRoot = $env:CODEX_HOME
    if (-not $sheetRoot) {
        $sheetRoot = Join-Path $env:USERPROFILE '.codex'
    }
    $sheet = Join-Path $sheetRoot 't3-pstack-models.md'
}
# Only a session T3 Code started gets the routing text, by the markers
# session-start.sh checks. On OpenCode, hooks/opencode.mjs has already found
# T3's section in the session.
$t3 = $Runtime -eq 'opencode' -or $env:T3CODE_THREAD_ID -or $env:T3_ACP_MCP_ENDPOINT -or
    $env:CLAUDE_CODE_ENTRYPOINT -ceq 't3-code' -or
    $env:CODEX_INTERNAL_ORIGINATOR_OVERRIDE -ceq 'T3 Code' -or
    $env:GEMINI_HOME -match '[\\/]providers[\\/]antigravity[\\/]'
$off = -not $t3
$lines = @()
if ($t3 -and (Test-Path -LiteralPath $sheet -PathType Leaf)) {
    # An unreadable sheet leaves the hook on, as session-start.sh does.
    try {
        $bytes = [System.IO.File]::ReadAllBytes($sheet)
        # Windows PowerShell 5.1's `>` writes UTF-16 LE with a byte-order mark.
        $encoding = if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) { [System.Text.Encoding]::Unicode } else { [System.Text.UTF8Encoding]::new($false) }
        $lines = $encoding.GetString($bytes).TrimStart([char]0xFEFF) -split "`n" | ForEach-Object { $_ -replace "`r$", '' }
        $off = $lines -ccontains 'session hook: off'
    } catch { }
}
if ($off) {
    if ($Runtime -eq 'antigravity') {
        [Console]::Write("{}`n")
    }
    exit 0
}

[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$context = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'session-start-context.md'), [System.Text.Encoding]::UTF8)
# OpenCode skills have no namespace, as session-start.sh says.
if ($Runtime -eq 'opencode') {
    $context = $context.Replace('t3-pstack:', '')
}
# The sheet's role lines follow the context, with its defaults and budget, as
# session-start.sh writes them.
$shown = @($lines | Where-Object { $_ -cmatch '^# (defaults|budget):' -or $_ -cnotmatch '^(#|session hook:|[ \t]*$)' })
if (@($shown | Where-Object { $_ -cnotmatch '^#' }).Count) {
    $context += "`nModel sheet ($sheet):`n" + (($shown | ForEach-Object { "$_`n" }) -join '')
}
$healthPath = Join-Path $configRoot 't3-pstack\provider-health.json'
if (Test-Path -LiteralPath $healthPath -PathType Leaf) {
    try {
        $healthRaw = [System.IO.File]::ReadAllText($healthPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
        $health = $healthRaw | ConvertFrom-Json
        $versionOk = ($health.version -is [int] -or $health.version -is [long] -or $health.version -is [double]) -and $health.version -eq 1
        if ($health -and $versionOk -and $health.degraded -is [System.Management.Automation.PSCustomObject]) {
            $nowUtc = [DateTimeOffset]::UtcNow
            $degradedLines = @()
            $names = @($health.degraded.PSObject.Properties.Name | Sort-Object)
            foreach ($name in $names) {
                if ($name -cnotmatch '^[A-Za-z0-9_-]+(/[A-Za-z0-9._-]+)*$') { continue }
                $badSegment = $false
                foreach ($seg in ($name -split '/')) {
                    if ($seg -ceq '__proto__' -or $seg -ceq 'constructor' -or $seg -ceq 'prototype' -or $seg -ceq '.' -or $seg -ceq '..') {
                        $badSegment = $true
                        break
                    }
                }
                if ($badSegment) { continue }
                $entry = $health.degraded.PSObject.Properties[$name].Value
                if (-not ($entry -is [System.Management.Automation.PSCustomObject]) -or -not $entry.cooldownUntil -or -not $entry.markedAt -or -not ($entry.reason -is [string])) { continue }
                $until = [DateTimeOffset]::MinValue
                $parsedUntil = $false
                if ($entry.cooldownUntil -is [DateTime]) {
                    $dt = [DateTime]$entry.cooldownUntil
                    $kind = if ($dt.Kind -eq [DateTimeKind]::Unspecified) { [DateTimeKind]::Utc } else { $dt.Kind }
                    $until = [DateTimeOffset]::new([DateTime]::SpecifyKind($dt, $kind))
                    $parsedUntil = $true
                } elseif ($entry.cooldownUntil -is [DateTimeOffset]) {
                    $until = [DateTimeOffset]$entry.cooldownUntil
                    $parsedUntil = $true
                } else {
                    $parsedUntil = [DateTimeOffset]::TryParse([string]$entry.cooldownUntil, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind, [ref]$until)
                }
                $marked = [DateTimeOffset]::MinValue
                $parsedMarked = $false
                if ($entry.markedAt -is [DateTime] -or $entry.markedAt -is [DateTimeOffset]) {
                    $parsedMarked = $true
                } else {
                    $parsedMarked = [DateTimeOffset]::TryParse([string]$entry.markedAt, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind, [ref]$marked)
                }
                if ($parsedUntil -and $parsedMarked -and $until -gt $nowUtc) {
                    $reason = (([string]$entry.reason -replace '[\r\n\t]+', ' ') -replace '\s+', ' ').Trim()
                    if ($reason) {
                        $degradedLines += "- ${name}: ${reason} (until $($until.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')))"
                    }
                }
            }
            if ($degradedLines.Count) {
                $context += "`nDegraded providers (skip until reset):`n" + (($degradedLines | ForEach-Object { "$_`n" }) -join '')
            }
        }
    } catch { }
}
if ($Runtime -eq 'antigravity') {
    # Antigravity reads a JSON reply and injects each step's text as a system
    # message. Escaped as session-start.sh escapes it, so both write the same bytes.
    $text = $context.Replace('\', '\\').Replace('"', '\"').Replace("`t", '\t').Replace("`r", '\r').Replace("`n", '\n')
    $context = '{"injectSteps":[{"systemMessage":{"systemMessage":"' + $text + '"}}]}' + "`n"
}
[Console]::Write($context)
