# Privacy and local data

This document describes the current source. Older downloaded releases may behave differently.

## Credentials and network access

Vibe Usage reads the tools' existing local sign-ins, including credential documents that can contain both access and
refresh tokens. The renewal checks inspect whether a refresh token is present. Vibe Usage does not implement OAuth
refresh itself, embed or extract any provider's OAuth client secret, copy refresh tokens into its settings/history, or
send them to a Vibe Usage service. When enabled, Claude renewal is delegated to Claude Code through a minimal Haiku
request, at most once per account every 30 minutes. Every Antigravity account is an isolated profile (`~/.antigravity-<n>`). Adding one runs
`agy --gemini_dir=<profile>` with `WSL_INTEROP=1`, so `agy` keeps that sign-in in its own file
(`<profile>/antigravity-cli/antigravity-oauth-token-unified` on `agy` 1.5.32+, or `antigravity-oauth-token`) and not in the OS keyring. Its quota is read by running
`agy --gemini_dir=<profile> usage --json` with the same setting; `agy` renews the profile's access token itself when it
has expired. Note that `WSL_INTEROP=1` uses `agy`'s unofficial file-storage fallback, so the token file written by
`agy` lives in that private profile directory on disk rather than the OS keyring. Quota is never read through the
Antigravity app, which holds one sign-in at a time; the app's local `agy --hub` service is asked only which account it
runs with.

Switching the active Antigravity sign-in is strictly manual and requires explicit confirmation. When you choose to
switch to an isolated Antigravity profile, Vibe Usage runs a platform helper script that copies the existing OS-keyring
entry (`gemini:antigravity` in Windows Credential Manager; service `gemini`, account `antigravity` in macOS Keychain
and in the Linux Secret Service) into a separate OS-keyring backup entry (`vibe-usage:antigravity-backup` on Windows;
service `vibe-usage`, account `antigravity-backup` on macOS and Linux) before replacing the active entry, then restarts
your user's local `agy --hub` processes (on Linux each Antigravity window starts its own again). When the active entry
is one of the listed profiles (which their own switch brings back), the backup is left as it is, so it keeps the
sign-in the app had of its own.
Token bytes are never written to `settings.json`, logs, or Node.js memory during switch or restore, and you can restore
the previous sign-in at any time. Running Antigravity IDE sessions keep their previous sign-in in memory until
restarted.

Anthropic, Cursor, GitHub Copilot and isolated Antigravity quota requests verify TLS. The Copilot request carries the
GitHub token the GitHub CLI would use (`GH_TOKEN`, `GITHUB_TOKEN` or `gh auth token`), only to `api.github.com`; the
token is not stored. Codex uses its local CLI. Antigravity quota comes from `agy usage` run for each profile (`agy`
itself asks Google); the plan name comes from `cloudcode-pa.googleapis.com` (`:loadCodeAssist`) with the profile's
access token in memory. The local `agy --hub` service, after process and port checks, is asked only which account it
runs with. GitHub release checks
can be disabled. Downloading an update and restarting to install it are separate user actions. Supported installed
builds verify update checksums and publisher signatures; unsigned development builds and portable archives keep the
release-page route.

Every five minutes the app also reads the public status pages of Claude, OpenAI, Cursor and GitHub (JSON, no sign-in
or account data sent) to tell when a tool's service has a problem. Settings → General turns this off.

When a Claude, Codex or Antigravity account's 5-hour window has not started, the app starts it (each Antigravity model group on its
own; a group hidden in Settings only when Settings → Automation asks for it; not while that group's limit is spent), at most once per
window. It sends one request for each, signed in as that account, with
the one-line prompt "Reply with the single word OK." and the lightest model the account lists, from an empty temporary
folder that is removed afterwards:

- Claude: `claude -p` with the smallest model, no tools and no MCP servers, not saved as a session (the same request
  that renews an expired sign-in).
- Codex: `codex exec`, ephemeral (no session is kept), without the user's Codex config and rules, read-only.
- Antigravity: `agy -p` in plan mode; agy saves every conversation, so the app deletes this one right after
  (`agy conversations clean`, then its folder under `brain/`).

The request goes to Anthropic, OpenAI or Google like any request of that tool and uses a very small part of that account's quota.
Settings → Automation turns this off.

## ResetLanded operator device

Only a desktop started with a valid, separately provisioned [device file](../README.md#resetlanded-measurement-device)
collects reset measurements. It reads the public announcement list from `https://resetlanded.com/api/v1/announcements`
at startup, on resume and every minute. An active announcement or unusual refill can trigger two-minute quota checks,
including spent accounts. Hidden tools are excluded from automatic reset checks and delivery. Their pending
messages can be delivered when shown again.

The device posts signed messages to `https://resetlanded.com/api/v1/measurements`. Payloads contain the platform,
event type, event references, timestamps and aggregate counts. Authentication headers carry a key version,
timestamp, random request nonce and signature. No account identifiers, email addresses, quota percentages or
device key are sent. The receiving server can see the network address.

Two additional files live in the app data folder. `reset-history.json` keeps up to a week of anonymous timing
series and available reset credit counts, pruned on measurement. `reset-tracking.json` holds the public feed,
tracking windows, check schedules, health and a persistent queue of pending messages. A successful feed
refresh retains expired announcements for up to one more day to distinguish overlapping events. These
records cannot trigger checks or notifications.

While confirmation is pending, the tracking file also holds an encrypted checkpoint for that platform. It
contains the open rollout, its last aggregate and announcement scope, limit windows, plan, timing, credit
counts and a full/used flag. No quota percentage, account name, email address or account ID is saved in
either measurement file. Each profile's set of limits is encrypted with a fresh random IV and a separate
local key derived from the device key. Opening it requires the same profile and verified provider login
from a fresh read. Login details are supplied in memory as authenticated context. They are never included
in the saved data. A missing limit can resume its history when that window returns. Reading a different
limit cannot confirm a refill.

Completion removes the checkpoint in the same write as the observation. Expired checkpoints and those from
an earlier key version are ignored on startup and pruned on the next schedule update. The regular app records
below are separate. Disabling the device leaves the two files on disk.

## What is written locally

Settings live in `%APPDATA%\Vibe Usage` on Windows and `~/Library/Application Support/Vibe Usage` on macOS.
They can contain account names, email labels and profile/project paths, so these files are personal data even though
the app does not save credentials there. The main files are:

| File | Contents |
| --- | --- |
| `settings.json`, `.bak`, `.damaged-<time>` | Preferences, account metadata, previous or damaged settings |
| `settings.json.lock.sqlite` | A local process lock for settings transactions; no credential store |
| `history.json` | Quota percentages over the last week |
| `token-usage.json` | Token counts per response read from Claude Code's and Codex's logs (time, model name, counts) with the log files' paths and read positions; no conversation text |
| `measurements.json` | Last known limits, percentages, reset times and plan, the address each account was signed in as (only its part before the @ is ever shown), the model ids an Antigravity account may use, and when each is read next; unverified after restart |
| `continuity.json` | Project/tool/account/session identifiers, process evidence and transition outcomes |
| Project `VIBE_HANDOVER.md` | A redacted, bounded conversation summary and local project metadata |

Continuing Claude Code on another account copies the full session transcript into that profile. The transcript may
contain sensitive conversation content; it is not the redacted handover brief. The original transcript is retained.
The app uses private file modes where the operating system supports them; these files are not encrypted by the app.

## Handover boundaries

Preview shows what will be shared with the target tool. The selected physical session, account, canonical project
and source version are pinned; a changed or ambiguous source requires another preview. Imported goals, requests,
file references and conversation excerpts are quoted as untrusted context. They cannot be assumed safe instructions.

The sanitizer covers known token formats and sensitive-key assignments, including short, numeric and multiline
values. It cannot recognize every possible secret or instruction. If a sensitive structured value cannot be safely
handled, execution stops and asks for source review. Review a manual preview before sharing; automatic handovers
cannot provide that human review and should be enabled only for projects whose conversation may be shared with
the selected tools. The target tool's own network and data policies apply when it reads the brief.

Git context is limited to branch/HEAD metadata from a Git executable resolved outside the project. Preview does not
run `git status`, `git diff` or `git log`, inspect working-tree contents, or invoke project clean filters for that
context. A Git-tracked `VIBE_HANDOVER.md` is rejected before writing. For an untracked brief, execution must verify a
local exclusion before writing; an exclusion failure stops the operation. This does not prevent a later deliberate
`git add -f`, cloud folder synchronization or another program from copying the file. A user-created file or symlink
at that path is not overwritten. Cursor launches retain Cursor's own trust prompts.

The renderer is sandboxed, has a strict CSP and a restricted IPC surface. These controls do not make an untrusted
project or a downstream AI tool safe to run with arbitrary permissions.

Report vulnerabilities privately through [SECURITY.md](../SECURITY.md).
