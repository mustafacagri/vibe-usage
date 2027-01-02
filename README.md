<div align="center">

**English** · [Türkçe](docs/readme/README.tr.md) · [Deutsch](docs/readme/README.de.md) · [Español](docs/readme/README.es.md) · [Français](docs/readme/README.fr.md) · [Italiano](docs/readme/README.it.md) · [Português](docs/readme/README.pt.md) · [Nederlands](docs/readme/README.nl.md) · [Polski](docs/readme/README.pl.md) · [日本語](docs/readme/README.ja.md) · [한국어](docs/readme/README.ko.md) · [简体中文](docs/readme/README.zh.md) · [Русский](docs/readme/README.ru.md)

<img src="assets/icon.png" width="96" alt="" />

# Vibe Usage

**Every AI coding subscription you pay for, in one menu-bar window.**

See how much quota Claude Code, Codex, Cursor, Antigravity and GitHub Copilot have left, and keep working when a limit runs out:
your session continues on another account or tool, without re-explaining the task.

Windows tray · macOS menu bar · Linux tray · 13 languages · no passwords, no tokens stored

**[Download for Windows, macOS and Linux](https://github.com/mustafacagri/vibe-usage/releases/latest)** · Terminal: [`npm install -g vibe-usage-cli`](https://www.npmjs.com/package/vibe-usage-cli)

<img src="docs/media/demo.gif" width="400" alt="Vibe Usage walkthrough: switching accounts, every account side by side, the compact view, Smart Launch and Handover" />

<sub>[Watch in full resolution (MP4)](docs/media/demo.mp4)</sub>

</div>

## Why

If you code with several AI tools, you hit the same wall over and over: the 5-hour limit runs out mid-task, you open
another tool, and you start explaining the task from scratch. Each provider shows its usage somewhere different, if at
all.

Vibe Usage reads the sessions already signed in on your machine and shows every limit side by side: how much is left
and when it resets. When one tool is running low, it starts the next one with verified quota in your project folder,
and writes a briefing of the current session so the new tool can continue where the old one stopped.

## Features

<table>
<tr>
<td width="50%" valign="top">

### Quota at a glance

Every limit of every account: 5-hour and weekly windows, per-model scopes, spend pools. Countdowns show when each one
resets, and a limit that will run out before it resets says when, at the current pace. The last 7 days and the last
24 hours are one click away as charts, and Claude Code and Codex show the tokens they used (today, over the week, by
model) counted from their own logs. When a tool's maker reports a problem on its status page, the card says so: a
slow or failing tool may not be your limit. If a refresh fails, the last reading stays visible and is clearly marked as stale. Unknown numbers are
never shown as a full quota. The tray icon is a ring that fills with what your first tool has left; hover it for every
tool. Show each tool's accounts side by side, order the tools as you like, and switch to a compact view with a small table
per tool: a column per account and a row per limit, so each row compares one limit across accounts. A model group you do not use (Claude's Fable,
an Antigravity group) can be hidden in Settings, and then counts nowhere.
Claude, Codex and Antigravity can show each account's 5-hour and weekly limits in one box (Settings › Accounts; on
for Codex and Antigravity by default): the weekly line sits small under the 5-hour one, and a spent week shows only when it comes back.

</td>
<td width="50%" valign="top">

<img src="docs/media/main.png" width="100%" alt="Quota cards for Claude, Codex, Cursor and Antigravity, with each tool’s accounts side by side" />

<img src="docs/media/compact.png" width="100%" alt="The compact view: a small table per tool, a column per account, a row per limit" />

</td>
</tr>
<tr>
<td valign="top">

### Keep working when a limit runs out

When Claude Code or Codex stops because its account hit the usage limit, the session continues where there is room:
on the same tool's first eligible account in your chosen order (by default, the one with the most quota left),
then, if you allow it, on the next tool in your fallback order.
Opt in and it happens on its own; otherwise it is one click. The trigger is the tool's own "usage limit reached"
record, never a percentage, so two agents never work on the same folder at once. A Claude Code session moves to your
other Claude account **whole** and goes on by itself; other tools get a handover brief (kept out of `git status`).
An account running low offers the same move early, and warns if its session is still running. Antigravity accounts running
low also offer continuing on an eligible sibling account (or the next fallback tool) with a handover
brief, always waiting for your explicit confirmation — Antigravity logins are never rotated silently. When the first
Claude account has quota again, bringing the work back is one click.

If the computer goes down (a restart, a crash, a power cut) while Claude Code sessions are open, they open again where
they left off, on the account they belong to, and a turn that was cut off goes on. Suggested by default, or on its own
if you choose. Sessions you closed yourself stay closed.

### Smart Launch

Picks the first tool in your priority order whose quota is **verified** to have room, then opens it in a new terminal
in the project folder you choose. It names each tool it passed over and why (not signed in, quota spent, not read yet),
and starts the tool on the model you prefer for it, else on the tool's own default. If no tool can be verified, it says
so and starts nothing.

</td>
<td valign="top">

<img src="docs/media/smart-launch.png" width="100%" alt="Smart Launch recommending Codex because Claude's 5-hour limit is nearly spent" />

</td>
</tr>
<tr>
<td valign="top">

### Handover

Choose a session from Claude Code, Codex, Cursor Agent or Antigravity. Vibe Usage summarizes it into
`VIBE_HANDOVER.md` in the project folder: the goal, the latest request, the recent conversation, file references and
Git branch/HEAD metadata. Working-tree changes are not scanned. **Preview brief** shows it before anything is written or started; recognizable secrets are redacted and
the brief is marked as unverified context. Handing over then uses exactly the previewed session and starts the target
tool with a prompt to read the brief. The physical source, account and version stay pinned to the preview, including
sessions relocated into a worktree. A file of your own named `VIBE_HANDOVER.md` is never overwritten; tracked files
or a failed Git exclusion stop the handover. Cursor keeps its own project-trust prompt.

</td>
<td valign="top">

<img src="docs/media/handover.png" width="100%" alt="Handover dialog moving a Claude session to Codex" />

</td>
</tr>
<tr>
<td valign="top">

### Multiple accounts

Claude, Codex and Antigravity keep one sign-in per profile folder. **Add account** creates a new folder and opens the
tool's sign-in there (`~/.claude-*`, `~/.codex-*`, and isolated `~/.antigravity-*` folders via `agy --gemini_dir`);
folders you made yourself are found automatically. Each account is shown by its name: the one you give it, else its
e-mail up to the @ (the address itself is never shown). For
Antigravity, every account is read from its own folder, never through the Antigravity app, so all of them show at once
whoever the app is signed in with; the account the app runs with now is framed. You can manually switch the app's login
to any of them (Windows, macOS, Linux) — the previous OS-keyring entry is backed up first and can be restored anytime,
and `agy --hub` restarts automatically. Pick the primary account, launch Claude Code with a specific account, and set the fallback
order and the preferred model per tool.

Use **Add Codex account** to sign in separately for each account. Vibe Usage starts with the first free
folder from `~/.codex-1`. The standard `~/.codex` login is excluded from work. With no separate profiles,
you can still see its quota. Under **Settings › Accounts › Codex**, turn on **Monitor the default Codex login**
to highlight a matching profile. If you previously disabled the default login, monitoring stays off until you enable it.
While the window is visible, Vibe Usage checks for local login changes every 15 seconds. It never copies
credentials. A signed-out profile needs a fresh sign-in to report live quotas.

Open **Account priority** on a comparison card or go to **Settings › Accounts**. Pick a number to move an account.
Rank 1 is the main account (★). Moving an account immediately selects **Use this order when a limit runs out**.
The default starts with ★ and picks the most remaining quota for handover. **Smart order** ranks eligible accounts
for both launches and handovers. Ties follow the saved order. The manual ranks and ★ survive a switch back.

For Codex with both limits, smart order estimates usable quota as `5h remaining × min(1, weekly remaining / 17)`,
using percentage points. The 17% weekly cost is an estimate. Other tools use their lowest relevant remaining
percentage. A running short window earns a bonus of up to 50%, proportional to the time elapsed. At one hour
to reset, 80% scores 112 with 17% or more weekly, or 56 with 8.5% weekly. An idle or missing clock adds nothing.
The score is then multiplied by the size of the plan, so 30% of a 20x plan goes ahead of a full Plus. Claude reports
its size. For the others it is an estimate (Codex Plus 1, Pro 5, 20 or 50; Antigravity Pro 1, Ultra 5). Free accounts
always come last and are used only when no paid account can take the work.
The order updates on quota refresh. Profiles below the launch threshold follow eligible ones. Exhausted profiles
come next, ordered by when all blocking limits reset. Unverified profiles come last. An idle Codex 5h window
shows a pause while the weekly quota is spent. The effective order is available to readers of
`settings.json` such as the Vibe Usage order option in vibe-skills. `status --json` includes `smartOrder` in smart mode.

Each relevant limit must be verified above 5%. A stopped session also needs 20% capacity, measured in smart
mode before the time bonus and otherwise against each limit. Profiles sharing the spent Codex quota are skipped.
Choose the automatic continuation scope in **Settings › Automation**. Changing the order leaves running sessions alone.

A green frame marks a profile whose verified account matches the monitored `~/.codex` login.
Changing priority leaves the desktop and plain CLI logins alone. Signing in to the same account
in two folders gives them the same quota. It adds no extra capacity.

A sign-in not finished within ten minutes takes the account off again, and the next account reuses its folder.
Each account can be read less often than the refresh interval (Settings › Accounts, the account's ⋯ menu: 5 minutes to
24 hours); one whose
shown limits are all spent is read hourly on its own, and at once when its limit resets. Accounts read together start a
few seconds apart. A 5-hour window that has not started says **Not started** instead of counting down: it starts at the
account's first use. The app starts such a window of a Claude, Codex or Antigravity account as soon as it sees one (each
Antigravity model group on its own; a group you hid only when Settings asks for it; not while that group's limit is spent) with a one-line
request in the lightest model the account lists (`claude -p` / `codex exec` / `agy -p`, not kept in their history). The
clock then runs while nobody works, so when you sit down the window resets sooner; Settings → Automation turns this off.

</td>
<td valign="top">

<img src="docs/media/settings.png" width="100%" alt="Settings, Accounts tab: each tool with its accounts on one line each, its default model and the limits it shows" />

</td>
</tr>
</table>

### Settings, history and diagnostics

<table>
<tr>
<td width="33%" valign="top"><img src="docs/media/settings-general.png" width="100%" alt="Settings, General tab: notifications, quiet hours, the window and the app" /></td>
<td width="33%" valign="top"><img src="docs/media/settings-continue.png" width="100%" alt="Settings, Automation tab: when a limit runs out, the fallback order, the main account, restarts, idle windows and projects" /></td>
<td width="33%" valign="top"><img src="docs/media/settings-data.png" width="100%" alt="Settings, Data tab: handover history, diagnostics, export, import, restore and reset" /></td>
</tr>
<tr>
<td valign="top"><b>General:</b> open at login, notifications at your low-quota line, quiet hours, accounts side by side and the update check.</td>
<td valign="top"><b>When a limit runs out:</b> only suggest, continue on the tool's other accounts, or then on the other tools in fallback order; per project as well.</td>
<td valign="top"><b>Data:</b> handover history, diagnostics, export and import of the settings, removed accounts back, and a reset.</td>
</tr>
</table>

- **When a limit runs out** (Settings): *only suggest it*, *continue with the tool's other accounts*, or *then also with
  the other tools, in fallback order*. **When the main account has quota again**, work that moved off it can go back
  (off, ask, or on its own once the session is idle). **When the computer goes down**, open Claude Code sessions can
  open again where they left off.
- **Home order and fallback order** are separate: the order of the tool cards in Settings › Accounts (moved with their
  arrows) is how tools are listed in the window and the tray; the fallback order in Settings › Automation is which tool
  takes over next. A card's **Model** sets the model Smart Launch and handover start that tool with; left at *Default*,
  Smart Launch uses the tool's own default and handover the closest match to the session's model.
  The eye on each card hides the tool: it leaves the window and the tray, its quota is no longer read and it raises no
  alerts. Handover and the command line still use it. One tool always stays visible.
- **Project preferences** (Settings): give a folder its own tool, model, account and automatic continuation. They narrow
  what Smart Launch and continuation pick, never replace the verified-quota check, and a project set to *off* stays off
  even when continuation is on globally.
- **Notifications**: choose the low-quota line and quiet hours (they may cross midnight). Quiet hours skip notifications
  (they are not sent later); quota is still read, work still continues and suggestions wait in the window.
- **Handover history** lists each continuation with its project, route and outcome. A failed one can be tried again,
  checked against current quota first.
- **Diagnostics** shows, per tool, whether it is installed, each account's state and freshness, and the next step,
  plus the latest unexpected errors (what failed and the system's error code, never the error's text) and each time the
  window stopped responding for 2 seconds or more. **Copy report**
  gives a version without names, e-mail addresses or folders, ready for an issue.
- **Backup and restore**: export, import or reset the settings. Every save keeps the previous good copy; a damaged
  settings file is restored from it (and kept aside), and a file written by a newer version is never overwritten.

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/history.png" width="100%" alt="Handover history: work moved from one Claude account to the other, then to Codex, and a failed start with Try again" /></td>
<td width="50%" valign="top"><img src="docs/media/diagnostics.png" width="100%" alt="Diagnostics: every tool installed and each account live, with Copy report and Save report" /></td>
</tr>
</table>

## Supported tools

| Tool        | Where the quota comes from                                              | Sessions for handover                   | Launch                                 |
| ----------- | ----------------------------------------------------------------------- | --------------------------------------- | -------------------------------------- |
| Claude Code | The profile's OAuth usage endpoint (Keychain on macOS)                  | `~/.claude/projects`                    | `claude` CLI with the chosen profile   |
| Codex       | The installed CLI's app-server rate-limit methods                       | `~/.codex/sessions`                     | `codex` CLI                            |
| Cursor      | The signed-in session's usage summary                                   | Cursor Agent CLI chats (`~/.cursor/chats`) | `cursor-agent`, otherwise the app      |
| Antigravity | `agy usage` for each isolated `~/.antigravity-*` profile; the local `agy --hub` service only says which account the app runs with | `~/.gemini/antigravity`, `antigravity-cli`, `antigravity-ide` & isolated profiles | Antigravity app (manual account switch) |
| GitHub Copilot | GitHub's Copilot usage endpoint, with the GitHub CLI's sign-in       | none                                    | none: only its quota is shown          |

Codex quota and history are tied to the signed-in account. Duplicate profiles show that they share quota.
When Codex reports earned resets, the account panel shows the available count and asks before spending one.
For Claude, the panel opens Claude’s official Usage settings to check and use any reset.

Model lists come from each tool's own data: Claude Code aliases and the models you used, the Codex model cache, and
`cursor-agent --list-models` (cached for 24 hours).

Cursor's quota is read from the Cursor app's database when unencrypted and from the Cursor Agent CLI's session (macOS
Keychain or `~/.cursor/auth.json` on macOS, `%APPDATA%\Cursor\auth.json` on Windows). **Sign in** runs `cursor-agent login`
when the CLI is installed, or opens the Cursor app otherwise.

GitHub Copilot's quota is read with the token the GitHub CLI uses: `GH_TOKEN` or `GITHUB_TOKEN` when set, otherwise
`gh auth token`. The token goes only to `api.github.com/copilot_internal/user`. GitHub does not document that
endpoint, so it may change without notice; the card then reports an unexpected answer instead of guessing. The card
appears once such a sign-in exists, and without a GitHub sign-in nothing is shown. Copilot is not a handover or
fallback target: the app starts nothing in it.

## Privacy and safety

- **Your sign-ins stay as they are.** It uses the sessions that already exist. It never asks for a password, never
  stores refresh tokens in its own data, never signs you out silently, and never interrupts busy work. Existing
  credential documents are read in memory; the renewal check inspects whether a refresh token exists. When work may move
  between accounts on its own, an expired Claude Code sign-in is renewed by Claude Code itself: one minimal Haiku request
  (one word, no tools, nothing saved), at most every 30 minutes per account. Antigravity profiles (`~/.antigravity-*`)
  are renewed by `agy` itself when their quota is read. Manually switching
  the active Antigravity login backs up the previous OS-keyring entry first so you can restore it anytime (not when it
  is a listed account, which its own switch brings back: the backup keeps the app's own sign-in). Continuing a
  Claude Code session on another account copies its transcript into that account's profile folder; the original is left
  as it is.
- **Few endpoints.** Quota requests go only to the Anthropic, Cursor and GitHub Copilot usage endpoints, with TLS
  verification on; Antigravity quota is read by `agy` itself, and its plan name from `cloudcode-pa.googleapis.com` (the
  renewals above go through Claude Code and `agy`). Every five minutes the app reads the status pages of Claude, OpenAI, Cursor and GitHub (public
  JSON, no sign-in sent); Settings → General turns this off. Codex is read locally; starting an idle Claude, Codex or
Antigravity account's 5-hour window sends one short request through `claude -p`, `codex exec` or `agy -p` (Settings →
Automation turns this off). Once a day the app asks GitHub for its latest release (Settings → General
  turns this off). An installed Windows copy then downloads a new version itself, only from this repository's
  releases, checks it against the release's SHA-512 checksums (and, for a signed release, its publisher), and installs
  it only when you click **Restart to update**.
- **Local data, no saved credentials.** Settings live in `%APPDATA%\Vibe Usage\settings.json` (Windows) or
  `~/Library/Application Support/Vibe Usage/settings.json` (macOS), with `settings.json.bak` (the previous good copy)
  and, if the file was ever damaged, `settings.json.damaged-<time>`. Next to them, `history.json` keeps a week of quota
  percentages for the chart and the forecast (numbers only), `token-usage.json` the token counts read from Claude Code's and Codex's own logs (numbers, model names and the log
  files' paths; never the conversations), `measurements.json` each account's last good reading (its
  limits, percentages, reset times, plan and sign-in address, for Antigravity the model ids the account may use (`agy models`, listed
  daily and again when its plan changes), and when the app reads it again, shown as stale after a restart until a fresh read), and `continuity.json`
  the handover history: project folders, tool and account ids, session ids and outcomes, never conversation text,
  tokens or e-mails. Settings can include account email labels and local paths. The local
  `settings.json.lock.sqlite` coordinates writes from the desktop app and CLI. A save cut short by a crash or power cut
  can leave a temporary `.<file>.<id>.tmp` beside its file; the app removes these when it starts. A handover brief
  contains redacted conversation text; review it because unknown secret formats cannot be guaranteed to be removed.
- **A locked-down app.** The window is sandboxed with a strict CSP, cannot navigate or open other windows, and only
  answers its own page. Electron fuses disable `runAsNode`, `NODE_OPTIONS` and the inspector, and enforce ASAR
  integrity.

See [Privacy and local data](docs/PRIVACY.md) for storage, sharing and redaction limits. Found a security issue?
Please report it privately as described in [SECURITY.md](SECURITY.md).

## Install

### Windows

Download `Vibe-Usage-<version>-win-setup.exe` from the [latest release](https://github.com/mustafacagri/vibe-usage/releases/latest) and
run it: it installs for your user only (no administrator rights). A supported signed installation downloads an update
when you click **Download**, then installs it only when you choose **Restart to update**. Or take the portable
`Vibe-Usage-<version>-win-x64.zip` (or `-arm64`), unzip it and run `Vibe Usage.exe`; a portable copy links to the
release page when there is a new version. Either way it lives in the system tray.

Unless a release says it is signed, the app is not code-signed, so on first launch Windows SmartScreen may say **Windows protected your PC**. Click **More info**, then **Run anyway**.

Claude Code and Codex are found whether they were installed with their own installers or with npm. Sign-ins and
launches open through Windows PowerShell; if a security policy or an antivirus program does not let the app start it,
the app says so, and you can sign in from your own terminal instead.

### macOS

Download `Vibe-Usage-<version>-mac-arm64.dmg` (Apple silicon) or `-mac-x64.dmg` (Intel) from the
[latest release](https://github.com/mustafacagri/vibe-usage/releases/latest), open it and drag **Vibe Usage** to
Applications. The app is not signed with an Apple Developer ID yet, so Gatekeeper blocks the first launch: open
**System Settings › Privacy & Security** and click **Open Anyway**, or run:

```sh
xattr -dr com.apple.quarantine "/Applications/Vibe Usage.app"
```

To skip that step, build it yourself. You only need Node.js 24:

```sh
git clone https://github.com/mustafacagri/vibe-usage.git && cd vibe-usage
npm ci
npm run build:mac
cp -R "release/mac-arm64/Vibe Usage.app" /Applications/
```

On an Intel Mac the folder is `release/mac`. An app you build yourself is not quarantined and opens directly.

macOS lets only a signed app replace itself, so until releases are signed a new version is installed the same way:
when one is out, the app's **Download** button fetches the disk image for your Mac.

### Linux

Download `Vibe-Usage-<version>-linux-amd64.deb` from the [latest release](https://github.com/mustafacagri/vibe-usage/releases/latest)
and install it with `sudo apt install ./Vibe-Usage-<version>-linux-amd64.deb`, or take the
`Vibe-Usage-<version>-linux-x86_64.AppImage`, make it executable and run it. The app lives in the system tray and can be
pinned to the dock. Settings are kept in `~/.config/Vibe Usage/settings.json`.

GNOME shows tray icons only with the AppIndicator extension (Ubuntu ships it enabled). Linux packages are x64 only and
not updated by the app itself: download the new package when the app links to the release page. Cursor's quota is not
read on Linux yet.

## Command line

The same data is available in the terminal on Windows and macOS, with or without the desktop app. It needs Node.js 24
or later and reads the same signed-in sessions as the app; when both are installed they share settings and language.

```sh
npm install -g vibe-usage-cli
vibe-usage status
```

<img src="docs/media/cli.png" width="640" alt="vibe-usage status in a terminal: every window of two Claude, two Codex, one Cursor and two Antigravity accounts" />

```sh
vibe-usage status [--json]   # every account's quota once; --json for scripts
vibe-usage watch             # the same, refreshed until Ctrl+C
vibe-usage run <claude|codex|cursor> [--account ID] [--cwd PATH] [--model MODEL] [--dry-run]
vibe-usage handover [--from TOOL] [--to TOOL] [--session ID] [--cwd PATH]
vibe-usage help
```

To try it without installing, run `npx vibe-usage-cli status`.

`run` starts the tool in this terminal with an account whose quota is verified; otherwise name one with `--account`
(the IDs are in `status --json`). `--dry-run` prints the account and the command without starting anything.
`handover` writes `VIBE_HANDOVER.md` for the folder's latest session (or `--session`) and opens the target tool with
it.

## Development

TypeScript in strict mode on Node.js 24 (the version Electron 44 embeds). Tests, the CLI and scripts run straight from
the `.ts` sources; the app is compiled to `build/`.

```sh
npm ci
npm start              # build and run the app
npm test               # unit and integration tests
npm run test:coverage  # the same, with the coverage gates CI enforces
npm run lint           # ESLint with type information
npm run format         # Prettier
npm run ui-check       # renders the built UI in all 13 languages and checks that every text fits
npm run media          # regenerates the screenshots and the walkthrough in docs/media (needs ffmpeg)
npm run build:win      # or build:mac
```

| Folder                                                | Runs in       | Contains                                               |
| ----------------------------------------------------- | ------------- | ------------------------------------------------------ |
| `src/shared`                                          | anywhere      | provider catalog, data types, IPC contract, i18n       |
| `src/ui`                                              | the window    | the interface                                          |
| `src/core`, `src/providers`, `src/main`, `src/cli.ts` | Node/Electron | service, provider adapters, main process, CLI          |
| `test`, `scripts`                                     | Node          | type-checked only, never compiled                      |

`VIBE_DATA_DIR` moves the settings folder. `VIBE_CLAUDE_BINARY`, `VIBE_CODEX_BINARY`, `VIBE_CURSOR_AGENT_BINARY` and
`VIBE_AGY_BINARY` point at specific CLI binaries. Tests never start a real tool or read real accounts.

### ResetLanded measurement device

Desktop measurement is off by default. It is only for the operator of ResetLanded. Ordinary installs and the CLI
do not create reset archives or contact ResetLanded for measurements. See [Privacy and local data](docs/PRIVACY.md).

On the operator's desktop, `VIBE_RESETLANDED_DEVICE_FILE` holds an absolute path such as
`/home/operator/.config/resetlanded/device`. Keep this file outside the repository and the app data folder.
Only the operator should have access. On POSIX, use a regular file owned by the current user with mode `0600`.
The operator supplies one line containing the positive decimal key version, a colon and a random 32-byte key
encoded as 64 lowercase hex characters. Never put the key itself in a command, environment variable or settings.
Start the desktop process with the path set. Missing or invalid configuration leaves measurement off.
To disable measurement, quit and restart without the variable. For rotation, provision the new version at the
server, replace the private file, restart the desktop and retire the old version at the server. Revoke a
compromised version immediately. Changing the version drops pending local confirmation evidence.
The delivery queue and active monitoring schedule survive rotation.

In Diagnostics, `resetSetup` indicates invalid credentials, file access or unreadable state. `resetHistory` and
`resetTracking` indicate a local storage failure. Check permissions and disk space. `resetFeed` indicates that
the list or a scheduled check could not be updated. `resetInterrupted` retains pending messages for retry.
For `resetBlocked`, check the server rejection and device authorization before restarting.

## Limitations

- The macOS build is not notarized (see [macOS](#macos)).
- Antigravity's session model comes from an undocumented local record; if it cannot be read, the model is left blank.
- Cursor IDE (Composer) chats cannot be handed over; only Cursor Agent CLI sessions are read.

## License

[MIT](LICENSE)
