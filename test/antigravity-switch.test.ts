import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  ANTIGRAVITY_KEYRING,
  hasAntigravityBackup,
  restoreAntigravityBackup,
  switchAntigravityAccount
} from '../src/core/antigravity-switch.ts';
import { ANTIGRAVITY_CLI_SUBDIR, ANTIGRAVITY_UNIFIED_TOKEN_FILE, antigravityTokenPath } from '../src/providers/antigravity.ts';
import type { RunProcess } from '../src/providers/common.ts';
import { account, tempDir } from './helpers/fixtures.ts';

const PS1_SCRIPT = path.join(import.meta.dirname, '../src/launchers/antigravity-credential.ps1');
const SH_SCRIPT = path.join(import.meta.dirname, '../src/launchers/antigravity-credential.sh');

test('Windows Antigravity switch passes only the token file path to the helper and maps outcomes cleanly', async t => {
  const dir = await tempDir(t, 'vibe-agy-switch-win-');
  const configDir = path.join(dir, '.antigravity-2');
  const tokenFile = antigravityTokenPath(configDir);
  await fs.mkdir(path.dirname(tokenFile), { recursive: true });
  const secretToken = 'synthetic-secret-token-must-not-appear-in-argv-or-errors';
  await fs.writeFile(tokenFile, JSON.stringify({ token: { access_token: secretToken, refresh_token: 'synthetic-refresh' } }));
  const target = account({ id: 'antigravity:profile-2', providerId: 'antigravity', configDir });

  const calls: { binary: string; args: readonly string[] }[] = [];
  const runProcess: RunProcess = (binary, args) => {
    calls.push({ binary, args });
    assert.equal(args.join(' ').includes(secretToken), false, 'token bytes never travel in argv');
    if (args.includes('status')) return Promise.resolve(JSON.stringify({ ok: true, hasBackup: true }));
    if (args.includes('switch')) return Promise.resolve(JSON.stringify({ ok: true, backedUp: true, hubRestarted: true }));
    if (args.includes('restore')) return Promise.resolve(JSON.stringify({ ok: true, hubRestarted: true }));
    return Promise.reject(new Error('unexpected'));
  };

  const options = { platform: 'win32' as const, env: { SystemRoot: 'C:\\Windows' }, runProcess };
  assert.equal(await hasAntigravityBackup(options), true);
  assert.deepEqual(await switchAntigravityAccount(target, options), { backedUp: true, hubRestarted: true });
  assert.deepEqual(await restoreAntigravityBackup(options), { hubRestarted: true });
  assert.equal(calls.length, 3);
  assert.match(calls[1]?.binary ?? '', /powershell\.exe$/i);
  assert.ok(calls[1]?.args.includes('-TokenFile'));
  assert.ok(calls[1]?.args.includes(tokenFile));
});

test('macOS and Linux Antigravity switches invoke their helpers; other platforms fail closed', async t => {
  const dir = await tempDir(t, 'vibe-agy-switch-mac-');
  const configDir = path.join(dir, '.antigravity-2');
  const tokenFile = antigravityTokenPath(configDir);
  await fs.mkdir(path.dirname(tokenFile), { recursive: true });
  await fs.writeFile(tokenFile, JSON.stringify({ token: { access_token: 'fixture' } }));
  const target = account({ id: 'antigravity:profile-2', providerId: 'antigravity', configDir });

  const calls: { binary: string; args: readonly string[] }[] = [];
  const runProcess: RunProcess = (binary, args) => {
    calls.push({ binary, args });
    if (args[1] === 'status') return Promise.resolve(JSON.stringify({ ok: true, hasBackup: false }));
    if (args[1] === 'switch') return Promise.resolve(JSON.stringify({ ok: true, backedUp: false, hubRestarted: false }));
    return Promise.resolve(JSON.stringify({ ok: false, error: 'no_backup' }));
  };

  assert.equal(await hasAntigravityBackup({ platform: 'darwin', runProcess }), false);
  assert.deepEqual(await switchAntigravityAccount(target, { platform: 'darwin', runProcess }), { backedUp: false, hubRestarted: false });
  await assert.rejects(restoreAntigravityBackup({ platform: 'darwin', runProcess }), /antigravity_no_backup/);
  const [firstCall] = calls;
  assert.ok(firstCall);
  assert.equal(firstCall.binary, '/bin/zsh');
  assert.match(firstCall.args[0] ?? '', /antigravity-credential\.sh$/);

  calls.length = 0;
  assert.deepEqual(await switchAntigravityAccount(target, { platform: 'linux', runProcess }), { backedUp: false, hubRestarted: false });
  const [linuxCall] = calls;
  assert.ok(linuxCall);
  assert.equal(linuxCall.binary, '/bin/bash');
  assert.match(linuxCall.args[0] ?? '', /antigravity-credential-linux\.sh$/);
  assert.deepEqual(linuxCall.args.slice(1), ['switch', tokenFile]);

  assert.equal(await hasAntigravityBackup({ platform: 'freebsd', runProcess }), false);
  await assert.rejects(switchAntigravityAccount(target, { platform: 'freebsd', runProcess }), /unsupported_platform/);
  await assert.rejects(restoreAntigravityBackup({ platform: 'freebsd', runProcess }), /unsupported_platform/);
});

// The Linux helper against a stand-in secret-tool and pkill: it moves the bytes unchanged, backs up
// the sign-in it replaces, restores it, and ends the hubs; it prints nothing of the token.
test(
  'the Linux helper copies the profile sign-in into the Secret Service item and back',
  { skip: process.platform === 'win32' },
  async t => {
    const dir = await tempDir(t, 'vibe-agy-switch-linux-');
    const bin = path.join(dir, 'bin');
    const store = path.join(dir, 'store');
    await fs.mkdir(bin);
    await fs.mkdir(store);
    await fs.writeFile(
      path.join(bin, 'secret-tool'),
      `#!/bin/bash
set -e
case "$1" in
  lookup) cat "${store}/$3.$5" 2>/dev/null || exit 1 ;;
  store) shift; while [[ "$1" == --* ]]; do shift; done; cat > "${store}/$2.$4" ;;
esac
`,
      { mode: 0o755 }
    );
    await fs.writeFile(path.join(bin, 'pkill'), `#!/bin/bash\necho "$@" >> "${dir}/pkill.log"\n`, { mode: 0o755 });
    const token = path.join(dir, 'antigravity-oauth-token');
    await fs.writeFile(token, '{"token":{"access_token":"new"},"id_token_email":"b@example.com"}');
    await fs.writeFile(path.join(store, 'gemini.antigravity'), '{"token":{"access_token":"old"}}');
    const helper = path.resolve(import.meta.dirname, '../src/launchers/antigravity-credential-linux.sh');
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
    const run = (...args: string[]): string => execFileSync('/bin/bash', [helper, ...args], { env, encoding: 'utf8' }).trim();

    assert.equal(run('status'), '{"ok":true,"hasBackup":false}');
    assert.equal(run('switch', token), '{"ok":true,"backedUp":true,"hubRestarted":true}');
    assert.equal(await fs.readFile(path.join(store, 'gemini.antigravity'), 'utf8'), await fs.readFile(token, 'utf8'));
    assert.equal(await fs.readFile(path.join(store, 'vibe-usage.antigravity-backup'), 'utf8'), '{"token":{"access_token":"old"}}');
    assert.match(await fs.readFile(path.join(dir, 'pkill.log'), 'utf8'), /-TERM -u \d+ -f -- \/agy --hub\( \|\$\)/);
    // From one listed account to another: the app's own sign-in stays the backup.
    const other = path.join(dir, 'other-token');
    await fs.writeFile(other, '{"token":{"access_token":"other"}}');
    assert.equal(run('swap', other), '{"ok":true,"backedUp":false,"hubRestarted":true}');
    assert.equal(await fs.readFile(path.join(store, 'gemini.antigravity'), 'utf8'), '{"token":{"access_token":"other"}}');
    assert.equal(await fs.readFile(path.join(store, 'vibe-usage.antigravity-backup'), 'utf8'), '{"token":{"access_token":"old"}}');
    assert.equal(run('restore'), '{"ok":true,"hubRestarted":true}');
    assert.equal(await fs.readFile(path.join(store, 'gemini.antigravity'), 'utf8'), '{"token":{"access_token":"old"}}');
    assert.equal(run('switch', path.join(dir, 'missing')), '{"ok":false,"error":"token_missing"}');
  }
);

test('Antigravity switch validates account, token presence and helper error codes without leaking details', async t => {
  const dir = await tempDir(t, 'vibe-agy-switch-err-');
  const configDir = path.join(dir, '.antigravity-2');
  const target = account({ id: 'antigravity:profile-2', providerId: 'antigravity', configDir });

  await assert.rejects(switchAntigravityAccount(account({ id: 'claude:a', providerId: 'claude', configDir })), /account_not_found/);
  await assert.rejects(switchAntigravityAccount(account({ id: 'antigravity:local', providerId: 'antigravity' })), /account_not_found/);
  await assert.rejects(switchAntigravityAccount(target, { platform: 'darwin' }), /auth_missing/);

  const tokenFile = antigravityTokenPath(configDir);
  await fs.mkdir(path.dirname(tokenFile), { recursive: true });
  await fs.writeFile(tokenFile, '{}');

  const failing =
    (output: string | Error): RunProcess =>
    () =>
      output instanceof Error ? Promise.reject(output) : Promise.resolve(output);

  await assert.rejects(
    switchAntigravityAccount(target, { platform: 'darwin', runProcess: failing('{"ok":false,"error":"token_missing"}') }),
    /auth_missing/
  );
  await assert.rejects(
    switchAntigravityAccount(target, { platform: 'darwin', runProcess: failing('{"ok":false,"error":"invalid_token"}') }),
    /auth_invalid/
  );
  await assert.rejects(
    switchAntigravityAccount(target, { platform: 'darwin', runProcess: failing('{"ok":false,"error":"backup_failed"}') }),
    /antigravity_switch_failed/
  );
  await assert.rejects(switchAntigravityAccount(target, { platform: 'darwin', runProcess: failing('') }), /antigravity_switch_failed/);
  await assert.rejects(
    switchAntigravityAccount(target, { platform: 'darwin', runProcess: failing('{not json') }),
    /antigravity_switch_failed/
  );
  await assert.rejects(
    switchAntigravityAccount(target, { platform: 'darwin', runProcess: failing('{"ok":"yes"}') }),
    /antigravity_switch_failed/
  );
  await assert.rejects(
    switchAntigravityAccount(target, { platform: 'darwin', runProcess: failing(new Error('raw-secret-stderr')) }),
    (error: unknown) => error instanceof Error && error.message === 'antigravity_switch_failed'
  );
  await assert.rejects(
    restoreAntigravityBackup({ platform: 'darwin', runProcess: failing(new Error('raw-secret-stderr')) }),
    (error: unknown) => error instanceof Error && error.message === 'antigravity_switch_failed'
  );
  assert.equal(await hasAntigravityBackup({ platform: 'darwin', runProcess: failing(new Error('boom')) }), false);
});

test('Antigravity credential helper scripts back up before replacing, check owner SID and never print tokens', async () => {
  const ps1 = await fs.readFile(PS1_SCRIPT, 'utf8');
  assert.ok(ps1.includes(ANTIGRAVITY_KEYRING.target));
  assert.ok(ps1.includes(ANTIGRAVITY_KEYRING.backupTarget));
  for (const required of [/CredReadW/, /CredWriteW/, /CredFree/, /GetOwnerSid/, /Array\]::Clear/, /2560/]) assert.match(ps1, required);
  assert.doesNotMatch(ps1, /Write-Host|Invoke-Expression/i);

  const sh = await fs.readFile(SH_SCRIPT, 'utf8');
  assert.ok(sh.includes(ANTIGRAVITY_KEYRING.macService));
  assert.ok(sh.includes(ANTIGRAVITY_KEYRING.macBackupService));
  assert.match(sh, /add-generic-password -U -s/);
  assert.match(sh, /go-keyring-base64:/);
});

test('Antigravity switch uses the unified OAuth token file when present and prefers it over legacy', async t => {
  const dir = await tempDir(t, 'vibe-agy-switch-unified-');
  const configDir = path.join(dir, '.antigravity-6');
  const unifiedFile = path.join(configDir, ANTIGRAVITY_CLI_SUBDIR, ANTIGRAVITY_UNIFIED_TOKEN_FILE);
  await fs.mkdir(path.dirname(unifiedFile), { recursive: true });
  await fs.writeFile(unifiedFile, JSON.stringify({ token: { access_token: 'unified' }, unified: true }));
  const target = account({ id: 'antigravity:profile-6', providerId: 'antigravity', configDir });

  const passed: string[] = [];
  const runProcess: RunProcess = (_binary, args) => {
    passed.push(args.at(-1) ?? '');
    return Promise.resolve(JSON.stringify({ ok: true, backedUp: false, hubRestarted: true }));
  };

  assert.deepEqual(await switchAntigravityAccount(target, { platform: 'linux', runProcess }), {
    backedUp: false,
    hubRestarted: true
  });
  assert.deepEqual(passed, [unifiedFile]);

  // Even when a legacy file also exists, the unified file takes precedence.
  await fs.writeFile(antigravityTokenPath(configDir), JSON.stringify({ token: { access_token: 'legacy' } }));
  passed.length = 0;
  await switchAntigravityAccount(target, { platform: 'linux', runProcess });
  assert.deepEqual(passed, [unifiedFile]);

  // A 0-byte unified file does not shadow a non-empty legacy token file.
  await fs.writeFile(unifiedFile, '');
  passed.length = 0;
  await switchAntigravityAccount(target, { platform: 'linux', runProcess });
  assert.deepEqual(passed, [antigravityTokenPath(configDir)]);
});
