import { app } from 'electron';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createFaultLog } from '../../src/core/faults.ts';
import { parseList } from '../../src/core/reset-announcements.ts';
import { createResetAlerts } from '../../src/main/reset-alerts.ts';
import { SUPPORTED_LANGUAGES } from '../../src/shared/i18n/index.ts';
import { capture, openFixtureWindow, quiet, ROOT, run, serveFixture } from '../fixture-app.ts';
import { MODELS, sessions, SMART_PREVIEW, snapshot } from './fixture.ts';

const out = path.join(ROOT, 'artifacts', 'ui-check');
const key = '6cacb845-0686-445b-b9be-698fbf723cca';
const now = Date.now();
const state = snapshot('en', now);
delete state.update;
delete state.settingsNotice;
state.suggestions = [];
const codex = state.providers.find(p => p.id === 'codex');
const profile = codex?.accounts[0];
assert.ok(codex && profile);
codex.status = 'ok';
profile.status = 'ok';
delete profile.messageCode;
profile.windows = [
  {
    id: 'primary',
    labelKey: 'labelNHours',
    labelParams: { n: 5 },
    durationMinutes: 300,
    remainingPercent: 72,
    usedPercent: 28,
    resetsAt: new Date(now + 7200000).toISOString()
  }
];
const opened: unknown[] = [];
serveFixture({
  snapshot: () => state,
  models: MODELS,
  sessions,
  smartLaunch: SMART_PREVIEW,
  projectDir: '/home/me',
  openReset: value => {
    opened.push(value);
  }
});
app.on('window-all-closed', () => undefined);
async function check() {
  await fs.mkdir(out, { recursive: true });
  const alerts = await createResetAlerts({
    dataDir: app.getPath('userData'),
    clock: Date.now,
    snapshot: () => state,
    faults: createFaultLog(),
    changed: () => undefined,
    notify: () => assert.fail('Notifications are disabled')
  });
  const targetAt = now + 3600000;
  await alerts.accept(
    parseList({
      epoch: 1,
      revision: now,
      count: 1,
      events: [
        {
          key,
          platform: 'codex',
          scope: { minutes: 300, group: null, plan: null },
          status: 'announced',
          announcedAt: now,
          targetAt,
          expiresAt: targetAt + 86400000
        }
      ]
    })
  );
  state.resetAlerts = alerts.current();
  const errors: string[] = [];
  for (const language of SUPPORTED_LANGUAGES) {
    state.settings.language = language;
    const width = language === 'en' ? 430 : 340;
    const win = await openFixtureWindow(width, 660, (level, message) => {
      if (level === 'error' || level === 'warning') errors.push(message);
    });
    try {
      await quiet(win);
      const text = await run(win, 'document.querySelector("#reset-alerts")?.innerText');
      assert.equal(typeof text, 'string', language);
      assert.match(String(text), /72/, language);
      assert.match(String(text), /ResetLanded/, language);
      assert.equal(
        await run(win, 'document.querySelector("#reset-alerts").scrollWidth <= document.querySelector("#reset-alerts").clientWidth'),
        true,
        language
      );
      if (language === 'en' || language === 'tr') {
        assert.match(String(text), language === 'en' ? /Codex reset announced/ : /Codex yenilemesi duyuruldu/);
        await fs.writeFile(path.join(out, `${language}-${width}-reset.png`), (await capture(win)).toPNG());
        await run(
          win,
          '[...document.querySelectorAll("#reset-alerts button")].find(button => button.innerText.includes("ResetLanded")).click()'
        );
        await quiet(win);
        assert.deepEqual(opened.splice(0), [key]);
        await run(win, 'document.querySelector("#reset-alerts button").click()');
        assert.doesNotMatch(String(await run(win, 'document.querySelector("#reset-alerts").innerText')), /72/);
        await run(win, 'document.activeElement.click()');
        assert.match(String(await run(win, 'document.querySelector("#reset-alerts").innerText')), /72/);
      }
    } finally {
      win.destroy();
    }
  }
  assert.deepEqual(errors, []);
  alerts.stop();
}
void app
  .whenReady()
  .then(check)
  .then(
    () => {
      console.log('Reset alert UI passed');
      app.exit(0);
    },
    (error: unknown) => {
      console.error(error);
      app.exit(1);
    }
  );
