import { createSecretKey } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FaultLog } from '../core/faults.ts';
import type { AnnouncementList } from '../core/reset-announcements.ts';
import type { Device } from '../core/reset-delivery.ts';
import { createResetHistory } from '../core/reset-history.ts';
import { createRecovery } from '../core/reset-recovery.ts';
import { createResetTracking } from '../core/reset-tracking.ts';
import type { Service, ServiceOptions } from '../core/service.ts';
import type { AddableProviderId } from '../shared/catalog.ts';

interface Options {
  dataDir: string;
  deviceFile: string | undefined;
  faults: FaultLog;
  request?: typeof fetch;
}

interface ResetMonitor {
  options: Required<Pick<ServiceOptions, 'resetHistory' | 'resetTracking' | 'onResetError'>>;
  start(
    service: Service,
    refresh: (platform: AddableProviderId) => Promise<unknown>,
    onList?: (list: AnnouncementList) => void
  ): { resume(): void; stop(): void };
}

async function readDevice(file: string): Promise<Device> {
  if (!path.isAbsolute(file)) throw new Error('Invalid device path');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 83) throw new Error('Invalid device file');
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) throw new Error('Private file required');
    const match = /^([1-9][0-9]{0,15}):([0-9a-f]{64})\r?\n?$/.exec(await handle.readFile('utf8'));
    const version = Number(match?.[1]);
    if (!match?.[2] || !Number.isSafeInteger(version)) throw new Error('Invalid device');
    const bytes = Buffer.from(match[2], 'hex');
    try {
      return Object.freeze({ version, key: createSecretKey(bytes) });
    } finally {
      bytes.fill(0);
    }
  } finally {
    await handle.close();
  }
}

// Only the desktop process holding the operator's separate device key can
// instantiate the recorder. Neither the renderer nor the CLI receives it.
export async function createResetMonitor({ dataDir, deviceFile, faults, request = fetch }: Options): Promise<ResetMonitor | undefined> {
  if (deviceFile === undefined) return undefined;
  const shutdown = new AbortController();
  const transport: typeof fetch = (url, init) => {
    const { signal } = shutdown;
    signal.throwIfAborted();
    return request(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
  };

  function fault(action: string) {
    // Never forward a thrown value, path, transport response or provider data.
    if (!shutdown.signal.aborted) faults.record(action, new Error());
  }

  try {
    const device = await readDevice(deviceFile);
    const resetHistory = await createResetHistory(path.join(dataDir, 'reset-history.json'), Date.now);
    const resetTracking = await createResetTracking(path.join(dataDir, 'reset-tracking.json'), Date.now, transport, {
      recovery: createRecovery(device),
      history: resetHistory
    });
    function onResetError(reason: 'history' | 'tracking') {
      fault(reason === 'history' ? 'resetHistory' : 'resetTracking');
    }

    function start(
      service: Service,
      refresh: (platform: AddableProviderId) => Promise<unknown>,
      onList?: (list: AnnouncementList) => void
    ) {
      function visible(platform: AddableProviderId) {
        return !shutdown.signal.aborted && !service.snapshot().settings.hiddenProviders.includes(platform);
      }
      const polling = resetTracking.start({
        onList,
        syncSettings: () => service.syncSettings(),
        async refresh(platform) {
          if (visible(platform)) await refresh(platform);
        },
        report(status) {
          if (status !== 'current') fault('resetFeed');
        },
        onPending(canSend) {
          void resetTracking
            .deliver(device, platform => canSend() && visible(platform))
            .then(status => {
              if (status !== 'current') fault(status === 'blocked' ? 'resetBlocked' : 'resetInterrupted');
            });
        }
      });
      return {
        resume: polling.resume,
        stop() {
          polling.stop();
          shutdown.abort();
        }
      };
    }
    return { options: { resetHistory, resetTracking, onResetError }, start };
  } catch {
    fault('resetSetup');
    return undefined;
  }
}
