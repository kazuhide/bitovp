#requires -Version 7.0
# Native PowerShell entry point. Only Docker is required on the host.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$AppFile = Join-Path $Root '.env'
$MigrationFile = Join-Path $Root '.env.migrate'
$Platform = if ($IsWindows) { 'windows' } elseif ($IsMacOS) { 'darwin' }
    elseif ($env:WSL_DISTRO_NAME -or ([IO.File]::Exists('/proc/version') -and [IO.File]::ReadAllText('/proc/version') -match 'microsoft')) { 'wsl' }
    else { 'linux' }
$CommandLock = Join-Path $Root '.env.local-cpu.lock'
$Tools = 'deploy/local-cpu-eval'
$NodeImage = 'node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54'
$Utf8 = [Text.UTF8Encoding]::new($false, $true)
$ExitStatus = 1
$Revision = 'unknown'
$Helper = @('run', '--rm', '--no-deps', '--pull', 'never', '-T', '--workdir', '/app/apps/worker',
    'worker', 'node', '--import', 'tsx', "/app/$Tools/local-safe-stop-helper.mjs")

function Show-Usage {
    @'
pwsh -File scripts/local-cpu.ps1 init [--profile local|quick-tunnel|lan-tls] [--webhook] [--port 3100]
    [--lan-bind-ip IP --lan-host HOST --lan-port 8443 --lan-cidrs CIDRS --lan-subnet CIDR --host-fw-confirmed]
pwsh -File scripts/local-cpu.ps1 lan-cert import CERT KEY
pwsh -File scripts/local-cpu.ps1 up [-Build | --prebuilt output/verified-images.yml]
pwsh -File scripts/local-cpu.ps1 webhook enable [--force] | webhook disable | webhook status | webhook recover [--disable]
pwsh -File scripts/local-cpu.ps1 setup-code | status | doctor | down [--force]
'@
}

# Never inherit Compose/project settings, app credentials or a remote Docker endpoint.
# ArgumentList keeps paths and literals intact with spaces and on Windows.
function Invoke-LocalProcess([string]$File, [string[]]$Parameters, [switch]$Capture, [switch]$Interact) {
    $psi = [Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $File
    $psi.UseShellExecute = $false
    $psi.WorkingDirectory = $Root
    $psi.Environment.Clear()
    foreach ($name in @('PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'SystemRoot',
            'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles',
            'TEMP', 'TMP', 'TMPDIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($value) { $psi.Environment[$name] = $value }
    }
    $psi.Environment['GIT_COMMIT'] = $Revision
    foreach ($arg in $Parameters) { $psi.ArgumentList.Add($arg) }
    $psi.RedirectStandardError = $Capture -and $Parameters[0] -eq 'logs'
    if ($Capture -or $Interact) {
        $psi.RedirectStandardOutput = $true
        $psi.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    }
    if ($Interact) {
        $psi.RedirectStandardInput = $true
        $psi.StandardInputEncoding = $Utf8
    }
    return [Diagnostics.Process]::Start($psi)
}

function Invoke-LocalTool([string[]]$Parameters, [switch]$Capture, [string]$File = $Docker) {
    $process = Invoke-LocalProcess $File $Parameters -Capture:$Capture
    try {
        if ($process.StartInfo.RedirectStandardError) { $null = $process.StandardError.ReadToEndAsync() }
        if ($Capture) { $text = $process.StandardOutput.ReadToEnd() }
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) {
            if ($Capture -and $text -cmatch '^ERROR [A-Z_]+\s*$') { throw $text.Trim() }
            throw "$([IO.Path]::GetFileName($File)) $($Parameters[0]) failed (exit $($process.ExitCode))."
        }
        if ($Capture) { return $text }
    } finally { $process.Dispose() }
}

function Initialize-Engine {
    $script:Docker = (Get-Command -Name $(if ($IsWindows) { 'docker.exe' } else { 'docker' }) -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $endpoint = (Invoke-LocalTool @('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}') -Capture).Trim()
    if ($endpoint -cnotmatch '^(unix:///|npipe:////\./pipe/)') { throw 'Select a local Docker context (unix socket or Windows named pipe).' }
    $format = '{"OperatingSystem":{{json .OperatingSystem}},"SecurityOptions":{{json .SecurityOptions}},"OSType":{{json .OSType}},"Architecture":{{json .Architecture}},"ServerVersion":{{json .ServerVersion}},"MemTotal":{{json .MemTotal}}}'
    $script:Engine = (Invoke-LocalTool @('info', '--format', $format) -Capture).Trim()
    $script:ComposeVersion = (Invoke-LocalTool @('compose', 'version', '--short') -Capture).Trim()
    $revisionFile = Join-Path $Root 'SOURCE_REVISION'
    if (Test-Path -LiteralPath $revisionFile -PathType Leaf) {
        $candidate = [IO.File]::ReadAllText($revisionFile).Trim()
        if ($candidate -cmatch '^[0-9a-f]{40}$') { $script:Revision = $candidate; return }
    }
    $git = Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($git -and (Test-Path -LiteralPath (Join-Path $Root '.git'))) {
        $candidate = (Invoke-LocalTool @('rev-parse', 'HEAD') -File $git.Source -Capture).Trim()
        if ($candidate -cmatch '^[0-9a-f]{40}$') { $script:Revision = $candidate }
    }
}

function Invoke-Config([string]$Action, [string[]]$Options = @(), [string[]]$Mounts = @()) {
    $runner = @('run', '--rm', '--log-driver', 'none', '--network', 'none', '--read-only', '-v', "${Root}:/src:ro", '-w', '/src') + $Mounts
    Invoke-LocalTool ($runner + @($NodeImage, 'node', "$Tools/config.mjs", $Action, $Root, $Platform, $Engine, $ComposeVersion) + $Options) -Capture
}

function Assert-ProjectPath([string]$System, [string]$Directory) {
    if ($System -eq 'wsl' -and $Directory -match '^/mnt/[a-z](/|$)') {
        throw 'Use a checkout in your WSL home or run PowerShell 7 directly on Windows.'
    }
}

function Assert-PrivateFile([string]$Path) {
    if (![IO.File]::Exists($Path) -or ([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a regular private file: $Path"
    }
    if (!$IsWindows) {
        $options = if ($IsMacOS) { @('-f', '%Lp', $Path) } else { @('-c', '%a', $Path) }
        $mode = (Invoke-LocalTool $options -File '/usr/bin/stat' -Capture).Trim()
        if ($mode -cne '600') { throw "File mode 600 is required. Restrict permissions or use a private filesystem: $Path" }
    }
}

# Only an empty file ever inherits the containing directory's ACL. Publish the
# protected file on the same volume after all bytes have been written.
function Write-PrivateFile([string]$Path, [string]$Text, [switch]$Replace) {
    if (!$Text -or $Text.Contains("`r") -or $Text[0] -eq [char]0xfeff) { throw 'Expected UTF-8 without BOM, LF only.' }
    $tmp = "$Path.$([Guid]::NewGuid().ToString('N'))"
    [IO.File]::Open($tmp, 'CreateNew', 'Write', 'None').Dispose()
    try {
        if ($IsWindows) {
            $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            $icacls = Join-Path ([Environment]::SystemDirectory) 'icacls.exe'
            $null = Invoke-LocalTool @($tmp, '/inheritance:r', '/grant:r', "*${sid}:(F)") -File $icacls -Capture
        } else {
            Invoke-LocalTool @('600', $tmp) -File '/bin/chmod'
        }
        Assert-PrivateFile $tmp
        [IO.File]::WriteAllText($tmp, $Text, $Utf8)
        [IO.File]::Move($tmp, $Path, $Replace.IsPresent)
    } finally { [IO.File]::Delete($tmp) }
}

function Initialize-LocalConfig([string[]]$Options) {
    if ((Test-Path -LiteralPath $AppFile) -or (Test-Path -LiteralPath $MigrationFile)) {
        throw 'Refusing to replace .env or .env.migrate. Use a fresh checkout.'
    }
    $pair = (Invoke-Config init $Options) -split '(?m)^---\n'
    if ($pair.Count -ne 2) { throw 'Invalid response from config init.' }
    Write-PrivateFile $MigrationFile $pair[1]
    try { Write-PrivateFile $AppFile $pair[0] }
    catch { [IO.File]::Delete($MigrationFile); throw }
}

function Read-LocalConfig {
    Assert-PrivateFile $AppFile
    Assert-PrivateFile $MigrationFile
    $null = Invoke-Config validate
    $script:Settings = @{}
    foreach ($line in [IO.File]::ReadLines($AppFile, $Utf8)) {
        if ($line -cmatch '^(COMPOSE_PROJECT_NAME|LOCAL_CPU_PROFILE|LOCAL_CPU_WEBHOOK|LOCAL_CPU_IMAGES|PUBLIC_BASE_URL|LAN_BIND_IP|LAN_HTTPS_PORT|LAN_GATEWAY_CIDR_FILTER|LAN_ALLOWED_CIDRS)=(.+)$') {
            $script:Settings[$Matches[1]] = $Matches[2]
        }
    }
    $script:Project = $Settings.COMPOSE_PROJECT_NAME
    $script:Lan = $Settings.LOCAL_CPU_PROFILE -ceq 'lan-tls'
    $script:Quick = $Settings.LOCAL_CPU_WEBHOOK -ceq 'quick-tunnel'
    $script:Compose = @('compose', '--project-directory', $Root, '--env-file', $AppFile, '-p', $Project,
        '-f', 'docker-compose.yml', '-f', "$Tools/docker-compose.local-cpu.yml")
    if ($Lan) { $script:Compose += @('-f', "$Tools/docker-compose.lan-tls.yml") }
    if ($Settings.LOCAL_CPU_IMAGES -cne 'build') { $script:Compose += @('-f', $Settings.LOCAL_CPU_IMAGES) }
    $script:AllProfiles = $Compose + @('--profile', 'quick-tunnel')
    if ($Quick) { $script:Compose = $AllProfiles }
    if ($Lan -and $Settings.LAN_GATEWAY_CIDR_FILTER -eq 'host-fw') {
        [Console]::Error.WriteLine("Firewall required. Only permit $($Settings.LAN_ALLOWED_CIDRS) to reach $($Settings.LAN_BIND_IP):$($Settings.LAN_HTTPS_PORT).")
    }
}

function Assert-LanAddress {
    if (!$Lan) { return }
    if ($Platform -eq 'wsl') {
        [Console]::Error.WriteLine('Check the Windows adapter address and firewall rules before sharing.')
        return
    }
    foreach ($nic in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
        if ($nic.OperationalStatus -ne 'Up') { continue }
        foreach ($entry in $nic.GetIPProperties().UnicastAddresses) {
            if ($entry.Address.ToString() -eq $Settings.LAN_BIND_IP) { return }
        }
    }
    throw 'LAN_BIND_IP must belong to an active network adapter.'
}

function Import-LanCertificate([string]$Cert, [string]$Key) {
    if (!$Lan) { throw 'Use init --profile lan-tls first.' }
    if ((Get-RunningInventory).ContainsKey('lan-gateway')) { throw 'Run down before replacing an active LAN certificate.' }
    $files = foreach ($path in @($Cert, $Key)) {
        $item = Get-Item -LiteralPath $path -Force
        if ($item -isnot [IO.FileInfo]) { throw 'Expected a certificate and key file.' }
        $item.FullName
    }
    if ($files[1].StartsWith($Root + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
        (Get-Item -LiteralPath $files[1] -Force).LinkType) {
        throw 'Keep the private key outside the Docker build context.'
    }
    $volume = "${Project}_lan-tls"
    $null = Invoke-LocalTool @('volume', 'create', '--label', "com.docker.compose.project=$Project",
        '--label', 'com.docker.compose.volume=lan-tls', $volume) -Capture
    $null = Invoke-Config cert -Mounts @('-v', "$($files[0]):/cert:ro", '-v', "$($files[1]):/key:ro", '-v', "${volume}:/tls")
    'LAN certificate imported.'
}

function Get-RunningInventory {
    $running = @{}
    $rows = Invoke-LocalTool ($AllProfiles + @('ps', '--all', '--no-trunc', '--format', 'json')) -Capture
    foreach ($line in ($rows -split '\r?\n')) {
        if (!$line.Trim()) { continue }
        foreach ($row in (ConvertFrom-Json -InputObject $line)) {
            if ($row.State -in 'exited', 'created') { continue }
            # A broken tunnel must remain stoppable without relaxing checks for any other service.
            $restartingTunnel = $row.Service -ceq 'ingress' -and $row.State -ceq 'restarting'
            if ((!$restartingTunnel -and $row.State -cne 'running') -or $row.Project -cne $Project -or $row.ID -cnotmatch '^[0-9a-f]{64}$' -or
                $row.Service -cnotin 'web', 'worker', 'postgres', 'redis', 'ingress', 'lan-gateway' -or $running.ContainsKey($row.Service)) {
                throw 'Unexpected project state. Run status and inspect the affected containers.'
            }
            $running[$row.Service] = $row
        }
    }
    return $running
}

function Test-ApplicationReady($Running) {
    $required = @('web', 'worker', 'postgres', 'redis')
    if ($Lan) { $required += 'lan-gateway' }
    foreach ($service in $required) {
        if (!$Running.ContainsKey($service) -or $Running[$service].Health -cne 'healthy') { return $false }
    }
    return $true
}

function Invoke-Fence([Diagnostics.Process]$Session, [string]$Expected, [string]$Request = '') {
    if ($Request) { $Session.StandardInput.WriteLine($Request) }
    $line = $Session.StandardOutput.ReadLineAsync()
    if (!$line.Wait(90000)) { throw 'Safe-stop helper timed out.' }
    $reply = $line.GetAwaiter().GetResult()
    if ($reply -cmatch '^BLOCKED (.+)$') {
        $script:ExitStatus = 3
        throw "Active work: $($Matches[1]). Finish or stop it in the UI and retry."
    }
    if ($reply -cmatch '^(LOCK_LOST|ERROR [A-Z_]+)$') { throw "Safe stop failed: $reply" }
    if ($reply -cne $Expected) { throw "Safe-stop helper did not confirm $Expected." }
}

# Stop one exact container. Let an in-flight stop settle even if the lock was
# lost, to avoid racing that stop with a subsequent recovery.
function Invoke-FencedStop([Diagnostics.Process]$Session, $Row) {
    Invoke-Fence -Session $Session -Expected VERIFIED -Request VERIFY
    $id = $Row.ID
    $worker = $Row.Service -eq 'worker'
    $seconds = if ($worker) { '120' } else { '30' }
    $since = [DateTime]::UtcNow.ToString('o')
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $nextProbe = 10
    $stopper = Invoke-LocalProcess $Docker @('stop', '--timeout', $seconds, $id) -Capture
    try {
        while (!$stopper.WaitForExit(500)) {
            Invoke-Fence -Session $Session -Expected VERIFIED -Request VERIFY
            if (!$worker -or $clock.Elapsed.TotalSeconds -lt $nextProbe) { continue }
            $nextProbe = $clock.Elapsed.TotalSeconds + 2
            $logs = Invoke-LocalTool @('logs', '--since', $since, '--tail', '200', $id) -Capture
            $sigterm = $logs.LastIndexOf('[worker] SIGTERM received, closing workers', [StringComparison]::Ordinal)
            if ($sigterm -lt 0 -or $logs.Substring($sigterm) -cnotmatch '(?m)^\[worker\] shutdown pending disconnect after \d+ms\r?$') { continue }
            $identity = '{{.Id}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}'
            $instance = (Invoke-LocalTool @('inspect', '--format', $identity, $id) -Capture).Trim()
            if ($instance -cmatch "^$id $Project worker running ([0-9.]+)$") {
                $address = [ipaddress]::Parse($Matches[1])
                if ($address.AddressFamily -eq 'InterNetwork') { Invoke-Fence -Session $Session -Expected VERIFIED -Request "STOPPING_WORKER $address" }
            }
        }
        if ($stopper.ExitCode -ne 0) { throw "Failed to stop $($Row.Service)." }
    } finally {
        $stopper.WaitForExit()
        $stopper.Dispose()
    }
    Invoke-Fence -Session $Session -Expected VERIFIED -Request VERIFY
    $state = Invoke-LocalTool @('inspect', '--format', '{{json .State}}', $id) -Capture | ConvertFrom-Json
    if ($state.Status -cne 'exited' -or $state.OOMKilled -ne $false -or
        ($Row.Service -in 'web', 'worker' -and $state.ExitCode -notin 0, 143)) {
        throw "Unclean exit for $($Row.Service)."
    }
}

function Restore-Inventory($Rows) {
    $null = Invoke-LocalTool (@('start') + @($Rows.ID)) -Capture
    $deadline = [DateTime]::UtcNow.AddSeconds(240)
    do {
        $running = Get-RunningInventory
        $healthy = $true
        foreach ($row in $Rows) {
            $current = $running[$row.Service]
            if (!$current -or $current.ID -cne $row.ID -or
                ($current.State -cne 'running' -and $row.State -ceq 'running') -or
                ($row.Service -ne 'ingress' -and $current.Health -cne 'healthy')) {
                $healthy = $false
            }
        }
        if ($healthy) { return }
        Start-Sleep -Seconds 2
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Recovery incomplete. Database and Redis were not stopped. Run status.'
}

function Invoke-GuardedStop($Running) {
    if (!$Running.ContainsKey('postgres') -or !$Running.ContainsKey('redis')) {
        throw 'Both PostgreSQL and Redis must be running for a guarded stop.'
    }
    $stopped = @()
    $session = Invoke-LocalProcess $Docker ($Compose + $Helper + @('stop')) -Interact
    try {
        try {
            $session.StandardInput.NewLine = "`n"
            $session.StandardInput.AutoFlush = $true
            Invoke-Fence $session FENCE_READY
            foreach ($service in 'web', 'worker', 'lan-gateway', 'ingress') {
                if (!$Running.ContainsKey($service)) { continue }
                $stopped += $Running[$service]
                Invoke-FencedStop $session $Running[$service]
            }
            Invoke-Fence -Session $session -Expected RESCAN_OK -Request RELEASE_AND_RESCAN
            if (!$session.WaitForExit(15000) -or $session.ExitCode -ne 0) { throw 'Safe-stop helper failed to exit cleanly.' }
        } finally {
            try { $session.StandardInput.Close() } catch [IO.IOException] { Write-Verbose 'Helper already closed its input.' }
            if (!$session.WaitForExit(15000)) { $session.Kill($true) }
            $session.Dispose()
        }
        $after = Get-RunningInventory
        if ($after.Count -ne 2 -or !$after.ContainsKey('postgres') -or !$after.ContainsKey('redis') -or
            $after.postgres.ID -cne $Running.postgres.ID -or $after.redis.ID -cne $Running.redis.ID) {
            throw 'Container inventory changed during the stop.'
        }
    } catch {
        if ($stopped.Count) {
            [Console]::Error.WriteLine('Stop failed. Restoring the original services.')
            Restore-Inventory $stopped
        }
        throw
    }
}

function Test-WebhookRoute([long]$Since) {
    $mode = if ($Quick) { 'probe' } else { 'off' }
    $reply = (Invoke-LocalTool ($Compose + $Helper + @($mode, "$Since")) -Capture).Trim()
    if ($Quick -and $reply -cmatch '^PROBE_OK (https://[a-z0-9-]+\.trycloudflare\.com)$') {
        "UI: $($Settings.PUBLIC_BASE_URL). Webhook only: $($Matches[1]) (403 in browsers is expected)."
        'Confirm signed deliveries separately in Settings > Webhooks with a test VOD or Live job.'
    } elseif (!$Quick -and $reply -ceq 'OFF_OK') {
        'Polling enabled. Check existing provider registrations in Settings > Webhooks.'
    } else { throw 'Could not verify the webhook route.' }
}

function Invoke-IngressRemoval {
    Invoke-LocalTool ($AllProfiles + @('rm', '-s', '-f', 'ingress'))
    $left = Invoke-LocalTool ($AllProfiles + @('ps', '--all', '--quiet', 'ingress')) -Capture
    if ($left.Trim()) { throw 'The old tunnel was not removed.' }
}

function Invoke-ApplicationStartup {
    $services = @('web', 'worker')
    if ($Lan) { $services += 'lan-gateway' }
    if ($Quick) { $services += 'ingress' }
    else { Invoke-IngressRemoval }
    Invoke-LocalTool ($Compose + @('up', '-d', '--no-build', '--no-deps', '--force-recreate',
        '--wait', '--wait-timeout', '240') + $services)
    if (!(Test-ApplicationReady (Get-RunningInventory))) { throw 'Application services did not become healthy.' }
}

function Restore-WebhookSwitch([string[]]$Options) {
    Assert-LanAddress
    $backup = "$AppFile.local-cpu.recovery"
    Assert-PrivateFile $backup
    $candidate = Invoke-Config recover $Options
    Invoke-GuardedStop (Get-RunningInventory)
    Write-PrivateFile $AppFile $candidate -Replace
    Read-LocalConfig
    $before = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    Invoke-ApplicationStartup
    Test-WebhookRoute $before
    [IO.File]::Delete($backup)
    'Recovery verified.'
}

function Invoke-WebhookSwitch([string]$Mode, [switch]$Force) {
    $backup = "$AppFile.local-cpu.recovery"
    if (Test-Path -LiteralPath $backup) { throw 'Use webhook recover before switching again.' }
    Assert-LanAddress
    $running = Get-RunningInventory
    if (!(Test-ApplicationReady $running)) { throw 'Start the application and wait for healthy services before switching.' }
    if (($Mode -eq 'enable') -eq $Quick) {
        if (!$Quick) { Invoke-IngressRemoval }
        Test-WebhookRoute ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
        return
    }
    $candidate = Invoke-Config switch @($Mode)
    Write-PrivateFile $backup ([IO.File]::ReadAllText($AppFile, $Utf8))
    try {
        if ($Force) {
            [Console]::Error.WriteLine('Forced enable may interrupt work. Cloud jobs can keep running and billing.')
            Invoke-LocalTool ($AllProfiles + @('stop', 'web', 'worker'))
        } else { Invoke-GuardedStop $running }
    } catch {
        [IO.File]::Delete($backup)
        throw
    }
    $since = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    try {
        Write-PrivateFile $AppFile $candidate -Replace
        Read-LocalConfig
        Invoke-ApplicationStartup
        Test-WebhookRoute $since
    } catch {
        # A new job may have started while validating the public endpoint.
        # Never tear down that job to roll back a failed probe.
        $original = $_
        [Console]::Error.WriteLine('Switch failed. Trying to restore .env.local-cpu.recovery.')
        $current = Get-RunningInventory
        if ($current.ContainsKey('web') -or $current.ContainsKey('worker')) { Invoke-GuardedStop $current }
        Assert-PrivateFile $backup
        Write-PrivateFile $AppFile (Invoke-Config recover) -Replace
        Read-LocalConfig
        $before = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        Invoke-ApplicationStartup
        Test-WebhookRoute $before
        [IO.File]::Delete($backup)
        [Console]::Error.WriteLine('Original settings restored. Use polling if the network blocks Quick Tunnel.')
        throw $original
    }
    [IO.File]::Delete($backup)
}

function Invoke-Deployment([string[]]$Options) {
    Assert-LanAddress
    $running = Get-RunningInventory
    if ($running.ContainsKey('web') -or $running.ContainsKey('worker')) { throw 'Run down safely before replacing a running deployment.' }
    $images = 'build'
    if ($Options.Count -eq 1 -and $Options[0] -in '--build', '-Build') { $images = 'build' }
    elseif ($Options.Count -eq 2 -and $Options[0] -in '--prebuilt', '-Prebuilt' -and $Options[1] -ne 'build') {
        $images = $Options[1].Replace('\', '/')
    } elseif ($Options.Count) { throw 'Expected up [--build | --prebuilt output/verified-images.yml].' }
    if ($images -cne $Settings.LOCAL_CPU_IMAGES) {
        Write-PrivateFile $AppFile (Invoke-Config images @($images)) -Replace
        Read-LocalConfig
    }
    if ($images -ceq 'build') { Invoke-LocalTool ($Compose + @('build')) }
    else { Invoke-LocalTool ($Compose + @('pull', 'web', 'worker', 'migrate')) }
    $since = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    if (!$Quick) { Invoke-IngressRemoval }
    $started = $false
    try {
        Invoke-LocalTool ($Compose + @('up', '-d', '--wait', '--wait-timeout', '240', '--no-build'))
        $started = $true
        if ($Quick) { Test-WebhookRoute $since }
    } catch {
        if (!$Quick) { throw }
        if (!$started) {
            # A failed Compose wait is only a tunnel failure when the other
            # services are healthy and ingress is absent, exited or restarting.
            $after = Get-RunningInventory
            if (!(Test-ApplicationReady $after) -or ($after.ContainsKey('ingress') -and $after.ingress.State -ceq 'running')) { throw }
        }
        [Console]::Error.WriteLine('Quick Tunnel unavailable. Attempting a guarded switch to polling.')
        Invoke-WebhookSwitch disable
        throw 'Quick Tunnel unavailable. Polling is active.'
    }
    "Open $($Settings.PUBLIC_BASE_URL)/setup, then run setup-code."
}

function Invoke-LocalCpu([string]$Command, [string[]]$Options) {
    Initialize-Engine
    if ($Command -eq 'init') {
        Initialize-LocalConfig $Options
        try {
            Read-LocalConfig
            Assert-LanAddress
        } catch {
            [IO.File]::Delete($AppFile)
            [IO.File]::Delete($MigrationFile)
            throw
        }
        "Initialized $Project. UI: $($Settings.PUBLIC_BASE_URL). Keep both .env files private and backed up."
        if ($Lan) { 'Import a certificate with lan-cert import CERT KEY before up.' }
        return
    }
    Read-LocalConfig
    Invoke-LocalTool ($Compose + @('config', '--quiet'))
    switch ($Command) {
        'lan-cert' {
            if ($Options.Count -ne 3 -or $Options[0] -ne 'import') { throw 'Expected lan-cert import CERT KEY.' }
            Import-LanCertificate $Options[1] $Options[2]
        }
        'doctor' {
            Assert-LanAddress
            "Docker Compose $ComposeVersion. Project $Project. UI: $($Settings.PUBLIC_BASE_URL). CPU only. Webhook $($Settings.LOCAL_CPU_WEBHOOK)."
            Invoke-LocalTool ($Compose + @('ps', '--all'))
        }
        'up' { Invoke-Deployment $Options }
        'status' {
            "$Project. UI: $($Settings.PUBLIC_BASE_URL). CPU only. Webhook $($Settings.LOCAL_CPU_WEBHOOK)."
            Invoke-LocalTool ($AllProfiles + @('ps', '--all'))
            if ((Get-RunningInventory).ContainsKey('worker')) { Invoke-LocalTool ($Compose + $Helper + @('status')) }
        }
        'setup-code' {
            if (!(Get-RunningInventory).ContainsKey('web')) { throw 'Web is not running.' }
            $webLog = Invoke-LocalTool ($Compose + @('logs', '--no-color', '--no-log-prefix', '--since', '59m', 'web')) -Capture
            $codes = [regex]::Matches($webLog, '(?m)^\[auth\] setup-code: ([a-zA-Z0-9_-]+) \(valid 60 minutes; enter it at /setup\)\r?$')
            if (!$codes.Count) { throw "Open $($Settings.PUBLIC_BASE_URL)/setup first." }
            $codes[$codes.Count - 1].Groups[1].Value
        }
        'webhook' {
            if ($Options.Count -eq 1 -and $Options[0] -eq 'status') {
                Invoke-LocalTool ($Compose + $Helper + @('status'))
            } elseif ($Options.Count -eq 1 -and $Options[0] -eq 'recover') {
                Restore-WebhookSwitch @()
            } elseif ($Options.Count -eq 2 -and $Options[0] -eq 'recover' -and $Options[1] -ceq '--disable') {
                Restore-WebhookSwitch @('--disable')
            } elseif ($Options.Count -eq 1 -and $Options[0] -in 'enable', 'disable') {
                Invoke-WebhookSwitch $Options[0].ToLowerInvariant()
            } elseif ($Options.Count -eq 2 -and $Options[0] -eq 'enable' -and $Options[1] -in '--force', '-Force') {
                Invoke-WebhookSwitch enable -Force
            } else { throw 'Expected webhook enable [--force] | disable | status | recover [--disable].' }
        }
        'down' {
            if (!$Options.Count) {
                $running = Get-RunningInventory
                if ($running.Count) { Invoke-GuardedStop $running }
            } elseif ($Options.Count -eq 1 -and $Options[0] -in '--force', '-Force') {
                [Console]::Error.WriteLine('Forced stop. Cloud jobs can keep running and billing.')
            } else { throw 'Expected down [--force].' }
            Invoke-LocalTool ($AllProfiles + @('down'))
            'Stopped. Named volumes and settings retained.'
        }
    }
}

if (!$args.Count -or $args[0] -in 'help', '--help', '-Help', '-h') { Show-Usage; exit 0 }
if ($args[0] -notin 'init', 'up', 'doctor', 'setup-code', 'status', 'lan-cert', 'webhook', 'down' -or
    ($args[0] -in 'doctor', 'setup-code', 'status' -and $args.Count -gt 1)) {
    Show-Usage
    exit 2
}
try {
    Assert-ProjectPath $Platform $Root
    # Shared with the Bash wrapper. Never remove another process's lock.
    try {
        if ($IsWindows) {
            # Directory.CreateDirectory can succeed on an existing path. NTFS
            # does not replace an existing directory on Move.
            $tempLock = "$CommandLock.$([Guid]::NewGuid().ToString('N'))"
            $null = [IO.Directory]::CreateDirectory($tempLock)
            try { [IO.Directory]::Move($tempLock, $CommandLock) }
            catch { [IO.Directory]::Delete($tempLock); throw }
        } else {
            Invoke-LocalTool @($CommandLock) -File '/bin/mkdir'
        }
    }
    catch { throw 'Cannot acquire .env.local-cpu.lock. Check for another operation or an interrupted command.' }
    try { Invoke-LocalCpu $args[0] @($args | Select-Object -Skip 1) }
    finally { [IO.Directory]::Delete($CommandLock) }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit $ExitStatus
}
