/** Generate the exact UI commands on the existing Linux runner. The Windows
 * runner uses two built-in shells and pinned FFmpeg, no Node or live account. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Signal,
	type Target,
	testSendCommand,
} from "../src/app/live/[id]/test-send-commands";

const output = process.argv[2];
if (!output) throw new Error("Pass a fresh output directory");
const signal: Signal = {
	width: 320,
	height: 180,
	fps: 30,
	videoKbps: 2500,
	pattern: "testsrc2",
	seconds: 120,
};
const ip = "127.0.0.1";
const cases = {
	rtmp: { kind: "rtmp", ip, app: "live" },
	srt: { kind: "srt", ip, port: 2088, latencyMs: 200, encryption: "none" },
	encrypted: {
		kind: "srt",
		ip,
		port: 2089,
		latencyMs: 400,
		encryption: "aes128",
	},
} satisfies Record<string, Target>;

const loopback = String.raw`
# Start exactly one pinned executable. All arguments are fixed, nonempty
# ASCII tokens without spaces or quotes, including the synthetic inputs.
# ProcessStartInfo.ArgumentList is unavailable in Windows PowerShell 5.1.
function Start-MediaTool([string]$exe, [string[]]$tokens) {
    if ($tokens -match '[\s"]' -or $tokens -contains '') { throw 'Unexpected token' }
    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo.FileName = Join-Path $env:LIVE_SENDER_BIN $exe
    $proc.StartInfo.Arguments = $tokens -join ' '
    $proc.StartInfo.UseShellExecute = $false
    $proc.StartInfo.RedirectStandardInput = $true
    $proc.StartInfo.RedirectStandardOutput = $true
    $proc.StartInfo.RedirectStandardError = $true
    if (-not $proc.Start()) { throw "Cannot start $exe" }
    # Drain FFmpeg diagnostics without printing target URLs.
    [void]$proc.StandardError.ReadToEndAsync()
    return $proc
}

function Test-Loopback([string]$scenario, [string[]]$tokens) {
    # Only called after an exact match with the independent native argv.
    $rtmp = $scenario -eq 'rtmp'
    $url = $tokens[-1]
    $port = if ($rtmp) { 1935 } else { ([uri]$url).Port }
    $net = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
    function Test-Listening {
        $endpoints = if ($rtmp) { $net.GetActiveTcpListeners() } else { $net.GetActiveUdpListeners() }
        foreach ($endpoint in $endpoints) {
            if ($endpoint.Port -eq $port -and $endpoint.Address.ToString() -eq '127.0.0.1') { return $true }
        }
        return $false
    }
    if (Test-Listening) { throw "Loopback port $port is busy" }
    $probe = @('-v','quiet','-of','json','-count_frames','-show_entries',
        'format=format_name:stream=codec_name,width,height,sample_rate,channels,nb_read_frames',
        '-analyzeduration','500000','-probesize','1048576')
    if ($rtmp) { $probe += @('-listen','1','-timeout','10') }
    $probe += @('-i',$url.Replace('mode=caller','mode=listener'))
    $rx = $tx = $null
    try {
        $rx = Start-MediaTool 'ffprobe.exe' $probe
        $json = $rx.StandardOutput.ReadToEndAsync()
        $timer = [System.Diagnostics.Stopwatch]::StartNew()
        while (-not (Test-Listening)) {
            if ($rx.HasExited -or $timer.ElapsedMilliseconds -gt 10000) { throw "$scenario listener failed" }
            Start-Sleep -Milliseconds 100
        }
        $tx = Start-MediaTool 'ffmpeg.exe' $tokens
        [void]$tx.StandardOutput.ReadToEndAsync()
        # Keep the sender's -t 120 unchanged. Exercise its normal quit path.
        if ($tx.WaitForExit(5000)) { throw "$scenario sender ended early" }
        $tx.StandardInput.BaseStream.WriteByte([byte][char]'q')
        $tx.StandardInput.BaseStream.Flush()
        if (-not $tx.WaitForExit(10000) -or $tx.ExitCode -ne 0) { throw "$scenario sender failed" }
        if (-not $rx.WaitForExit(10000) -or $rx.ExitCode -ne 0) { throw "$scenario receiver failed" }
        $report = ConvertFrom-Json -InputObject $json.Result
        $video = @($report.streams | Where-Object { $_.codec_name -eq 'h264' })
        $audio = @($report.streams | Where-Object { $_.codec_name -eq 'aac' })
        if ($report.format.format_name -ne $tokens[-2] -or $report.streams.Count -ne 2 -or
            $video.Count -ne 1 -or $video[0].width -ne 320 -or $video[0].height -ne 180 -or
            $audio.Count -ne 1 -or $audio[0].sample_rate -ne '48000' -or $audio[0].channels -ne 2 -or
            [int]$video[0].nb_read_frames -lt 30 -or [int]$audio[0].nb_read_frames -lt 30) {
            throw "$scenario failed media checks"
        }
        Write-Host "$scenario loopback $($report.format.format_name) decoded $($video[0].nb_read_frames) H.264 / $($audio[0].nb_read_frames) AAC frames"
    } finally {
        foreach ($proc in @($tx,$rx)) {
            if ($null -eq $proc) { continue }
            if (-not $proc.HasExited) { $proc.Kill(); [void]$proc.WaitForExit(5000) }
            $proc.Dispose()
        }
    }
}`;

function script(shell: "powershell" | "powershell71") {
	const windows = shell === "powershell";
	const generated = Object.entries(cases)
		.map(([name, target]) => {
			const help = testSendCommand(target, signal, shell);
			if (help.state !== "ready")
				throw new Error(`Unavailable sender for ${name}`);
			const command =
				help.needs === "none" ? help.ffmpegTemplate : help.terminalCommand;
			if (!command?.includes(ip) || /[^\n\x20-\x7e]/.test(command))
				throw new Error(`Expected an ASCII loopback command for ${name}`);
			// No evaluation of strings or rewriting the generated command. Only
			// Read-Host and ffmpeg are shadowed, inside this test script.
			return `'${name}' {\n${command}\n}`;
		})
		.join("\n");
	return `
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$legacy = ${windows ? "$true" : "$false"}
if ($legacy) {
    if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'Expected Windows PowerShell 5.1' }
    # Only Windows PowerShell 5.1's Add-Type supports ConsoleApplication.
    # The PowerShell 7 check runs second and uses the same executable.
    Add-Type -OutputAssembly (Join-Path $PSScriptRoot 'ffmpeg.exe') -OutputType ConsoleApplication -TypeDefinition @'
public static class ArgumentRecorder {
    public static void Main(string[] args) {
        System.Console.WriteLine("ffmpeg");
        foreach (string arg in args) System.Console.WriteLine(arg);
    }
}
'@
} elseif ($PSVersionTable.PSVersion.Major -lt 7 -or ($PSVersionTable.PSVersion.Major -eq 7 -and $PSVersionTable.PSVersion.Minor -lt 1)) { throw 'Expected PowerShell 7.1 or later' }

function Read-Host([string]$Prompt, [switch]$AsSecureString, [switch]$MaskInput) {
    $script:prompts++
    if ($AsSecureString.IsPresent -ne $legacy -or $MaskInput.IsPresent -eq $legacy) { throw 'Wrong masking mode' }
    if ($Prompt -cne $script:expectedPrompt) { throw 'Wrong prompt' }
    if ($script:interrupt) { throw [OperationCanceledException]::new('Synthetic cancellation') }
    if ($MaskInput) { return $script:sample }
    $script:issued = [System.Security.SecureString]::new()
    foreach ($letter in $script:sample.ToCharArray()) { $script:issued.AppendChar($letter) }
    return $script:issued
}

# A PowerShell function would bind options like -c:v as PowerShell
# parameters. Exercise the shell's native argv handling with a local recorder.
$env:PATH = $PSScriptRoot
$sender = Get-Command ffmpeg
if ($sender.CommandType -ne 'Application' -or $sender.Path -ne (Join-Path $PSScriptRoot 'ffmpeg.exe') -or (Get-Command Read-Host).CommandType -ne 'Function') { throw 'Missing test doubles' }

function Invoke-Generated([string]$scenario) {
    switch ($scenario) {
${generated}
        default { throw 'Unexpected test case' }
    }
}

${loopback}

# Independent expected argv. A split at &, a literal quote or an extra
# argument must fail even if the bytes of the script otherwise look correct.
$prefix = '-hide_banner -re -f lavfi -i testsrc2=size=320x180:rate=30 -re -f lavfi -i sine=frequency=1000:sample_rate=48000 -map 0:v:0 -map 1:a:0 -t 120 -c:v libx264 -preset veryfast -tune zerolatency -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 -b:v 2500k -c:a aac -b:a 128k -ar 48000 -ac 2 -f'.Split(' ')
function Test-Case([string]$scenario, [string]$entry, [string]$expected, [bool]$cancel = $false) {
    $script:sample = $entry
    $script:interrupt = $cancel
    $script:issued = $null
    $script:prompts = 0
    $received = @()
    $script:expectedPrompt = if ($scenario -eq 'encrypted') { 'SRT passphrase' } else { 'Stream key' }
    $interrupted = $false
    try { Invoke-Generated $scenario | ForEach-Object { $received += $_ } }
    catch [OperationCanceledException] { $interrupted = $true }
    if ($interrupted -ne $cancel) { throw 'Cancellation was swallowed' }
    if ($script:prompts -ne [int]($scenario -ne 'srt')) { throw 'Wrong prompt count' }
    if ($null -ne $script:issued) {
        $disposed = $false
        try { $script:issued.AppendChar([char]65) }
        catch { $disposed = $_.Exception.GetBaseException() -is [ObjectDisposedException] }
        if (-not $disposed) { throw 'Secure input was retained' }
    }
    if (-not $expected) {
        if ($received.Count -ne 0) { throw 'Rejected or interrupted input reached the sender' }
        return
    }
    $muxer = if ($scenario -eq 'rtmp') { 'flv' } else { 'mpegts' }
    $wanted = @('ffmpeg') + $prefix + @($muxer,$expected)
    if ($received.Count -ne $wanted.Count) { throw "Expected $($wanted.Count) command tokens for $scenario, got $($received.Count)" }
    for ($i = 0; $i -lt $wanted.Count; $i++) {
        if ($received[$i] -cne $wanted[$i]) { throw "Argument boundary mismatch for $scenario at index $i" }
    }
    Test-Loopback $scenario ($received[1..($received.Count - 1)])
}

Test-Case 'rtmp' 'Trial.Only_A-123' 'rtmp://127.0.0.1/live/Trial.Only_A-123'
Test-Case 'srt' '' 'srt://127.0.0.1:2088?mode=caller&latency=200000'
Test-Case 'encrypted' 'Trial.Only_A-123' 'srt://127.0.0.1:2089?mode=caller&latency=400000&passphrase=Trial.Only_A-123&pbkeylen=16'
foreach ($scenario in @('rtmp','encrypted')) {
    Test-Case $scenario 'Trial.Only_A-123' '' $true
    foreach ($bad in @('','.','..','two words','<STREAM_KEY>','<PASSPHRASE>',('line' + [char]10 + 'two'))) {
        Test-Case $scenario $bad ''
    }
}
Write-Host "PowerShell $($PSVersionTable.PSVersion) passed all 19 local sender cases"
`;
}

mkdirSync(output);
for (const shell of ["powershell", "powershell71"] as const)
	writeFileSync(join(output, `${shell}.ps1`), script(shell), { flag: "wx" });
