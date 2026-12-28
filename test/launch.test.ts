import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { applyEnvironment, cleanEnvironment, environmentChanges } from '../src/core/environment.ts';
import {
  CLAUDE_RESUME_THRESHOLD_ENV,
  launchPlan,
  launchTool,
  openDesktopApp,
  openInTerminal,
  openSignIn,
  profileEnvironment,
  RESUME_WITHOUT_QUESTION,
  shellQuote,
  type SpawnProcess
} from '../src/core/launch.ts';
import { CREDENTIAL_ENV_KEYS } from '../src/shared/catalog.ts';
import { account, fakeSpawn, tempDir } from './helpers/fixtures.ts';

// Windows forbids double quotes in file names; pure quoting tests still cover them.
const HOSTILE_DIR_NAME = process.platform === 'win32' ? `it's x & calc & $(touch pwned)` : `it's "x" & calc & $(touch pwned)`;

test('credential overrides are removed case-insensitively on Windows; explicit values win', () => {
  const source = {
    anthropic_api_key: 'x',
    Anthropic_Base_Url: 'x',
    cursor_api_key: 'x',
    aws_secret_access_key: 'x',
    openai_base_url: 'x',
    CODEX_HOME: '/opt',
    SAFE_VAR: 'keep'
  };
  assert.deepEqual(cleanEnvironment({}, 'win32', source), { SAFE_VAR: 'keep' });
  assert.equal(cleanEnvironment({ CODEX_HOME: '/explicit' }, 'win32', source).CODEX_HOME, '/explicit');
  assert.equal(cleanEnvironment({}, 'darwin', { anthropic_api_key: 'x' }).anthropic_api_key, 'x', 'POSIX names are case-sensitive');
});

test('the default Claude profile runs with CLAUDE_CONFIG_DIR unset; others set it; Codex gets its CODEX_HOME', () => {
  const source = {
    CLAUDE_CONFIG_DIR: '/wrong',
    claude_config_dir: '/wrong-lower',
    CLAUDE_SECURESTORAGE_CONFIG_DIR: '/store',
    ANTHROPIC_API_KEY: 'x',
    SAFE: '1'
  };
  const environment = (fields: Parameters<typeof account>[0], platform: NodeJS.Platform) =>
    applyEnvironment(environmentChanges(profileEnvironment(account(fields))), source, platform);
  assert.deepEqual(environment({ id: 'claude:default', configDir: '/home/me/.claude' }, 'win32'), { SAFE: '1' });
  assert.deepEqual(environment({ id: 'claude:custom', configDir: '/some/dir', configDirExplicit: false }, 'darwin'), {
    claude_config_dir: '/wrong-lower',
    SAFE: '1'
  });
  assert.deepEqual(environment({ id: 'claude:secondary', configDir: path.resolve('/home/me/.claude-secondary') }, 'win32'), {
    SAFE: '1',
    CLAUDE_CONFIG_DIR: path.resolve('/home/me/.claude-secondary')
  });
  assert.equal(source.CLAUDE_CONFIG_DIR, '/wrong', 'the source environment is not mutated');
  assert.deepEqual(
    profileEnvironment(account({ id: 'codex:work', providerId: 'codex', configDir: path.resolve('/home/me/.codex-work') })),
    {
      set: { CODEX_HOME: path.resolve('/home/me/.codex-work') }
    }
  );
  assert.deepEqual(profileEnvironment(account({ id: 'cursor:default', providerId: 'cursor' })), {});
});

test('environment changes reject names that are not variable names', () => {
  assert.throws(() => environmentChanges({ set: { 'A;rm -rf': '1' } }), /invalid_argument/);
  assert.deepEqual(applyEnvironment(environmentChanges({ set: { CODEX_HOME: '/c' } }), { CODEX_HOME: '/old', KEEP: '1' }, 'darwin'), {
    KEEP: '1',
    CODEX_HOME: '/c'
  });
});

test('POSIX quoting keeps shell metacharacters literal', () => {
  assert.equal(shellQuote("a'b;$(touch nope)"), "'a'\\''b;$(touch nope)'");
  assert.throws(() => shellQuote('x\ncommand'), /invalid_argument/);
});

test('macOS terminal launch writes a script that unsets every credential override', async t => {
  const cwd = path.join(await tempDir(t, 'vibe-cwd-'), HOSTILE_DIR_NAME);
  const dataDir = await tempDir(t, 'vibe-data-');
  await fs.mkdir(cwd);
  const calls: string[][] = [];
  await openInTerminal({
    cwd,
    binary: '/usr/local/bin/codex',
    args: ['-m', 'gpt-6-luna', 'Read the brief; then $(go)'],
    env: { set: { CODEX_HOME: '/home/me/.codex' } },
    title: 'Vibe',
    dataDir,
    platform: 'darwin',
    spawnProcess: fakeSpawn(calls)
  });
  const [command, flag, app, script = ''] = calls[0] ?? [];
  assert.deepEqual([command, flag, app], ['/usr/bin/open', '-a', 'Terminal']);
  const content = await fs.readFile(script, 'utf8');
  assert.ok(content.includes(`cd -- ${shellQuote(cwd)} || exit 1`));
  assert.ok(content.includes(`unset ${CREDENTIAL_ENV_KEYS.filter(k => k !== 'CODEX_HOME').join(' ')}`));
  assert.ok(content.includes("export CODEX_HOME='/home/me/.codex'"));
  assert.ok(content.endsWith(`exec '/usr/local/bin/codex' '-m' 'gpt-6-luna' 'Read the brief; then $(go)'\n`));
  if (process.platform !== 'win32') assert.equal((await fs.stat(script)).mode & 0o777, 0o700);
});

test('a macOS launcher script removes itself when it runs', { skip: process.platform !== 'darwin' && 'needs zsh' }, async t => {
  const cwd = await tempDir(t, 'vibe-cwd-');
  const dataDir = await tempDir(t, 'vibe-data-');
  const calls: string[][] = [];
  await openInTerminal({ cwd, binary: '/usr/bin/true', args: [], env: {}, dataDir, platform: 'darwin', spawnProcess: fakeSpawn(calls) });
  const script = calls[0]?.at(-1) ?? '';
  execFileSync('/bin/zsh', [script]);
  assert.deepEqual(await fs.readdir(path.dirname(script)), []);
});

test('Windows terminal launch passes arguments without any shell re-parsing them', async t => {
  const cwd = await tempDir(t, 'vibe-cwd-');
  const dataDir = await tempDir(t, 'vibe-data-');
  const calls: string[][] = [];
  const environments: (NodeJS.ProcessEnv | undefined)[] = [];
  const shells: unknown[] = [];
  const spawnProcess: SpawnProcess = (command, args, options) => {
    environments.push(options.env);
    shells.push([options.shell, options.detached, options.windowsHide]);
    return fakeSpawn(calls)(command, args, options);
  };
  const args = ['--model', 'opus', `prompt with "quotes" & ${HOSTILE_DIR_NAME}`];
  await openInTerminal({
    cwd,
    binary: 'C:\\Tools\\claude.exe',
    args,
    env: { set: { CODEX_HOME: cwd }, unset: ['CLAUDE_CONFIG_DIR'] },
    dataDir,
    platform: 'win32',
    spawnProcess
  });
  const [command = '', ...psArgs] = calls[0] ?? [];
  assert.match(command, /powershell\.exe$/i);
  assert.ok(!calls.flat().some(part => /cmd\.exe/i.test(part)), 'cmd.exe never parses user input');
  assert.equal(psArgs[psArgs.indexOf('-WorkingDirectory') + 1], cwd);
  const encoded = psArgs[psArgs.indexOf('-ArgumentsBase64') + 1] ?? '';
  assert.deepEqual(Buffer.from(encoded, 'base64').toString('utf8').split('\0'), args);
  const encodedEnvironment = psArgs[psArgs.indexOf('-EnvironmentBase64') + 1] ?? '';
  assert.deepEqual(
    JSON.parse(Buffer.from(encodedEnvironment, 'base64').toString('utf8')),
    environmentChanges({ set: { CODEX_HOME: cwd }, unset: ['CLAUDE_CONFIG_DIR'] })
  );
  // A detached PowerShell has no console and exits; the hidden one opens the window itself.
  assert.deepEqual(shells, [[false, undefined, true]]);
  assert.equal(psArgs.at(-1), '-NewWindow');
  const names = Object.keys(environments[0] ?? {}).map(name => name.toUpperCase());
  assert.equal(
    names.some(name => name === 'CLAUDE_CONFIG_DIR' || (name !== 'CODEX_HOME' && CREDENTIAL_ENV_KEYS.includes(name))),
    false
  );
});

// Windows PowerShell's own `& tool @args` does not escape quotes inside an argument: a prompt
// with quotes (a background command it names) came out as several arguments, some of them
// options. The script builds the command line itself; the tool gets each argument as sent.
test(
  'the Windows terminal script passes exact arguments and selects the profile after entering the tab',
  { skip: process.platform !== 'win32' },
  async t => {
    const dir = await tempDir(t, 'vibe-terminal-');
    const printer = path.join(dir, 'print.js');
    await fs.writeFile(
      printer,
      `console.log(JSON.stringify({ args: process.argv.slice(2), home: process.env.CODEX_HOME, hasApiKey: Boolean(process.env.OPENAI_API_KEY) }));\n`
    );
    const profile = path.join(dir, '.codex-4');
    const changes = environmentChanges({ set: { CODEX_HOME: profile } });
    const args = [
      'Tasks: b1 (echo " --dangerously-skip-permissions "). Read.',
      'npm run "build"',
      String.raw`a\" b`,
      'ends with a backslash\\',
      `it's & $(calc)`,
      ''
    ];
    const script = path.resolve(import.meta.dirname, '../src/launchers/terminal.ps1');
    const output = execFileSync(
      'powershell.exe',
      [
        ...['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
        ...['-WorkingDirectory', dir, '-Executable', process.execPath],
        ...['-ArgumentsBase64', Buffer.from([printer, ...args].join('\0'), 'utf8').toString('base64')],
        ...['-EnvironmentBase64', Buffer.from(JSON.stringify(changes), 'utf8').toString('base64')]
      ],
      {
        encoding: 'utf8',
        env: { ...cleanEnvironment(), CODEX_HOME: path.join(dir, '.codex'), OPENAI_API_KEY: 'inherited-override' }
      }
    );
    assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1) ?? 'null'), { args, home: profile, hasApiKey: false });
  }
);

test('desktop apps open the project; a missing Windows install is reported', async t => {
  const cwd = await tempDir(t, 'vibe-cwd-');
  const calls: string[][] = [];
  await openDesktopApp({ providerId: 'antigravity', cwd, platform: 'darwin', spawnProcess: fakeSpawn(calls) });
  assert.deepEqual(calls, [['/usr/bin/open', '-a', 'Antigravity', cwd]]);
  await assert.rejects(
    openDesktopApp({ providerId: 'cursor', cwd, platform: 'win32', env: { LOCALAPPDATA: cwd }, spawnProcess: fakeSpawn(calls) }),
    /app_not_found/
  );
  await assert.rejects(
    openDesktopApp({ providerId: 'cursor', cwd, platform: 'freebsd', spawnProcess: fakeSpawn(calls) }),
    /unsupported_platform/
  );
});

test('macOS desktop launch picks Grok Build.app and falls back to legacy Cursor.app', async t => {
  const cwd = await tempDir(t, 'vibe-mac-cwd-');
  const calls: string[][] = [];
  const macHome = await tempDir(t, 'vibe-mac-grok-');
  await fs.mkdir(path.join(macHome, 'Applications', 'Grok Build.app'), { recursive: true });
  await openDesktopApp({ providerId: 'cursor', cwd, platform: 'darwin', home: macHome, spawnProcess: fakeSpawn(calls) });
  assert.deepEqual(calls.at(-1), ['/usr/bin/open', '-a', 'Grok Build', cwd]);

  const legacyMacHome = await tempDir(t, 'vibe-mac-cursor-');
  await fs.mkdir(path.join(legacyMacHome, 'Applications', 'Cursor.app'), { recursive: true });
  await openDesktopApp({ providerId: 'cursor', cwd, platform: 'darwin', home: legacyMacHome, spawnProcess: fakeSpawn(calls) });
  assert.deepEqual(calls.at(-1), ['/usr/bin/open', '-a', 'Cursor', cwd]);
});

test(
  'Linux desktop apps resolve from PATH and per-user install folders',
  { skip: process.platform === 'win32' && 'POSIX paths' },
  async t => {
    const home = await tempDir(t, 'vibe-linux-home-');
    const bin = await tempDir(t, 'vibe-linux-bin-');
    const cwd = await tempDir(t, 'vibe-linux-cwd-');
    const calls: string[][] = [];
    await assert.rejects(
      openDesktopApp({ providerId: 'antigravity', cwd, platform: 'linux', env: { PATH: '' }, home, spawnProcess: fakeSpawn(calls) }),
      /app_not_found/
    );
    const agyDesktop = path.join(home, '.local', 'opt', 'antigravity-ide', 'antigravity-ide');
    await fs.mkdir(path.dirname(agyDesktop), { recursive: true });
    await fs.writeFile(agyDesktop, '');
    await openDesktopApp({ providerId: 'antigravity', cwd, platform: 'linux', env: { PATH: '' }, home, spawnProcess: fakeSpawn(calls) });
    assert.deepEqual(calls, [[agyDesktop, cwd]]);

    const cursorBin = path.join(bin, 'cursor');
    await fs.writeFile(cursorBin, '');
    await openDesktopApp({ providerId: 'cursor', cwd, platform: 'linux', env: { PATH: bin }, home, spawnProcess: fakeSpawn(calls) });
    assert.deepEqual(calls.at(-1), [cursorBin, cwd]);

    const grokDir = await tempDir(t, 'vibe-linux-grok-');
    const grokBin = path.join(grokDir, 'grok-build');
    await fs.writeFile(grokBin, '');
    await openDesktopApp({ providerId: 'cursor', cwd, platform: 'linux', env: { PATH: grokDir }, home, spawnProcess: fakeSpawn(calls) });
    assert.deepEqual(calls.at(-1), [grokBin, cwd]);
  }
);

test(
  'Linux terminal launch adapts to the resolved terminal emulator and unsets credential overrides',
  { skip: process.platform === 'win32' && 'POSIX paths and symlinks' },
  async t => {
    const cwd = path.join(await tempDir(t, 'vibe-linux-cwd-'), HOSTILE_DIR_NAME);
    const dataDir = await tempDir(t, 'vibe-linux-data-');
    const bin = await tempDir(t, 'vibe-linux-term-');
    await fs.mkdir(cwd);

    // Missing terminal fails cleanly without writing a launcher script.
    await assert.rejects(
      openInTerminal({
        cwd,
        binary: '/usr/bin/codex',
        args: ['login'],
        env: {},
        dataDir,
        platform: 'linux',
        hostEnv: { PATH: '' },
        home: dataDir,
        spawnProcess: fakeSpawn([])
      }),
      /launch_failed/
    );

    // When x-terminal-emulator symlinks to ptyxis, use ptyxis's `--new-window --` flag instead of `-e`.
    const ptyxis = path.join(bin, 'ptyxis');
    const xTerm = path.join(bin, 'x-terminal-emulator');
    await fs.writeFile(ptyxis, '');
    await fs.symlink(ptyxis, xTerm);
    const calls: string[][] = [];
    await openInTerminal({
      cwd,
      binary: '/usr/local/bin/codex',
      args: ['login'],
      env: { set: { CODEX_HOME: '/home/me/.codex' } },
      title: 'Vibe',
      dataDir,
      platform: 'linux',
      hostEnv: { PATH: bin },
      home: dataDir,
      spawnProcess: fakeSpawn(calls)
    });
    const [command, flag1, flag2, script = ''] = calls[0] ?? [];
    assert.deepEqual([command, flag1, flag2], [xTerm, '--new-window', '--']);
    const content = await fs.readFile(script, 'utf8');
    assert.ok(content.startsWith('#!/bin/sh\n'));
    assert.ok(content.includes(`cd -- ${shellQuote(cwd)} || exit 1`));
    assert.ok(content.includes(`unset ${CREDENTIAL_ENV_KEYS.filter(k => k !== 'CODEX_HOME').join(' ')}`));
    assert.ok(content.includes("export CODEX_HOME='/home/me/.codex'"));
    assert.ok(content.endsWith("exec '/usr/local/bin/codex' 'login'\n"));
    if (process.platform !== 'win32') assert.equal((await fs.stat(script)).mode & 0o777, 0o700);

    // Without x-terminal-emulator, fall back to a known terminal on PATH.
    const bin2 = await tempDir(t, 'vibe-linux-term2-');
    const gnome = path.join(bin2, 'gnome-terminal');
    await fs.writeFile(gnome, '');
    const calls2: string[][] = [];
    await openInTerminal({
      cwd,
      binary: '/usr/bin/true',
      args: [],
      env: {},
      dataDir,
      platform: 'linux',
      hostEnv: { PATH: bin2 },
      home: dataDir,
      spawnProcess: fakeSpawn(calls2)
    });
    assert.deepEqual(calls2[0]?.slice(0, 2), [gnome, '--']);
  }
);

test('a Linux launcher script removes itself when it runs', { skip: process.platform !== 'linux' && 'needs Linux /bin/sh' }, async t => {
  const cwd = await tempDir(t, 'vibe-linux-run-cwd-');
  const dataDir = await tempDir(t, 'vibe-linux-run-data-');
  const bin = await tempDir(t, 'vibe-linux-run-term-');
  await fs.writeFile(path.join(bin, 'xterm'), '');
  const calls: string[][] = [];
  await openInTerminal({
    cwd,
    binary: '/usr/bin/true',
    args: [],
    env: {},
    dataDir,
    platform: 'linux',
    hostEnv: { PATH: bin },
    home: dataDir,
    spawnProcess: fakeSpawn(calls)
  });
  const script = calls[0]?.at(-1) ?? '';
  execFileSync('/bin/sh', [script]);
  assert.deepEqual(await fs.readdir(path.dirname(script)), []);
});

test('POSIX launcher scripts export the tool folder and host PATH so shebang CLIs find node under a minimal terminal PATH', async t => {
  const cwd = await tempDir(t, 'vibe-posix-path-cwd-');
  const dataDir = await tempDir(t, 'vibe-posix-path-data-');
  const calls: string[][] = [];
  await openInTerminal({
    cwd,
    binary: '/home/me/.fnm/bin/codex',
    args: ['login'],
    env: {},
    dataDir,
    platform: 'darwin',
    hostEnv: { PATH: 'relative:/home/me/.nvm/bin:/home/me/.fnm/bin:bad\npath:/usr/bin' },
    spawnProcess: fakeSpawn(calls)
  });
  const content = await fs.readFile(calls[0]?.at(-1) ?? '', 'utf8');
  assert.ok(content.includes(`export PATH='/home/me/.fnm/bin:/home/me/.nvm/bin:/usr/bin'\${PATH:+":$PATH"}\n`));

  // An explicit PATH override in `env.set` is preserved without emitting a second PATH export.
  const explicitCalls: string[][] = [];
  await openInTerminal({
    cwd,
    binary: '/home/me/.fnm/bin/codex',
    args: ['login'],
    env: { set: { PATH: '/custom/bin' } },
    dataDir,
    platform: 'darwin',
    hostEnv: { PATH: '/usr/bin' },
    spawnProcess: fakeSpawn(explicitCalls)
  });
  const explicit = await fs.readFile(explicitCalls[0]?.at(-1) ?? '', 'utf8');
  assert.equal(explicit.match(/^export PATH=/gm)?.length, 1);
  assert.ok(explicit.includes("export PATH='/custom/bin'\n"));
});

test(
  'a Linux launcher script runs a #!/usr/bin/env shebang CLI even when the terminal daemon has only /usr/bin on PATH',
  { skip: process.platform !== 'linux' && 'needs Linux /bin/sh and /usr/bin/env' },
  async t => {
    const cwd = await tempDir(t, 'vibe-shebang-cwd-');
    const dataDir = await tempDir(t, 'vibe-shebang-data-');
    const termDir = await tempDir(t, 'vibe-shebang-term-');
    const toolDir = await tempDir(t, 'vibe-shebang-tool-');
    await fs.writeFile(path.join(termDir, 'xterm'), '');
    const fakeRuntime = path.join(toolDir, 'vibe-fake-node');
    await fs.writeFile(fakeRuntime, '#!/bin/sh\nprintf "runtime-ok:%s\\n" "$1"\n', { mode: 0o700 });
    const fakeCli = path.join(toolDir, 'codex');
    await fs.writeFile(fakeCli, '#!/usr/bin/env vibe-fake-node\n', { mode: 0o700 });
    const calls: string[][] = [];
    await openInTerminal({
      cwd,
      binary: fakeCli,
      args: ['login'],
      env: {},
      dataDir,
      platform: 'linux',
      hostEnv: { PATH: termDir },
      home: dataDir,
      spawnProcess: fakeSpawn(calls)
    });
    const script = calls[0]?.at(-1) ?? '';
    const output = execFileSync('/bin/sh', [script], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    assert.equal(output.trim(), `runtime-ok:${fakeCli}`);
  }
);

test('Claude signs in with `claude auth login`, which works even over expired credentials', async t => {
  const binary = path.join(await tempDir(t, 'vibe-bin-'), 'claude');
  await fs.writeFile(binary, '');
  process.env.VIBE_CLAUDE_BINARY = binary;
  t.after(() => {
    delete process.env.VIBE_CLAUDE_BINARY;
  });
  const dataDir = await tempDir(t, 'vibe-data-');
  const calls: string[][] = [];
  const configDir = await tempDir(t, 'vibe-claude-secondary-');
  const secondary = account({ id: 'claude:secondary', configDir });
  await openSignIn({ providerId: 'claude', account: secondary, dataDir, cwd: dataDir, platform: 'darwin', spawnProcess: fakeSpawn(calls) });
  const content = await fs.readFile(calls[0]?.at(-1) ?? '', 'utf8');
  assert.ok(content.includes(`export CLAUDE_CONFIG_DIR=${shellQuote(configDir)}`));
  assert.ok(content.endsWith(`exec '${binary}' 'auth' 'login'\n`));
});

test('Codex signs into the requested workspace in the existing isolated profile', async t => {
  const binary = path.join(await tempDir(t, 'vibe-bin-'), 'codex');
  await fs.writeFile(binary, '');
  process.env.VIBE_CODEX_BINARY = binary;
  t.after(() => {
    delete process.env.VIBE_CODEX_BINARY;
  });
  const dataDir = await tempDir(t, 'vibe-data-');
  const configDir = await tempDir(t, 'vibe-codex-secondary-');
  const calls: string[][] = [];
  const workspace = 'd7800705-b235-448c-94b4-6ec745e38e56';
  await openSignIn({
    providerId: 'codex',
    account: account({ id: 'codex:secondary', providerId: 'codex', configDir }),
    codexWorkspace: workspace,
    dataDir,
    cwd: dataDir,
    platform: 'darwin',
    spawnProcess: fakeSpawn(calls)
  });
  const content = await fs.readFile(calls[0]?.at(-1) ?? '', 'utf8');
  assert.ok(content.includes(`export CODEX_HOME=${shellQuote(configDir)}`));
  assert.ok(
    content.endsWith(
      `exec '${binary}' 'login' '--config' 'cli_auth_credentials_store="file"' '--config' 'forced_chatgpt_workspace_id="${workspace}"'\n`
    )
  );
});

test('a program the system will not start is named, and a refused sign-in points to the own terminal', async t => {
  const binary = path.join(await tempDir(t, 'vibe-bin-'), 'codex');
  await fs.writeFile(binary, '');
  process.env.VIBE_CODEX_BINARY = binary;
  t.after(() => {
    delete process.env.VIBE_CODEX_BINARY;
  });
  const dataDir = await tempDir(t, 'vibe-data-');
  const systemError = (code: string): Error => Object.assign(new Error(`spawn ${code}`), { code, syscall: 'spawn' });
  // Windows' refusal (EPERM) is thrown by spawn itself; other failures arrive as an event.
  const refusing: SpawnProcess = () => {
    throw systemError('EPERM');
  };
  const failing: SpawnProcess = () => {
    const child = new EventEmitter();
    setImmediate(() => child.emit('error', systemError('ENOENT')));
    return Object.assign(child, { unref: () => child });
  };
  const terminal = { cwd: dataDir, binary, args: [], env: {}, dataDir, platform: 'win32' as const };
  await assert.rejects(openInTerminal({ ...terminal, spawnProcess: refusing }), {
    code: 'start_blocked',
    params: { program: 'powershell.exe' }
  });
  await assert.rejects(openInTerminal({ ...terminal, spawnProcess: failing }), {
    code: 'start_failed',
    params: { program: 'powershell.exe', code: 'ENOENT' }
  });
  await assert.rejects(openSignIn({ providerId: 'codex', dataDir, cwd: dataDir, platform: 'win32', spawnProcess: refusing }), {
    code: 'sign_in_blocked',
    params: { program: 'powershell.exe', tool: 'Codex' }
  });
});

test(
  'a terminal Windows refuses to start is reported as blocked, not as an unknown failure',
  { skip: process.platform !== 'win32' && 'Windows only' },
  async t => {
    const dir = await tempDir(t, 'vibe-refused-');
    const refused = path.join(dir, 'refused.exe');
    await fs.copyFile(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), refused);
    execFileSync('icacls', [refused, '/deny', `${process.env.USERNAME ?? ''}:(X)`], { windowsHide: true });
    process.env.VIBE_POWERSHELL_BINARY = refused;
    t.after(() => {
      delete process.env.VIBE_POWERSHELL_BINARY;
    });
    await assert.rejects(openInTerminal({ cwd: dir, binary: refused, args: [], env: {}, dataDir: dir, platform: 'win32' }), {
      code: 'start_blocked',
      params: { program: 'refused.exe' }
    });
  }
);

test('launching requires an existing folder and an account for Claude', async t => {
  const dataDir = await tempDir(t, 'vibe-data-');
  const options = { dataDir, platform: 'darwin' as const, spawnProcess: fakeSpawn([]) };
  await assert.rejects(launchTool({ ...options, providerId: 'antigravity', cwd: path.join(dataDir, 'missing') }), /folder_not_found/);
  await assert.rejects(launchTool({ ...options, providerId: 'claude', account: null, cwd: dataDir }), /account_not_found/);
  assert.deepEqual(await launchTool({ ...options, providerId: 'antigravity', cwd: dataDir }), { mode: 'app' });
});

test('model ids are validated before they reach a command line', async () => {
  for (const model of ['--dangerously-skip-permissions', '-m', 'a b', 'x;rm']) {
    assert.throws(() => launchPlan('codex', { model }), /invalid_argument/, model);
  }
  assert.equal(await launchPlan('antigravity', { model: 'sonnet[1m]' }), null, 'well-formed ids pass the check');
});

test('Cursor launch leaves the project trust decision to Cursor', async t => {
  const dir = await tempDir(t, 'vibe-cursor-bin-');
  const binary = path.join(dir, process.platform === 'win32' ? 'agent.exe' : 'agent');
  await fs.writeFile(binary, '');
  const previousAgent = process.env.VIBE_AGENT_BINARY;
  const previousCursorAgent = process.env.VIBE_CURSOR_AGENT_BINARY;
  process.env.VIBE_CURSOR_AGENT_BINARY = path.join(dir, 'missing-cursor-agent');
  process.env.VIBE_AGENT_BINARY = binary;
  t.after(() => {
    if (previousAgent === undefined) delete process.env.VIBE_AGENT_BINARY;
    else process.env.VIBE_AGENT_BINARY = previousAgent;
    if (previousCursorAgent === undefined) delete process.env.VIBE_CURSOR_AGENT_BINARY;
    else process.env.VIBE_CURSOR_AGENT_BINARY = previousCursorAgent;
  });
  const plan = await launchPlan('cursor', { model: 'auto', prompt: 'Read the brief.' });
  assert.ok(plan);
  assert.equal(plan.binary, binary);
  assert.deepEqual(plan.args, ['--model', 'auto', 'Read the brief.']);
  assert.equal(plan.args.includes('--trust'), false);
});

test('a session the app resumes gets no resume question; a fresh start keeps Claude Code’s defaults', async t => {
  const root = await tempDir(t, 'vibe-resume-env-');
  const binary = path.join(root, 'claude');
  await fs.writeFile(binary, '');
  process.env.VIBE_CLAUDE_BINARY = binary;
  t.after(() => {
    delete process.env.VIBE_CLAUDE_BINARY;
  });
  const second = account({ id: 'claude:b', configDir: path.join(root, '.claude-2'), primary: false });
  const resumed = await launchPlan('claude', { account: second, resume: 'session-1' });
  assert.deepEqual(resumed?.env.set, { CLAUDE_CONFIG_DIR: second.configDir, [CLAUDE_RESUME_THRESHOLD_ENV]: RESUME_WITHOUT_QUESTION });
  const started = await launchPlan('claude', { account: second });
  assert.deepEqual(started?.env.set, { CLAUDE_CONFIG_DIR: second.configDir });
});

test('on macOS and Windows, Cursor signs in through the Agent CLI when installed, or opens its app', async t => {
  const dataDir = await tempDir(t, 'vibe-data-');
  const binDir = await tempDir(t, 'vibe-cursor-bin-');
  const binary = path.join(binDir, 'cursor-agent.exe');
  await fs.writeFile(binary, '');
  const saved = {
    agent: process.env.VIBE_CURSOR_AGENT_BINARY,
    other: process.env.VIBE_AGENT_BINARY,
    local: process.env.LOCALAPPDATA,
    path: process.env.PATH,
    Path: process.env.Path
  };
  t.after(() => {
    for (const [key, value] of [
      ['VIBE_CURSOR_AGENT_BINARY', saved.agent],
      ['VIBE_AGENT_BINARY', saved.other],
      ['LOCALAPPDATA', saved.local],
      ['PATH', saved.path],
      ['Path', saved.Path]
    ] as const) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  });
  const local = await tempDir(t, 'vibe-local-appdata-');
  process.env.LOCALAPPDATA = local;
  process.env.PATH = '';
  delete process.env.Path;
  const signIn = async (platform: NodeJS.Platform): Promise<string[]> => {
    const calls: string[][] = [];
    await openSignIn({ providerId: 'cursor', dataDir, cwd: dataDir, platform, spawnProcess: fakeSpawn(calls) });
    return calls[0] ?? [];
  };

  // Without the Agent CLI, Windows requires Cursor.exe and macOS opens Grok Build.app (or Cursor.app).
  process.env.VIBE_CURSOR_AGENT_BINARY = path.join(binDir, 'missing-cursor-agent');
  process.env.VIBE_AGENT_BINARY = path.join(binDir, 'missing-agent');
  await assert.rejects(signIn('win32'), /app_not_found/, 'neither the app nor the CLI is installed on Windows');
  assert.deepEqual(await signIn('darwin'), ['/usr/bin/open', '-a', 'Grok Build'], 'macOS opens the app when the CLI is missing');

  const app = path.join(local, 'Programs', 'cursor', 'Cursor.exe');
  await fs.mkdir(path.dirname(app), { recursive: true });
  await fs.writeFile(app, '');
  assert.equal((await signIn('win32'))[0], app, 'Windows opens the app when only the app is installed');

  // With the Agent CLI installed, both platforms run `cursor-agent login` in a terminal.
  process.env.VIBE_CURSOR_AGENT_BINARY = binary;
  const winCli = await signIn('win32');
  assert.equal(winCli[winCli.indexOf('-Executable') + 1], binary);
  assert.equal(Buffer.from(winCli[winCli.indexOf('-ArgumentsBase64') + 1] ?? '', 'base64').toString('utf8'), 'login');

  const macCli = await signIn('darwin');
  assert.deepEqual(macCli.slice(0, 3), ['/usr/bin/open', '-a', 'Terminal']);
  const script = await fs.readFile(macCli[3] ?? '', 'utf8');
  assert.ok(script.endsWith(`exec '${binary}' 'login'\n`));
});

test('an isolated Antigravity profile signs in via agy --gemini_dir with WSL_INTEROP=1', async t => {
  const binDir = await tempDir(t, 'vibe-agy-bin-');
  const binary = path.join(binDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  await fs.writeFile(binary, '');
  process.env.VIBE_AGY_BINARY = binary;
  t.after(() => {
    delete process.env.VIBE_AGY_BINARY;
  });
  const dataDir = await tempDir(t, 'vibe-agy-data-');
  const configDir = await tempDir(t, 'vibe-agy-profile-');
  const calls: string[][] = [];
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];
  await openSignIn({
    providerId: 'antigravity',
    account: account({ id: 'antigravity:profile-1', providerId: 'antigravity', configDir }),
    dataDir,
    cwd: dataDir,
    platform: 'win32',
    spawnProcess: (command, args, options) => {
      envs.push(options.env);
      return fakeSpawn(calls)(command, args, options);
    }
  });
  const call = calls[0] ?? [];
  assert.equal(call[call.indexOf('-Executable') + 1], binary);
  assert.equal(Buffer.from(call[call.indexOf('-ArgumentsBase64') + 1] ?? '', 'base64').toString('utf8'), `--gemini_dir=${configDir}`);
  assert.equal(envs[0]?.WSL_INTEROP, '1');
});
