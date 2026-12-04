import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ProviderError } from '../src/core/errors.ts';
import {
  createAntigravityProvider,
  discoverAntigravityServers,
  DISCOVERY_OUTCOMES,
  inspectLinuxProcess,
  parseAntigravitySummary,
  parseAntigravityUserStatus,
  parseLinuxListeningPorts,
  parseLinuxProcessList,
  parseListeningPorts,
  parseMacProcessList,
  requestLocalJson,
  type LanguageServer,
  type LinuxProcessInfo,
  type LocalRequestOptions
} from '../src/providers/antigravity.ts';
import { readClaudeKeychain, resolveClaudeKeychainService } from '../src/providers/claude-keychain.ts';
import { runProcess, windowsPowerShell, type RunOptions, type RunProcess } from '../src/providers/common.ts';
import { account, windowsOf } from './helpers/fixtures.ts';

const DISCOVERY_SCRIPT = path.join(import.meta.dirname, '../src/launchers/discover-antigravity.ps1');
const antigravityAccount = account({ id: 'antigravity:current', providerId: 'antigravity' });
const languageServer = (csrfToken = 'fixture'): LanguageServer => ({ pid: 42, csrfToken, ports: [3333] });

interface FakeResponse extends EventEmitter {
  statusCode: number;
  headers: Record<string, string>;
  destroy(): void;
  resume(): void;
}

function fakeResponse(
  statusCode: number,
  headers: Record<string, string> = {},
  hooks: Partial<Pick<FakeResponse, 'destroy' | 'resume'>> = {}
): FakeResponse {
  return Object.assign(new EventEmitter(), { statusCode, headers, destroy: () => undefined, resume: () => undefined, ...hooks });
}

// An https.request stand-in: `end` receives the request body and the response callback.
function fakeRequest(
  end: (body: string, respond: (response: FakeResponse) => void, options: https.RequestOptions) => void,
  destroy: () => void = () => undefined
): NonNullable<LocalRequestOptions['request']> {
  return (options, onResponse) => {
    const request = Object.assign(new EventEmitter(), {
      destroy,
      end: (body: string) => {
        end(
          body,
          response => {
            onResponse(response as unknown as IncomingMessage);
          },
          options
        );
      }
    });
    return request as unknown as ClientRequest;
  };
}

test('raw Antigravity summary preserves direct/nested/oneof and unknown fractions', () => {
  const result = parseAntigravitySummary({
    response: {
      groups: [
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: 'claude-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-10-23T09:50:40Z' },
            { bucketId: 'claude-session', window: '5h', remaining: { remainingFraction: 0.25 }, resetTime: null },
            { bucketId: 'unknown', remaining: { case: 'remainingFraction', value: 0 }, disabled: true },
            { bucketId: 'missing', remaining: { case: 'unknown', value: 1 } }
          ]
        }
      ]
    },
    userStatus: { email: 'private-fixture@example.invalid' }
  });
  const [, session, disabled, missing] = result.windows;
  assert.deepEqual(
    result.windows.map(w => w.remainingPercent),
    [100, 25, 0, null]
  );
  assert.deepEqual([session?.labelKey, session?.labelParams], ['labelNHours', { n: 5 }]);
  assert.equal(disabled?.active, false);
  assert.equal(missing?.resetsAt, null);
  assert.equal(result.email, 'private-fixture@example.invalid', 'identity is reported beside the windows');
  assert.equal(JSON.stringify(result.windows).includes('private-fixture'), false, 'and never inside them');
  assert.throws(() => parseAntigravitySummary({ code: 16, response: { groups: [] } }), /auth_rejected/);
});

test('model quota fallback emits only actual model windows', () => {
  const value = parseAntigravityUserStatus({
    userStatus: {
      email: 'private',
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Claude',
            modelOrAlias: { model: 'claude-model' },
            quotaInfo: { remainingFraction: 0.2, resetTime: '2026-10-16T14:50:40Z' }
          },
          { label: 'Unmeasured', quotaInfo: { resetTime: null } },
          { label: 'No quota' }
        ]
      }
    }
  });
  assert.deepEqual(
    value.windows.map(w => w.remainingPercent),
    [20, null]
  );
  assert.equal(JSON.stringify(value).includes('Gemini'), false);
});

test('Antigravity group/bucket IDs survive reordering without misattributing retained quota', () => {
  const claude = {
    id: 'claude-gpt',
    displayName: 'Claude and GPT models',
    buckets: [
      { bucketId: 'session', window: '5h', remainingFraction: 0.2 },
      { bucketId: 'weekly', window: 'weekly', remainingFraction: 0.8 }
    ]
  };
  const gemini = { displayName: 'Gemini Models', buckets: [{ bucketId: 'session', window: '5h', remainingFraction: 0.9 }] };
  const first = parseAntigravitySummary({ groups: [claude, gemini] }).windows;
  const second = parseAntigravitySummary({ groups: [gemini, { ...claude, buckets: [...claude.buckets].reverse() }] }).windows;
  const byId = (windows: typeof first) =>
    Object.fromEntries(windows.map(w => [w.id, { scope: w.scope, label: w.label, remaining: w.remainingPercent }]));
  assert.deepEqual(byId(first), byId(second));
  assert.equal(new Set(first.map(w => w.id)).size, 3);
});

test('Antigravity model IDs survive order changes and use source identity over label', () => {
  const models = [
    { label: 'Claude', modelOrAlias: { model: 'claude-source' }, quotaInfo: { remainingFraction: 0.4 } },
    { label: 'Gemini', modelOrAlias: { model: 'gemini-source' }, quotaInfo: { remainingFraction: 0.8 } }
  ];
  const ids = (configs: typeof models): string[] =>
    parseAntigravityUserStatus({ clientModelConfigs: configs })
      .windows.map(w => w.id)
      .sort();
  assert.deepEqual(ids(models), ids([...models].reverse().map(m => ({ ...m, label: `${m.label} updated` }))));
});

test('Antigravity source success codes accept case-insensitive ok and success', () => {
  for (const code of [0, '0', 'ok', 'OK', 'success', 'SUCCESS']) {
    const result = parseAntigravitySummary({
      code,
      groups: [{ displayName: 'Actual group', buckets: [{ bucketId: 'actual', remainingFraction: 0.5 }] }]
    });
    assert.equal(result.windows[0]?.remainingPercent, 50);
  }
});

test('Windows discovery invokes built-in Windows PowerShell with only static script argv', async () => {
  const calls: { binary: string; args: readonly string[] }[] = [];
  const servers = await discoverAntigravityServers({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    runProcess: (binary, args) => {
      calls.push({ binary, args });
      return Promise.resolve(JSON.stringify({ outcome: 'success', servers: [{ pid: 42, csrfToken: 'fixture-csrf', ports: [3333] }] }));
    }
  });
  const [call] = calls;
  assert.ok(call);
  assert.match(call.binary, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
  assert.equal(call.args.includes('-LaunchApp'), false);
  assert.equal(call.args.includes('-Command'), false);
  assert.match(call.args.at(-1) ?? '', /discover-antigravity\.ps1$/);
  assert.deepEqual(servers, [{ pid: 42, csrfToken: 'fixture-csrf', ports: [3333] }]);
});

test('Windows discovery script is read-only and limits output to internal server descriptors', async () => {
  const source = await fs.readFile(DISCOVERY_SCRIPT, 'utf8');
  for (const required of [
    /Get-CimInstance/,
    /GetExtendedTcpTable/,
    /OpenProcessToken/,
    /GetTokenInformation/,
    /QueryFullProcessImageName/,
    /ExecutablePath/,
    /WindowsIdentity\]::GetCurrent\(\)/,
    /127\.0\.0\.1/,
    /0\.0\.0\.0/
  ])
    assert.match(source, required);
  assert.doesNotMatch(source, /Start-Process|Stop-Process|Invoke-Expression|Set-Content|Write-Host|HttpClient|Invoke-WebRequest/i);
});

test('Windows discovery rejects a foreign-user fixture before reading its ports', { skip: process.platform !== 'win32' }, async () => {
  const scriptPath = DISCOVERY_SCRIPT.replaceAll("'", "''");
  const harness = [
    '$global:fixtureSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    "$global:fixtureExe = Join-Path $env:LOCALAPPDATA 'Programs\\Antigravity\\resources\\bin\\language_server.exe'",
    `Add-Type -Language CSharp -TypeDefinition @"
using System.Collections.Generic;
namespace VibeUsage {
  public sealed class ProcessInfoSnapshot { public string OwnerSid; public string ImagePath; public long CreationFileTime; }
  public static class AntigravityProcProbe {
    public static List<int> PortsRead = new List<int>();
    public static string CurrentSid;
    public static string FixtureExe;
    public static ProcessInfoSnapshot InspectProcess(int pid) {
      return new ProcessInfoSnapshot { OwnerSid = pid == 200 ? CurrentSid : "S-1-0-0", ImagePath = FixtureExe, CreationFileTime = 12345 };
    }
    public static int[] GetLoopbackPortsForPid(int pid) {
      PortsRead.Add(pid);
      return pid == 100 ? new int[] { 9999 } : new int[] { 3333, 8888 };
    }
  }
}
"@`,
    '[VibeUsage.AntigravityProcProbe]::CurrentSid = $global:fixtureSid',
    '[VibeUsage.AntigravityProcProbe]::FixtureExe = $global:fixtureExe',
    "function Get-CimInstance { param($ClassName, $Filter) @( [pscustomobject]@{ ProcessId=100; ExecutablePath=$global:fixtureExe; CreationDate='fixture'; CommandLine='server --csrf_token=fixture-foreign' }, [pscustomobject]@{ ProcessId=200; ExecutablePath=$global:fixtureExe; CreationDate='fixture'; CommandLine='server --csrf_token=fixture-current' }) }",
    `. '${scriptPath}'`,
    '[pscustomobject]@{ portsRead=@([VibeUsage.AntigravityProcProbe]::PortsRead.ToArray()) } | ConvertTo-Json -Compress'
  ].join('\n');
  const output = await runProcess(windowsPowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', harness], {
    timeoutMs: 8000
  });
  const [discovery, reads] = output
    .trim()
    .split(/\r?\n/)
    .map(line => JSON.parse(line) as { servers?: { pid: number; ports: number[] }[]; portsRead?: number[] });
  assert.deepEqual(
    discovery?.servers?.map(s => s.pid),
    [200]
  );
  assert.deepEqual(reads?.portsRead, [200]);
  assert.deepEqual(discovery.servers[0]?.ports, [3333, 8888]);
});

test('Windows discovery accepts only the hub process of the user-profile agy.exe', { skip: process.platform !== 'win32' }, async () => {
  const scriptPath = DISCOVERY_SCRIPT.replaceAll("'", "''");
  const harness = [
    '$global:fixtureSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    "$global:agy = Join-Path $env:USERPROFILE '.gemini\\bin\\agy.exe'",
    `Add-Type -Language CSharp -TypeDefinition @"
namespace VibeUsage {
  public sealed class ProcessInfoSnapshot { public string OwnerSid; public string ImagePath; public long CreationFileTime; }
  public static class AntigravityProcProbe {
    public static string CurrentSid;
    public static string AgyPath;
    public static ProcessInfoSnapshot InspectProcess(int pid) {
      return new ProcessInfoSnapshot { OwnerSid = CurrentSid, ImagePath = AgyPath + ".12345.old", CreationFileTime = 99999 };
    }
    public static int[] GetLoopbackPortsForPid(int pid) { return new int[] { 5000 + pid }; }
  }
}
"@`,
    '[VibeUsage.AntigravityProcProbe]::CurrentSid = $global:fixtureSid',
    '[VibeUsage.AntigravityProcProbe]::AgyPath = $global:agy',
    "function Get-CimInstance { param($ClassName, $Filter) @( [pscustomobject]@{ ProcessId=1; ExecutablePath=$global:agy; CreationDate='f'; CommandLine='agy.exe --hub --csrf_token=hub-token' }, [pscustomobject]@{ ProcessId=2; ExecutablePath=$global:agy; CreationDate='f'; CommandLine='agy.exe chat --csrf_token=no-hub' }, [pscustomobject]@{ ProcessId=3; ExecutablePath='C:\\Temp\\agy.exe'; CreationDate='f'; CommandLine='agy.exe --hub --csrf_token=other-path' }) }",
    `. '${scriptPath}'`
  ].join('\n');
  const output = await runProcess(windowsPowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', harness], {
    timeoutMs: 8000
  });
  const discovery = JSON.parse(output.trim().split(/\r?\n/).at(-1) ?? '{}') as {
    outcome?: string;
    servers?: { pid: number; ports: number[] }[];
  };
  assert.equal(discovery.outcome, 'success');
  assert.deepEqual(
    discovery.servers?.map(server => server.pid),
    [1]
  );
  const [hub] = discovery.servers ?? [];
  assert.deepEqual(hub?.ports, [5001]);
});

test(
  'Windows discovery reads a tokenless hub capability only from its own PID- and port-matching descriptor',
  { skip: process.platform !== 'win32' },
  async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vibe-hub-'));
    try {
      const daemon = path.join(home, '.gemini', 'antigravity', 'daemon');
      await fs.mkdir(daemon, { recursive: true });
      const write = (name: string, body: object) => fs.writeFile(path.join(daemon, name), JSON.stringify(body));
      await write('hub_5001.json', { pid: 1, httpPort: 5001, httpsPort: 5005, csrfToken: 'descriptor-token' });
      // Another PID's file, and a file whose ports this PID does not listen on, must never be used.
      await write('hub_5002.json', { pid: 2, httpPort: 5002, httpsPort: 5006, csrfToken: 'foreign-pid' });
      await write('hub_9999.json', { pid: 3, httpPort: 9999, httpsPort: 9998, csrfToken: 'foreign-port' });
      const scriptPath = DISCOVERY_SCRIPT.replaceAll("'", "''");
      const harness = [
        `$env:USERPROFILE = '${home.replaceAll("'", "''")}'`,
        '$global:fixtureSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
        "$global:agy = Join-Path $env:USERPROFILE '.gemini\\bin\\agy.exe'",
        `Add-Type -Language CSharp -TypeDefinition @"
namespace VibeUsage {
  public sealed class ProcessInfoSnapshot { public string OwnerSid; public string ImagePath; public long CreationFileTime; }
  public static class AntigravityProcProbe {
    public static string CurrentSid;
    public static string AgyPath;
    public static ProcessInfoSnapshot InspectProcess(int pid) {
      return new ProcessInfoSnapshot { OwnerSid = CurrentSid, ImagePath = AgyPath, CreationFileTime = 99999 };
    }
    public static int[] GetLoopbackPortsForPid(int pid) { return pid == 3 ? new int[] { 7000 } : new int[] { 5000 + pid }; }
  }
}
"@`,
        '[VibeUsage.AntigravityProcProbe]::CurrentSid = $global:fixtureSid',
        '[VibeUsage.AntigravityProcProbe]::AgyPath = $global:agy',
        "function Get-CimInstance { param($ClassName, $Filter) @( [pscustomobject]@{ ProcessId=1; ExecutablePath=$global:agy; CreationDate='f'; CommandLine='agy.exe --hub --hub-port=5001' }, [pscustomobject]@{ ProcessId=3; ExecutablePath=$global:agy; CreationDate='f'; CommandLine='agy.exe --hub --hub-port=7000' }, [pscustomobject]@{ ProcessId=4; ExecutablePath=$global:agy; CreationDate='f'; CommandLine='agy.exe --hub --hub-port=5004' }) }",
        `. '${scriptPath}'`
      ].join('\n');
      const output = await runProcess(windowsPowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', harness], {
        timeoutMs: 15000
      });
      const discovery = JSON.parse(output.trim().split(/\r?\n/).at(-1) ?? '{}') as {
        servers?: { pid: number; csrfToken: string; ports: number[] }[];
      };
      assert.deepEqual(discovery.servers, [{ pid: 1, csrfToken: 'descriptor-token', ports: [5001] }]);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  }
);

test('macOS process discovery rejects unrelated servers and binds lsof to the PID', async () => {
  const calls: { binary: string; args: readonly string[] }[] = [];
  const servers = await discoverAntigravityServers({
    platform: 'darwin',
    currentUid: 501,
    runProcess: (binary, args) => {
      calls.push({ binary, args });
      if (binary === '/bin/ps')
        return Promise.resolve(
          [
            '11 501 /Applications/Other.app/Contents/bin/language_server --csrf_token=wrong',
            '21 502 /Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm --csrf_token=foreign-user',
            '22 501 /Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm --csrf_token=fixture-csrf',
            '23 501 /Applications/Antigravity IDE.app/Contents/Resources/extensions/antigravity/bin/language_server_macos --app_data_dir antigravity-ide'
          ].join('\n')
        );
      if (binary === '/usr/sbin/lsof') {
        assert.equal(args.at(-1), '22');
        assert.equal(args.includes('-i4TCP'), true);
        return Promise.resolve(
          'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nlanguage 22 owner 8u IPv4 0t0 TCP 127.0.0.1:4444 (LISTEN)\nlanguage 22 owner 9u IPv6 0t0 TCP [::1]:5555 (LISTEN)\nlanguage 22 owner 10u IPv4 0t0 TCP 192.168.1.10:6666 (LISTEN)\nlanguage 22 owner 11u IPv4 0t0 TCP 127.0.0.2:7777 (LISTEN)'
        );
      }
      return Promise.reject(new Error('unexpected_process'));
    }
  });
  assert.deepEqual(
    servers.map(s => s.ports),
    [[4444]]
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.args.includes('pid=,uid=,command='), true);
});

test('macOS listening-port parser binds exact IPv4 loopback or wildcard and excludes foreign PID', () => {
  const output = [
    'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME',
    'language 22 owner 8u IPv4 0t0 TCP 127.0.0.1:3333 (LISTEN)',
    'language 22 owner 9u IPv4 0t0 TCP *:4444 (LISTEN)',
    'language 22 owner 10u IPv4 0t0 TCP 0.0.0.0:5555 (LISTEN)',
    'language 22 owner 11u IPv4 0t0 TCP 192.168.1.10:6666 (LISTEN)',
    'language 22 owner 12u IPv4 0t0 TCP 127.0.0.2:7777 (LISTEN)',
    'language 22 owner 13u IPv6 0t0 TCP [::1]:8888 (LISTEN)',
    'language 22 owner 14u IPv6 0t0 TCP *:8889 (LISTEN)',
    'language 21 foreign 8u IPv4 0t0 TCP 127.0.0.1:9999 (LISTEN)'
  ].join('\n');
  assert.deepEqual(parseListeningPorts(output, 22), [3333, 4444, 5555]);
  assert.deepEqual(parseListeningPorts(output, undefined), []);
});

test('macOS process parser fails closed for a missing or foreign UID even with a valid app path', () => {
  const command = '/Applications/Antigravity.app/Contents/bin/language_server --csrf_token=fixture';
  assert.deepEqual(parseMacProcessList(`22 502 ${command}`, 501), []);
  assert.deepEqual(parseMacProcessList(`22 ${command}`, 501), []);
  assert.deepEqual(parseMacProcessList(`22 501 ${command}`, undefined), []);
  assert.equal(parseMacProcessList(`22 501 ${command}`, 501).length, 1);
});

test('Linux process and socket parsers enforce UID, executable shape, loopback address and PID ownership', () => {
  const psOutput = [
    '11 1001 /home/me/.gemini/bin/agy --hub --hub-port=40263',
    '12 1000 /home/me/.gemini/bin/agy --hub --hub-port=40263 --app_data_dir=antigravity',
    '13 1000 /home/me/.gemini/bin/agy chat --model=gemini',
    '14 1000 /home/me/.local/opt/antigravity-ide/bin/language_server_linux --csrf_token=ls-token',
    '15 1000 /opt/other/bin/language_server --csrf_token=unrelated',
    '16 1000 /home/me/.gemini/bin/agy --hub --csrf_token="bad token with space"'
  ].join('\n');
  assert.deepEqual(parseLinuxProcessList(psOutput, 1000), [
    { pid: 12, kind: 'agy' },
    { pid: 14, kind: 'language_server', csrfToken: 'ls-token' }
  ]);
  assert.deepEqual(parseLinuxProcessList(psOutput, undefined), []);

  const ssOutput = [
    'LISTEN 0 4096 127.0.0.1:40301 0.0.0.0:* users:(("agy",pid=12,fd=11))',
    'LISTEN 0 4096 0.0.0.0:40263 0.0.0.0:* users:(("other",pid=99,fd=4),("agy",pid=12,fd=13))',
    'LISTEN 0 4096 *:40500 0.0.0.0:* users:(("agy",pid=12,fd=14))',
    'LISTEN 0 4096 192.168.1.10:40600 0.0.0.0:* users:(("agy",pid=12,fd=15))',
    'LISTEN 0 4096 127.0.0.2:40700 0.0.0.0:* users:(("agy",pid=12,fd=16))',
    'LISTEN 0 4096 [::1]:40800 [::]:* users:(("agy",pid=12,fd=17))',
    'LISTEN 0 4096 127.0.0.1:40900 0.0.0.0:* users:(("agy",pid=120,fd=18))'
  ].join('\n');
  assert.deepEqual(parseLinuxListeningPorts(ssOutput, 12), [40263, 40301, 40500]);
  assert.deepEqual(parseLinuxListeningPorts(ssOutput, undefined), []);
});

test(
  'Linux discovery verifies /proc exe and startTime, binds ss ports and reads PID/port-matching hub descriptors',
  { skip: process.platform === 'win32' && 'POSIX paths and symlinks' },
  async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vibe-linux-hub-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const uid = process.geteuid?.() ?? 1000;
    const daemon = path.join(home, '.gemini', 'antigravity', 'daemon');
    await fs.mkdir(daemon, { recursive: true });
    const write = (name: string, body: unknown) => fs.writeFile(path.join(daemon, name), JSON.stringify(body));
    await write('hub_40263.json', { pid: 101, httpPort: 40263, httpsPort: 40301, csrfToken: 'hub-descriptor-token' });
    await write('hub_foreign_pid.json', { pid: 999, httpPort: 40263, httpsPort: 40301, csrfToken: 'wrong-pid' });
    await write('hub_foreign_port.json', { pid: 102, httpPort: 59999, httpsPort: 59998, csrfToken: 'wrong-port' });
    await fs.writeFile(path.join(daemon, 'hub_broken.json'), '{not-json');
    const outside = path.join(home, 'outside.json');
    await fs.writeFile(outside, JSON.stringify({ pid: 102, httpPort: 40400, httpsPort: 40401, csrfToken: 'symlink-secret' }));
    await fs.symlink(outside, path.join(daemon, 'hub_symlink.json'));

    const agyExe = path.posix.join(home, '.gemini/bin/agy');
    const lsExe = path.posix.join(home, '.local/opt/antigravity-ide/bin/language_server_linux');
    let recycledCalls = 0;
    const infoByPid: Record<number, () => LinuxProcessInfo | null> = {
      101: () => ({ uid, exe: `${agyExe} (deleted)`, startTime: '11111' }),
      // Valid agy hub, but no matching non-symlink descriptor for its ports.
      102: () => ({ uid, exe: agyExe, startTime: '22222' }),
      // Spoofed executable paths (outside trusted dirs, or subdirectory masquerading as an `.old` suffix).
      103: () => ({ uid, exe: '/tmp/evil/agy', startTime: '33333' }),
      106: () => ({ uid, exe: `${agyExe}.evil/runner`, startTime: '66666' }),
      // Recycled PID: startTime changes between pre- and post-socket inspection.
      104: () => ({ uid, exe: lsExe, startTime: ++recycledCalls === 1 ? '44444' : '99999' }),
      // Valid language server with command-line CSRF token.
      105: () => ({ uid, exe: lsExe, startTime: '55555' })
    };

    const servers = await discoverAntigravityServers({
      platform: 'linux',
      home,
      currentUid: uid,
      inspectLinuxProcess: pid => Promise.resolve(infoByPid[pid]?.() ?? null),
      runProcess: (binary, args) => {
        if (binary === '/bin/ps') {
          assert.equal(args.includes('pid=,uid=,args='), true);
          return Promise.resolve(
            [
              `101 ${uid} ${agyExe} --hub --hub-port=40263 --app_data_dir=antigravity`,
              `102 ${uid} ${agyExe} --hub --hub-port=40400`,
              `103 ${uid} /tmp/evil/agy --hub --csrf_token=spoofed`,
              `106 ${uid} ${agyExe} --hub --csrf_token=subdir-spoof`,
              `104 ${uid} ${lsExe} --csrf_token=recycled-token`,
              `105 ${uid} ${lsExe} --csrf_token=ls-valid-token`
            ].join('\n')
          );
        }
        if (binary === '/usr/bin/ss') return Promise.reject(new ProviderError('binary_missing'));
        if (binary === '/bin/ss') {
          return Promise.resolve(
            [
              'LISTEN 0 4096 127.0.0.1:40263 0.0.0.0:* users:(("agy",pid=101,fd=13))',
              'LISTEN 0 4096 127.0.0.1:40301 0.0.0.0:* users:(("agy",pid=101,fd=11))',
              'LISTEN 0 4096 127.0.0.1:40400 0.0.0.0:* users:(("agy",pid=102,fd=11))',
              'LISTEN 0 4096 127.0.0.1:40500 0.0.0.0:* users:(("language_server",pid=104,fd=9))',
              'LISTEN 0 4096 127.0.0.1:40600 0.0.0.0:* users:(("language_server",pid=105,fd=9))',
              'LISTEN 0 4096 127.0.0.1:40700 0.0.0.0:* users:(("agy",pid=106,fd=9))'
            ].join('\n')
          );
        }
        return Promise.reject(new Error(`unexpected ${binary}`));
      }
    });
    assert.deepEqual(servers, [
      { pid: 101, csrfToken: 'hub-descriptor-token', ports: [40301, 40263] },
      { pid: 105, csrfToken: 'ls-valid-token', ports: [40600] }
    ]);

    await assert.rejects(
      discoverAntigravityServers({
        platform: 'linux',
        home,
        currentUid: uid,
        runProcess: () => Promise.resolve(`10 ${uid} /usr/bin/node index.js`)
      }),
      /app_closed/
    );
    await assert.rejects(
      discoverAntigravityServers({
        platform: 'freebsd',
        currentUid: uid,
        runProcess: () => Promise.resolve('')
      }),
      /unsupported_platform/
    );
  }
);

test(
  'real Linux /proc inspection reads current process identity and returns null for absent PID',
  { skip: process.platform !== 'linux' },
  async () => {
    const self = await inspectLinuxProcess(process.pid);
    assert.ok(self);
    assert.equal(self.uid, process.geteuid?.());
    assert.ok(self.exe.startsWith('/'));
    assert.match(self.startTime, /^\d+$/);
    assert.equal(await inspectLinuxProcess(999_999_999), null);
  }
);

test('a closed app is unavailable without any quota requests', async () => {
  const provider = createAntigravityProvider({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    runProcess: () => Promise.resolve(JSON.stringify({ outcome: 'app_closed', servers: [] })),
    requestLocalJson: () => Promise.reject(new Error('must_not_call'))
  });
  await assert.rejects(provider.fetch(antigravityAccount), /app_closed/);
});

test('the provider reads the summary from discovered ports only and returns no internal descriptor', async () => {
  let calls = 0;
  const provider = createAntigravityProvider({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    runProcess: () =>
      Promise.resolve(JSON.stringify({ outcome: 'success', servers: [{ pid: 42, csrfToken: 'fixture-secret', ports: [3333] }] })),
    requestLocalJson: (server, port, method) => {
      calls++;
      assert.deepEqual([server.pid, port, method], [42, 3333, 'RetrieveUserQuotaSummary']);
      return Promise.resolve({
        groups: [{ displayName: 'Claude and GPT models', buckets: [{ bucketId: 'weekly', remainingFraction: 0.5 }] }]
      });
    }
  });
  const result = await provider.fetch(antigravityAccount);
  assert.equal(calls, 1);
  assert.equal(windowsOf(result)[0]?.remainingPercent, 50);
  assert.equal(JSON.stringify(result).includes('fixture-secret'), false);
  assert.equal(JSON.stringify(result).includes('3333'), false);
});

test('a loopback request fixes host, path and TLS scope and rejects unowned ports and redirects', async () => {
  const server = languageServer('fixture-csrf');
  let called = false;
  const unused = fakeRequest(() => {
    called = true;
  });
  await assert.rejects(requestLocalJson(server, 3334, 'RetrieveUserQuotaSummary', { request: unused }), /endpoint_not_allowed/);
  assert.equal(called, false);
  const redirect = fakeRequest((body, respond, options) => {
    assert.equal(options.hostname, '127.0.0.1');
    assert.equal(options.rejectUnauthorized, false);
    assert.equal(options.method, 'POST');
    assert.equal(options.path, '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary');
    assert.equal((options.headers as Record<string, string>)['X-Codeium-Csrf-Token'], 'fixture-csrf');
    assert.deepEqual(JSON.parse(body), { forceRefresh: true });
    respond(fakeResponse(302, { location: 'https://evil.example' }));
  });
  await assert.rejects(requestLocalJson(server, 3333, 'RetrieveUserQuotaSummary', { request: redirect }), /http_rejected/);
});

test('the loopback response byte limit rejects oversized bodies', async () => {
  const request = fakeRequest((_body, respond) => {
    const response = fakeResponse(200);
    respond(response);
    response.emit('data', Buffer.alloc(20));
  });
  await assert.rejects(
    requestLocalJson(languageServer(), 3333, 'RetrieveUserQuotaSummary', { request, maxBytes: 10 }),
    /response_too_large/
  );
});

test('rejected loopback responses destroy both streams and survive late error/abort events', async () => {
  let response: FakeResponse | undefined;
  let requestDestroyed = 0;
  let responseDestroyed = 0;
  let resumed = false;
  const request = fakeRequest(
    (_body, respond) => {
      response = fakeResponse(
        503,
        {},
        {
          resume: () => {
            resumed = true;
          },
          destroy: () => {
            responseDestroyed++;
          }
        }
      );
      respond(response);
    },
    () => {
      requestDestroyed++;
    }
  );
  await assert.rejects(requestLocalJson(languageServer(), 3333, 'GetUserStatus', { request, timeoutMs: 5 }), /http_rejected/);
  assert.deepEqual([requestDestroyed, responseDestroyed, resumed], [1, 1, false]);
  assert.doesNotThrow(() => response?.emit('error', new Error('synthetic-reset')));
  assert.doesNotThrow(() => response?.emit('aborted'));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual([requestDestroyed, responseDestroyed], [1, 1]);
});

test('a loopback request has an absolute deadline and the rate-limit retry stays bounded', async () => {
  let destroyed = false;
  const stalled = fakeRequest(
    () => undefined,
    () => {
      destroyed = true;
    }
  );
  await assert.rejects(requestLocalJson(languageServer(), 3333, 'GetUserStatus', { request: stalled, timeoutMs: 5 }), /request_timeout/);
  assert.equal(destroyed, true);
  const throttled = fakeRequest((_body, respond) => {
    respond(fakeResponse(429, { 'retry-after': '100000' }));
  });
  await assert.rejects(
    requestLocalJson(languageServer(), 3333, 'GetUserStatus', { request: throttled }),
    (error: unknown) => error instanceof ProviderError && error.code === 'rate_limited' && error.retryAfterSeconds === 900
  );
});

test('the Claude Keychain selector keeps an unset default distinct from an explicit default and custom dirs', () => {
  assert.equal(resolveClaudeKeychainService(), 'Claude Code-credentials');
  assert.equal(resolveClaudeKeychainService({ configDir: '/Users/example/.claude', configDirExplicit: false }), 'Claude Code-credentials');
  assert.equal(
    resolveClaudeKeychainService({ configDir: '/Users/example/.claude', configDirExplicit: true }),
    'Claude Code-credentials-402b469b'
  );
  assert.equal(
    resolveClaudeKeychainService({ configDir: '/Users/example/.claude-secondary', configDirExplicit: true }),
    'Claude Code-credentials-ffea7840'
  );
});

test('the Claude Keychain selector is the raw NFC selector, without path resolution or sibling fallback', () => {
  const explicit = (configDir: string) => resolveClaudeKeychainService({ configDir, configDirExplicit: true });
  assert.equal(explicit('/Users/examplé/.claude'), explicit('/Users/example\u0301/.claude'));
  assert.notEqual(explicit('~/.claude'), explicit('/Users/example/.claude'));
  assert.equal(
    resolveClaudeKeychainService({
      configDir: '/other',
      configDirExplicit: true,
      secureStorageConfigDir: '/Users/example/.claude-secondary'
    }),
    'Claude Code-credentials-ffea7840'
  );
  assert.throws(() => explicit('/bad\npath'), /unsupported_profile/);
});

test('a Claude Keychain read uses one exact service, bounded argv and sanitized failures', async () => {
  let calls = 0;
  const runProcess: RunProcess = (binary, args, options?: RunOptions) => {
    calls++;
    assert.equal(binary, '/usr/bin/security');
    assert.deepEqual(args, ['find-generic-password', '-s', 'Claude Code-credentials-ffea7840', '-w']);
    assert.deepEqual([options?.timeoutMs, options?.maxBytes], [8000, 1048576]);
    return Promise.resolve(JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-value' } }));
  };
  const value = await readClaudeKeychain({
    platform: 'darwin',
    configDir: '/Users/example/.claude-secondary',
    configDirExplicit: true,
    runProcess
  });
  assert.equal(calls, 1);
  assert.deepEqual(value, { claudeAiOauth: { accessToken: 'fixture-value' } });
  await assert.rejects(
    readClaudeKeychain({ platform: 'darwin', runProcess: () => Promise.reject(new Error('private-response')) }),
    (error: unknown) => error instanceof ProviderError && error.message === 'keychain_unavailable'
  );
});

test('the Windows discovery script reports exactly the outcomes the provider reads', async () => {
  const script = await fs.readFile(new URL('../src/launchers/discover-antigravity.ps1', import.meta.url), 'utf8');
  const written = new Set([...script.matchAll(/outcome = '([a-z_]+)'/g)].map(match => match[1]));
  assert.deepEqual([...written].sort(), [...DISCOVERY_OUTCOMES].sort());
});
