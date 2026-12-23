// Renders the built UI in every language with the real, sandboxed preload, opens each dialog
// through its real button, and fails on console errors (including CSP violations), raw i18n
// keys on screen, or values that do not fit. The main process answers with fixture data, or
// with a saved snapshot (`--snapshot=FILE`, e.g. the output of `npm run cli -- status --json`).
// Usage: npm run ui-check [-- --width=340] [--snapshot=FILE]   Screenshots: artifacts/ui-check/
import { app, type BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LOCALES, SUPPORTED_LANGUAGES, type Language } from '../../src/shared/i18n/index.ts';
import type { Snapshot } from '../../src/shared/types.ts';
import { capture, isNumber, isStringList, openFixtureWindow, quiet, ROOT, run, runFor, serveFixture } from '../fixture-app.ts';
import { isObject } from '../../src/core/files.ts';
import { DIAGNOSTICS, history, MODELS, sessions, SMART_PREVIEW, snapshot, tokenUsage, transitions } from './fixture.ts';
import { checkHandoverOrdering } from './handover-check.ts';

const OUT_DIR = path.join(ROOT, 'artifacts', 'ui-check');
const option = (name: string): string | undefined => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const WIDTH = Number(option('width')) || 430;
const SAVED_SNAPSHOT = option('snapshot');
// The main page, then each dialog opened by clicking the buttons that lead to it; `after` puts
// the page back (the compact view is switched off again).
const VIEWS: { name: string; buttons?: string[]; dialog?: string; after?: string[] }[] = [
  { name: 'main' },
  { name: 'compact', buttons: ['#compact-button'], after: ['#compact-button'] },
  { name: 'settings', buttons: ['#settings-button', '#tab-general'], dialog: '#settings-dialog' },
  { name: 'settings-accounts', buttons: ['#settings-button', '#tab-accounts'], dialog: '#settings-dialog' },
  { name: 'settings-account-menu', buttons: ['#settings-button', '#tab-accounts', '.account-menu > summary'], dialog: '#settings-dialog' },
  { name: 'settings-automation', buttons: ['#settings-button', '#tab-automation'], dialog: '#settings-dialog' },
  { name: 'settings-data', buttons: ['#settings-button', '#tab-data'], dialog: '#settings-dialog' },
  { name: 'transitions', buttons: ['#transitions-button'], dialog: '#transitions-dialog' },
  { name: 'diagnostics', buttons: ['#diagnostics-button'], dialog: '#diagnostics-dialog' },
  { name: 'handover', buttons: ['#handover-btn', '#handover-preview-btn'], dialog: '#handover-dialog' },
  { name: 'smart-launch', buttons: ['#smart-launch-btn'], dialog: '#smart-launch-dialog' }
];
const INITIAL_HEIGHT = 900;
// Tall enough for the longest dialog at the narrowest width.
const MAX_HEIGHT = 6000;
const TIMEOUT_MS = 3 * 60 * 1000;
const KEYS = Object.keys(LOCALES.en);
// The smallest close button that is easy to hit.
const MIN_TARGET_PX = 32;

interface PageReport {
  rawKeys: string[];
  wrappedValues: string[];
}
const isPageReport = (value: unknown): value is PageReport =>
  isObject(value) && isStringList(value.rawKeys) && isStringList(value.wrappedValues);

// Runs in the page: visible text that is an i18n key, quota values and buttons that wrapped,
// and selects too narrow for their chosen option.
function inspectPage(keys: string[]): PageReport {
  // Shown on the page: not in a closed dialog, tab or menu (whose content keeps a box but no room).
  const visible = (node: Element): boolean => node.checkVisibility();
  const texts = [...document.querySelectorAll('body *')]
    .filter(node => node.children.length === 0 && visible(node))
    .map(node => node.textContent.trim());
  const px = (value: string): number => parseFloat(value) || 0;
  const lineHeight = (style: CSSStyleDeclaration): number => px(style.lineHeight) || px(style.fontSize) * 1.2;
  const wrapped = (selector: string): string[] =>
    [...document.querySelectorAll(selector)]
      .filter(visible)
      .filter(node => {
        const style = getComputedStyle(node);
        return node.getBoundingClientRect().height > lineHeight(style) * 1.6 + px(style.paddingTop) + px(style.paddingBottom);
      })
      .map(node => node.textContent.trim());
  // Room for the select's own arrow, beyond its padding.
  const SELECT_ARROW_PX = 18;
  const canvas = document.createElement('canvas').getContext('2d');
  const clippedSelects = [...document.querySelectorAll('select')]
    .filter(visible)
    .filter(select => {
      const text = select.selectedOptions[0]?.textContent ?? '';
      const style = getComputedStyle(select);
      if (!canvas) return false;
      canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const room = select.clientWidth - px(style.paddingLeft) - px(style.paddingRight) - SELECT_ARROW_PX;
      return canvas.measureText(text).width > room;
    })
    .map(select => select.selectedOptions[0]?.textContent ?? '');
  return {
    rawKeys: texts.filter(text => keys.includes(text)),
    wrappedValues: [
      ...wrapped('.quota-value'),
      ...wrapped('button').map(text => `button "${text}"`),
      ...clippedSelects.map(text => `select "${text}"`)
    ]
  };
}

// Runs in the page with a dialog open: what would keep its close button from taking a click. The
// system takes a click on a drag region for moving the window, also under an open dialog; a
// small button is hard to hit; one scrolled out of view needs scrolling back first.
function inspectDialog(minTarget: number): string[] {
  const dialog = document.querySelector('dialog[open]');
  const close = dialog?.querySelector('.dialog-close');
  if (!dialog || !close) return ['no close button'];
  const problems: string[] = [];
  for (const node of document.querySelectorAll('body *')) {
    if (getComputedStyle(node).getPropertyValue('app-region') === 'drag') problems.push(`drag region under the dialog: ${node.className}`);
  }
  const { width, height } = close.getBoundingClientRect();
  if (width < minTarget || height < minTarget) problems.push(`close button is ${width}x${height}px`);
  if (dialog.scrollWidth > dialog.clientWidth)
    problems.push(`content is ${dialog.scrollWidth - dialog.clientWidth}px wider than the dialog`);
  dialog.scrollTop = dialog.scrollHeight;
  if (close.getBoundingClientRect().top < dialog.getBoundingClientRect().top) problems.push('close button scrolls out of view');
  dialog.scrollTop = 0;
  return problems;
}

// Runs in the page: animations that never end. While one runs, the window draws a new frame
// many times a second for as long as it is on screen, though nothing in it changes.
function endlessAnimations(): string[] {
  return document
    .getAnimations()
    .filter(animation => animation.effect?.getComputedTiming().iterations === Infinity)
    .map(animation => (animation instanceof CSSAnimation ? animation.animationName : animation.id));
}

// Runs in the page: the window height that shows everything. An open dialog is capped at the
// viewport (its CSS max-height follows 100vh), so the viewport grows by what the dialog would
// scroll; without one, the page's own height.
function captureHeight(): number {
  const dialog = document.querySelector('dialog[open]');
  return dialog ? window.innerHeight + Math.max(0, dialog.scrollHeight - dialog.clientHeight) : document.documentElement.scrollHeight;
}

function loadSnapshot(language: Language): Snapshot {
  // A snapshot the CLI of this same build saved (`status --json`): trusted, not re-validated.
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see above
  const state = SAVED_SNAPSHOT ? (JSON.parse(fs.readFileSync(path.resolve(SAVED_SNAPSHOT), 'utf8')) as Snapshot) : snapshot(language);
  return { ...state, settings: { ...state.settings, language } };
}

let state: Snapshot = snapshot('en');
serveFixture({
  snapshot: () => state,
  models: MODELS,
  smartLaunch: SMART_PREVIEW,
  sessions,
  history,
  tokenUsage,
  transitions,
  diagnostics: () => DIAGNOSTICS,
  projectDir: '/home/me'
});

// The whole view, a dialog to its bottom included; the window gets its height back afterwards,
// so every view is inspected at the same size.
async function screenshot(win: BrowserWindow, file: string): Promise<void> {
  const [width = WIDTH, height = INITIAL_HEIGHT] = win.getContentSize();
  const needed = await runFor(win, `(${captureHeight.toString()})()`, isNumber);
  win.setContentSize(width, Math.min(needed, MAX_HEIGHT));
  fs.writeFileSync(path.join(OUT_DIR, file), (await capture(win)).toPNG());
  win.setContentSize(width, height);
}

async function check(language: Language): Promise<string[]> {
  state = loadSnapshot(language);
  const problems: string[] = [];
  let win: BrowserWindow | undefined;
  try {
    win = await openFixtureWindow(WIDTH, INITIAL_HEIGHT, (level, message) => {
      if (level === 'error' || level === 'warning') problems.push(`console: ${message}`);
    });
    await quiet(win);
    // History charts load when opened; open them so they are checked too.
    await run(win, 'document.querySelectorAll(\'.card-toggle[aria-expanded="false"]\').forEach(toggle => toggle.click())');
    await quiet(win);
    // The history opens on the day; the week's tab is used once, then the day's, so both draw.
    await run(
      win,
      "document.querySelectorAll('.history-tab').forEach(tab => { if (tab.getAttribute('aria-selected') === 'false') tab.click(); })"
    );
    await run(
      win,
      "document.querySelectorAll('.history-tab').forEach(tab => { if (tab.getAttribute('aria-selected') === 'false') tab.click(); })"
    );
    await quiet(win);
    // The fixture is not refreshing: an idle window shows nothing moving.
    const endless = await runFor(win, `(${endlessAnimations.toString()})()`, isStringList);
    problems.push(...endless.map(name => `endless animation while idle: ${name}`));
    for (const view of VIEWS) {
      for (const button of view.buttons ?? []) {
        await run(win, `document.querySelector(${JSON.stringify(button)}).click()`);
        await quiet(win);
      }
      const report = await runFor(win, `(${inspectPage.toString()})(${JSON.stringify(KEYS)})`, isPageReport);
      const dialogProblems = view.dialog ? await runFor(win, `(${inspectDialog.toString()})(${MIN_TARGET_PX})`, isStringList) : [];
      await screenshot(win, `${language}-${WIDTH}-${view.name}.png`);
      if (view.dialog) await run(win, `document.querySelector(${JSON.stringify(view.dialog)}).close()`);
      for (const button of view.after ?? []) {
        await run(win, `document.querySelector(${JSON.stringify(button)}).click()`);
        await quiet(win);
      }
      problems.push(
        ...report.rawKeys.map(key => `raw key: ${view.name}: ${key}`),
        ...report.wrappedValues.map(value => `does not fit: ${view.name}: ${value}`),
        ...dialogProblems.map(problem => `dialog: ${view.name}: ${problem}`)
      );
    }
  } catch (error) {
    problems.push(`failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    win?.destroy();
  }
  return problems;
}

// Compare a wrapped six-profile grid with a single row, then edit the last profile in place.
async function checkAccountPriority(): Promise<void> {
  state = snapshot('tr');
  const codex = state.providers.find(p => p.id === 'codex');
  const sample = state.providers.find(p => p.id === 'claude')?.accounts[0];
  assert.ok(codex && sample);
  const profiles = ['Ana', 'Proje', 'Ofis', 'Kişisel', 'Test', 'Yedek'].map((label, i) => ({
    id: `codex:profile${i}`,
    providerId: codex.id,
    label,
    primary: i === 0,
    enabled: true
  }));
  const home = {
    id: 'codex:default',
    configDir: path.resolve('.codex'),
    providerId: codex.id,
    enabled: false,
    primary: false,
    monitorOnly: true as const
  };
  state.settings.accounts = [home, ...profiles, ...state.settings.accounts.filter(a => a.providerId !== 'codex')];
  state.settings.compareAccounts = true;
  state.suggestions = [];
  delete state.settingsNotice;
  delete state.update;
  state.settings.hiddenProviders = ['cursor', 'antigravity', 'copilot'];
  codex.status = 'ok';
  codex.accounts = profiles.map((profile, i) => ({
    ...profile,
    ...(i === 4 || i === 5 ? { accountKey: 'shared-fixture' } : {}),
    status: 'ok',
    plan: 'plus',
    fetchedAt: new Date().toISOString(),
    windows: sample.windows.slice(0, 2).map((w, index) => {
      if (i === 3)
        return index
          ? { ...w, usedPercent: 100, remainingPercent: 0, resetsAt: new Date(Date.now() + 68 * 3600000).toISOString() }
          : { ...w, usedPercent: 0, remainingPercent: 100, resetsAt: null, startsOnUse: true };
      const left = index ? (i === 1 ? 17 : 80) : i === 1 ? 80 : i === 2 ? 100 : 40;
      const hours = index ? 48 : i === 1 ? 1 : 5;
      return { ...w, usedPercent: 100 - left, remainingPercent: left, resetsAt: new Date(Date.now() + hours * 3600000).toISOString() };
    })
  }));
  const login = {
    ...home,
    status: 'ok' as const,
    windows: sample.windows.slice(0, 2),
    accountKey: 'current',
    signedInAs: 'test@example.com'
  };
  codex.accounts.push(login);
  const active = codex.accounts[1];
  assert.ok(active);
  active.accountKey = 'current';
  const win = await openFixtureWindow(780, 980);
  try {
    await quiet(win);
    const visible = (selector: string) =>
      run(win, `[...document.querySelectorAll('${selector}')].filter(el => el.checkVisibility()).length`);
    const card = '.provider[data-provider="codex"]';
    assert.equal(await visible(`${card} .compare-heads`), 0);
    assert.equal(await visible(`${card} .quota.missing .quota-note`), 1);
    assert.match(String(await run(win, `document.querySelector('${card} .quota.missing').textContent`)), /Kişisel.*yenilenene kadar/);
    assert.equal(await visible(`${card} .codex-shared-quota`), 1);
    assert.equal(
      await run(win, `document.querySelector('${card} .codex-shared-quota').textContent`),
      'Test ve Yedek aynı Codex hesabını ve kotasını kullanıyor.'
    );
    assert.equal(await visible(`${card} .codex-choice`), 0);
    assert.equal(await visible(`${card} .quota .account-name`), 12);
    assert.equal(await visible(`${card} .quota .plan-badge`), 12);
    assert.equal(await visible('.provider[data-provider="claude"] .compare-heads'), 1);
    assert.equal(await visible('.provider[data-provider="claude"] .quota .account-name'), 0);
    await run(win, `document.querySelector('${card} .account-priority').click()`);
    await quiet(win);
    const panel = '.provider-settings-card[data-provider="codex"]';
    assert.equal(await visible(`${panel} .account-rank`), 6);
    await run(
      win,
      `{
      const rank = document.querySelector('[data-account="codex:profile5"] .account-rank');
      rank.value = '2';
      rank.dispatchEvent(new Event('change'));
    }`
    );
    await quiet(win);
    assert.equal(await run(win, `document.querySelector('${panel} .account-order input[value="order"]').checked`), true);
    assert.deepEqual(await run(win, `[...document.querySelectorAll('${panel} .account-item-name')].map(el => el.textContent)`), [
      'Ana',
      'Yedek',
      'Proje',
      'Ofis',
      'Kişisel',
      'Test'
    ]);
    await screenshot(win, 'tr-account-priority.png');
    await run(win, "document.querySelector('#settings-dialog').close()");
    await quiet(win);
    assert.deepEqual(
      await run(win, `[...document.querySelectorAll('${card} .compare .account-name')].slice(0, 3).map(el => el.textContent)`),
      ['★ Ana', 'Yedek', 'Proje']
    );
    assert.equal(await visible(`${card} .quota.codex-selected`), 2);
    assert.deepEqual(
      await run(win, `[...document.querySelectorAll('${card} .quota.codex-selected .account-name')].map(el => el.textContent)`),
      ['Proje', 'Proje']
    );
    assert.equal(await run(win, `document.querySelector('${card} .quota .account-name').textContent`), '★ Ana');
    assert.equal(await visible(`${card} .codex-shared-quota`), 1);
    await screenshot(win, 'tr-accounts-compare.png');
    await run(win, `document.querySelector('${card} .account-priority').click()`);
    await quiet(win);
    // Issue two changes in one turn, before either IPC reply can arrive.
    await run(
      win,
      `{
      const controls = document.querySelectorAll('${panel} .account-rank');
      for (const [index, rank] of [[4, '2'], [5, '3']]) {
        controls[index].value = rank;
        controls[index].dispatchEvent(new Event('change'));
      }
    }`
    );
    await quiet(win);
    assert.deepEqual(await run(win, `[...document.querySelectorAll('${panel} .account-item-name')].map(el => el.textContent)`), [
      'Ana',
      'Kişisel',
      'Test',
      'Yedek',
      'Proje',
      'Ofis'
    ]);
    await run(win, `document.querySelector('${panel} .account-order input[value="smart"]').click()`);
    await quiet(win);
    await run(win, "document.querySelector('#settings-dialog').close()");
    await quiet(win);
    assert.deepEqual(
      await run(win, `[...document.querySelectorAll('${card} .compare .account-name')].slice(0, 3).map(el => el.textContent)`),
      ['Proje', 'Ofis', '★ Ana']
    );
    assert.equal(await run(win, `document.querySelectorAll('${card} .compare .account-name')[5].textContent`), 'Kişisel');
    await screenshot(win, 'tr-codex-smart.png');
    assert.equal(await visible(`${card} .quota.codex-selected`), 2);
    assert.equal(await visible(`${card} .codex-monitor`), 0);
    await run(win, `document.querySelector('${card} .account-priority').click()`);
    await quiet(win);
    const checkbox = `${panel} .codex-monitor input`;
    for (const checked of [false, true]) {
      await run(win, `document.querySelector('${checkbox}').click()`);
      await quiet(win);
      assert.equal(await run(win, `document.querySelector('${checkbox}').checked`), checked);
      assert.equal(await visible(`${panel} .account-rank`), 6);
    }
  } finally {
    win.destroy();
  }

  // A Free account's 30 days stay in its own box: no row of their own, the others stay 5 hours and a week.
  const paid = codex.accounts.filter(a => a.id !== login.id);
  const [free] = paid;
  assert.ok(free);
  free.plan = 'free';
  free.windows = [
    {
      id: 'codex:primary:43200',
      labelKey: 'labelNDays',
      labelParams: { n: 30 },
      durationMinutes: 43200,
      usedPercent: 6,
      remainingPercent: 94,
      resetsAt: new Date(Date.now() + 27 * 24 * 3600000).toISOString()
    }
  ];
  for (const [view, combined, compact] of [
    ['combined', true, false],
    ['rows', false, false],
    ['compact', true, true]
  ] as const) {
    state.settings.combinedLimits = combined ? ['codex'] : [];
    const mixed = await openFixtureWindow(1100, 980);
    try {
      const card = '.provider[data-provider="codex"]';
      // On a busy machine the page can be quiet before its first snapshot arrives.
      await run(
        mixed,
        `new Promise(resolve => {
          const until = Date.now() + 10000;
          const look = () => (document.querySelector('${card}') || Date.now() > until ? resolve() : setTimeout(look, 50));
          look();
        })`
      );
      await quiet(mixed);
      // Through its button: once the language checks have used it, the fixture keeps its own value.
      if (compact) {
        await run(mixed, "document.querySelector('#compact-button').click()");
        await quiet(mixed);
      }
      await screenshot(mixed, `tr-codex-free-${view}.png`);
      const texts = async (selector: string): Promise<string[]> => {
        const found: unknown = await run(mixed, `[...document.querySelectorAll('${card} ${selector}')].map(el => el.textContent)`);
        assert.ok(Array.isArray(found));
        return found.map(String);
      };
      const titles = await texts(compact ? '.compact-label' : '.compare-title');
      assert.equal(titles.length, combined && !compact ? 1 : 2, titles.join(' | '));
      assert.ok(!titles.some(title => title.includes('30')), titles.join(' | '));
      const boxes = (await texts(compact ? '.compact-cell' : '.quota')).filter(text => text.includes('94'));
      assert.equal(boxes.length, 1);
      assert.match(boxes[0] ?? '', /30/);
      if (compact) {
        await run(mixed, "document.querySelector('#compact-button').click()");
        await quiet(mixed);
      }
    } finally {
      mixed.destroy();
    }
  }
  state.settings.combinedLimits = [];

  codex.accounts = [login];
  state.settings.accounts = [home, ...state.settings.accounts.filter(a => a.providerId !== 'codex')];
  const only = await openFixtureWindow(780, 980);
  try {
    await quiet(only);
    assert.equal(await run(only, `document.querySelectorAll('.provider[data-provider="codex"] .quota').length`), 2);
  } finally {
    only.destroy();
  }
}

setTimeout(() => {
  console.error('ui-check timed out');
  process.exit(1);
}, TIMEOUT_MS);
// Each language gets its own window; closing one must not quit the run.
app.on('window-all-closed', () => undefined);
// Electron emits `ready` only after this module finished evaluating, so it is not awaited at
// the top level.
void app.whenReady().then(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let failed = false;
  for (const language of SUPPORTED_LANGUAGES) {
    const problems = await check(language);
    console.log(`${problems.length ? '✖' : '✔'} ${language} @ ${WIDTH}px${problems.length ? `\n    ${problems.join('\n    ')}` : ''}`);
    failed ||= problems.length > 0;
  }
  state = loadSnapshot('en');
  try {
    await checkHandoverOrdering();
    console.log('✔ handover ordering, source identity, cancellation and execution');
  } catch (error) {
    failed = true;
    console.error('✖ handover ordering', error);
  }
  try {
    await checkAccountPriority();
    console.log('✔ wrapped account labels and live priority editing');
  } catch (error) {
    failed = true;
    console.error('✖ account priority', error);
  }
  console.log(`Screenshots: ${OUT_DIR}`);
  app.exit(failed ? 1 : 0);
});
