// Regenerates the README media from the built UI and invented demo accounts: screenshots, and a
// walkthrough recorded frame by frame and encoded with ffmpeg (from PATH, or the FFMPEG variable).
// Usage: npm run media [-- --screenshots]   Output: docs/media/ (with --screenshots, no walkthrough)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow } from 'electron';
import { renderSnapshot } from '../../src/cli.ts';
import { translator } from '../../src/shared/i18n/index.ts';
import { capture, isNumber, openFixtureWindow, quiet, ROOT, run, runFor, serveFixture, settle } from '../fixture-app.ts';
import { diagnostics, MODELS, PROJECT_DIR, sessions, SMART_LAUNCH, snapshot, transitions } from './demo.ts';

const OUT_DIR = path.join(ROOT, 'docs', 'media');
const FFMPEG = process.env.FFMPEG ?? 'ffmpeg';
const WIDTH = 430;
const HEIGHT = 860;
// The compact view's rows hold an account's name, bar, reset and next limit side by side.
const COMPACT_WIDTH = 500;
// Settings, a screenshot per tab: the general options, what runs on its own, the data tools, and
// the accounts (several of each tool, the main one starred).
const SETTINGS_PARTS = [
  ['settings-general', '#tab-general'],
  ['settings-continue', '#tab-automation'],
  ['settings-data', '#tab-data'],
  ['settings', '#tab-accounts']
] as const;
// Screenshot, the button that opens it and its dialog.
const SETTINGS_DIALOGS = [
  ['history', '#transitions-button', '#transitions-dialog'],
  ['diagnostics', '#diagnostics-button', '#diagnostics-dialog']
] as const;
const SETTLE_MS = 600;
// Pause between captures; capturing itself takes about as long again.
const FRAME_GAP_MS = 40;
const GIF = { width: 480, fps: 12, colors: 128 };

serveFixture({
  snapshot: () => snapshot('en'),
  models: MODELS,
  smartLaunch: SMART_LAUNCH,
  sessions,
  projectDir: PROJECT_DIR,
  transitions,
  diagnostics
});

async function screenshot(win: BrowserWindow, name: string, height = HEIGHT, width = WIDTH): Promise<void> {
  win.setContentSize(width, height);
  await settle(SETTLE_MS);
  fs.writeFileSync(path.join(OUT_DIR, `${name}.png`), (await capture(win)).toPNG());
  win.setContentSize(WIDTH, HEIGHT);
}

// Clicks the element and waits for the window to settle.
const press = async (win: BrowserWindow, selector: string): Promise<void> => {
  await run(win, `document.querySelector(${JSON.stringify(selector)}).click()`);
  await quiet(win);
};

// Accounts side by side, switched on or off in Settings as a user would.
async function toggleCompare(win: BrowserWindow): Promise<void> {
  await press(win, '#settings-button');
  await press(win, '#compare-accounts');
  await run(win, "document.querySelector('#settings-dialog').close()");
  await quiet(win);
}

async function screenshots(win: BrowserWindow): Promise<void> {
  // Every account of each tool, side by side.
  await toggleCompare(win);
  await screenshot(win, 'main', await runFor(win, 'document.documentElement.scrollHeight', isNumber));
  await toggleCompare(win);
  // One line per account, wide enough for the longest account name; the window is as tall as
  // its rows at that width.
  await press(win, '#compact-button');
  win.setContentSize(COMPACT_WIDTH, HEIGHT);
  // The page learns its new width a moment later: measured before, the rows are still wrapped.
  const rowsBottom = `new Promise(resolve => {
    const measure = () => innerWidth === ${COMPACT_WIDTH}
      ? resolve(Math.ceil(document.querySelector('#providers').getBoundingClientRect().bottom) + 12)
      : setTimeout(measure, 20);
    measure();
  })`;
  await screenshot(win, 'compact', await runFor(win, rowsBottom, isNumber), COMPACT_WIDTH);
  await press(win, '#compact-button');
  await press(win, '#smart-launch-btn');
  await screenshot(win, 'smart-launch');
  await run(win, "document.querySelector('#smart-launch-dialog').close()");
  // Handover with a session chosen and its brief previewed.
  await press(win, '#handover-btn');
  await run(
    win,
    "(() => { const select = document.querySelector('#handover-session-select'); select.value = 'csv-export'; select.dispatchEvent(new Event('change', { bubbles: true })); })()"
  );
  await quiet(win);
  await press(win, '#handover-preview-btn');
  await screenshot(
    win,
    'handover',
    await runFor(
      win,
      "(() => { const d = document.querySelector('#handover-dialog'); return window.innerHeight + Math.max(0, d.scrollHeight - d.clientHeight); })()",
      isNumber
    )
  );
  await run(win, "document.querySelector('#handover-dialog').close()");
  // Settings, tab by tab.
  await press(win, '#settings-button');
  for (const [name, tab] of SETTINGS_PARTS) {
    await run(win, `document.querySelector(${JSON.stringify(tab)}).click()`);
    await screenshot(win, name);
  }
  // Next time Settings opens on its first tab, as the walkthrough expects.
  await run(win, "(() => { document.querySelector('#tab-general').click(); document.querySelector('#settings-dialog').close(); })()");
  await quiet(win);
  // The handover history and the diagnostics, which Settings opens.
  for (const [name, button, dialog] of SETTINGS_DIALOGS) {
    await press(win, button);
    await screenshot(win, name);
    await run(win, `document.querySelector(${JSON.stringify(dialog)}).close()`);
    await quiet(win);
  }
}

// The CLI's own `status` output for the demo accounts, in a terminal window.
const CLI_WIDTH = 760;
async function cliScreenshot(): Promise<void> {
  const output = renderSnapshot(snapshot('en'), { t: translator('en'), locale: 'en' });
  const escape = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  // Tool names (the unindented lines) stand out as a terminal shows headings in bold.
  const body = output
    .split('\n')
    .map(line => (line && !line.startsWith(' ') && line === line.toUpperCase() ? `<b>${escape(line)}</b>` : escape(line)))
    .join('\n');
  const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#0d1117">
<div style="margin:18px;border:1px solid #30363d;border-radius:10px;overflow:hidden;font:13px/1.55 Consolas,Menlo,monospace;color:#c9d1d9">
<div style="background:#161b22;padding:9px 14px;color:#8b949e;border-bottom:1px solid #30363d">Terminal</div>
<pre style="margin:0;padding:14px 18px;white-space:pre-wrap"><span style="color:#7ee787">$</span> vibe-usage status\n${body}</pre></div></body>`;
  const win = new BrowserWindow({ show: false, width: CLI_WIDTH, height: 900, useContentSize: true, backgroundColor: '#0d1117' });
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  // As tall as the terminal box and its margin (the page itself fills the window).
  win.setContentSize(
    CLI_WIDTH,
    await runFor(win, 'Math.ceil(document.body.firstElementChild.getBoundingClientRect().bottom) + 18', isNumber)
  );
  await settle(SETTLE_MS);
  fs.writeFileSync(path.join(OUT_DIR, 'cli.png'), (await capture(win)).toPNG());
  win.destroy();
}

// Captures never include the system pointer, so the walkthrough draws one.
const POINTER = `(() => {
  const pointer = document.createElement('div');
  pointer.id = 'demo-pointer';
  pointer.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M4 2l15 11-6.5 1 3.8 7.4-2.6 1.3-3.8-7.5L5 20z" fill="#fff" stroke="#000" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  Object.assign(pointer.style, {
    position: 'fixed', left: '330px', top: '600px', zIndex: 2147483647, pointerEvents: 'none',
    transition: 'left .7s ease-in-out, top .7s ease-in-out, transform .12s', filter: 'drop-shadow(0 1px 2px rgba(0,0,0,.5))'
  });
  document.documentElement.append(pointer);
})()`;

function walkthroughSteps(win: BrowserWindow) {
  const js = (script: string) => run(win, script);
  const pointAt = async (selector: string) => {
    await js(`(() => {
      const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      const pointer = document.getElementById('demo-pointer');
      pointer.style.left = box.left + box.width / 2 + 'px';
      pointer.style.top = box.top + box.height / 2 + 'px';
    })()`);
    await settle(850);
  };
  const click = async (selector: string) => {
    await pointAt(selector);
    await js(`document.getElementById('demo-pointer').style.transform = 'scale(.8)'`);
    await settle(130);
    await js(`document.getElementById('demo-pointer').style.transform = ''`);
    await js(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await settle(250);
  };
  // Native select pop-ups are not captured; the choice is made as the change a user would cause.
  const choose = async (selector: string, value: string) => {
    await pointAt(selector);
    await js(`(() => {
      const select = document.querySelector(${JSON.stringify(selector)});
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await settle(900);
  };
  const scrollTo = async (target: number, ms: number) => {
    await js(`(() => {
      const start = scrollY, began = performance.now();
      const step = time => {
        const k = Math.min(1, (time - began) / ${ms});
        const eased = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
        scrollTo(0, start + (${target} - start) * eased);
        if (k < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    })()`);
    await settle(ms + 150);
  };

  return async () => {
    await settle(1500);
    // Claude's personal 5-hour window is nearly spent; the work account still has room.
    const picker = (providerId: string) => `.provider[data-provider="${providerId}"] .account-picker`;
    await choose(picker('claude'), 'claude:work');
    await settle(800);
    await choose(picker('claude'), 'claude:default');
    await settle(500);
    await choose(picker('codex'), 'codex:work');
    await settle(900);
    await choose(picker('codex'), 'codex:default');
    await settle(400);
    // Every account at once: side by side, switched on in Settings.
    await click('#settings-button');
    await settle(700);
    await click('#compare-accounts');
    await settle(500);
    await js("document.querySelector('#settings-dialog').close()");
    await settle(900);
    await js(`document.getElementById('demo-pointer').style.top = '760px'`);
    await scrollTo(await runFor(win, 'document.documentElement.scrollHeight - innerHeight', isNumber), 3600);
    await settle(1200);
    await scrollTo(0, 1800);
    await settle(400);
    await click('#settings-button');
    await settle(400);
    await click('#compare-accounts');
    await js("document.querySelector('#settings-dialog').close()");
    await settle(600);
    // One line per account.
    await click('#compact-button');
    await settle(2200);
    await click('#compact-button');
    await settle(700);
    await click('#smart-launch-btn');
    await settle(2600);
    await click('#sl-cancel-btn');
    await settle(400);
    await click('#handover-btn');
    await settle(900);
    await choose('#handover-session-select', 'csv-export');
    await choose('#handover-to', 'codex');
    await settle(400);
    await pointAt('#handover-execute-btn');
    await settle(1800);
    await click('#handover-cancel-btn');
    await settle(1200);
  };
}

// Captures frames while the steps run and returns an ffmpeg concat list that keeps each frame
// on screen for as long as it really was.
async function record(win: BrowserWindow, framesDir: string, steps: () => Promise<void>): Promise<string> {
  const frames: { file: string; at: number }[] = [];
  const stop = new AbortController();
  const recorder = (async () => {
    while (!stop.signal.aborted) {
      const image = await win.webContents.capturePage();
      const file = path.join(framesDir, `${String(frames.length).padStart(5, '0')}.png`);
      fs.writeFileSync(file, image.toPNG());
      frames.push({ file, at: Date.now() });
      await settle(FRAME_GAP_MS);
    }
  })();
  await steps();
  stop.abort();
  await recorder;
  const last = frames.at(-1);
  if (!last) throw new Error('no frames were captured');
  const entries = frames.map(
    (frame, i) => `file '${frame.file}'\nduration ${(((frames[i + 1]?.at ?? frame.at) - frame.at) / 1000).toFixed(3)}`
  );
  // The concat demuxer needs the last file repeated to honour the last duration.
  const list = path.join(framesDir, 'frames.txt');
  fs.writeFileSync(list, [...entries, `file '${last.file}'`].join('\n'));
  return list;
}

function encode(list: string): void {
  const input = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list];
  execFileSync(FFMPEG, [
    ...input,
    '-vf',
    `fps=30,scale=${WIDTH * 2}:-2:flags=lanczos,format=yuv420p`,
    '-c:v',
    'libx264',
    '-crf',
    '22',
    '-preset',
    'slow',
    '-movflags',
    '+faststart',
    path.join(OUT_DIR, 'demo.mp4')
  ]);
  execFileSync(FFMPEG, [
    ...input,
    '-vf',
    `fps=${GIF.fps},scale=${GIF.width}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=${GIF.colors}:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
    path.join(OUT_DIR, 'demo.gif')
  ]);
}

function hasFfmpeg(): boolean {
  try {
    execFileSync(FFMPEG, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Only the screenshots: no walkthrough, so neither ffmpeg nor a re-encoded video.
const SCREENSHOTS_ONLY = process.argv.includes('--screenshots');

async function main(): Promise<void> {
  if (!SCREENSHOTS_ONLY && !hasFfmpeg()) throw new Error(`ffmpeg was not found (${FFMPEG}); install it or set FFMPEG to its path`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const win = await openFixtureWindow(WIDTH, HEIGHT);
  win.setContentSize(WIDTH, HEIGHT);
  await settle(SETTLE_MS);
  await screenshots(win);
  await cliScreenshot();
  if (SCREENSHOTS_ONLY) {
    console.log(`Screenshots written to ${OUT_DIR}`);
    return;
  }
  await run(win, POINTER);
  const framesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-media-'));
  try {
    encode(await record(win, framesDir, walkthroughSteps(win)));
  } finally {
    fs.rmSync(framesDir, { recursive: true, force: true });
  }
  console.log(`Media written to ${OUT_DIR}`);
}

// Closing windows must not quit before the encoder finished.
app.on('window-all-closed', () => undefined);
void app.whenReady().then(async () => {
  try {
    await main();
    app.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    app.exit(1);
  }
});
