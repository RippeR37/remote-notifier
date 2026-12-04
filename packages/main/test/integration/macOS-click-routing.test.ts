import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise the locked native backend, not the node-notifier unit-test alias.
const require = createRequire(import.meta.url);
const NotificationCenter = require('node-notifier/notifiers/notificationcenter');
const utils = require('node-notifier/lib/utils');
const childProcess = require('node:child_process') as typeof import('node:child_process');

describe('macOS clicks across originating window contexts', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let pending: {
    args: string[];
    callback: (error: Error | null, stdout: string, stderr: string) => void;
  }[];

  beforeEach(() => {
    pending = [];
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    vi.spyOn(utils, 'isMountainLion').mockReturnValue(true);
    vi.spyOn(childProcess, 'execFile').mockImplementation(((_file, args, callback) => {
      pending.push({ args, callback });
      return {} as ChildProcess;
    }) as typeof childProcess.execFile);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('vscode');
    vi.doUnmock('node-notifier');
    vi.resetModules();
    Object.defineProperty(process, 'platform', originalPlatform);
  });

  async function createWindow() {
    // Each import gets a separate VS Code command service, as real UI hosts do.
    vi.resetModules();
    const focus = vi.fn().mockResolvedValue(undefined);
    vi.doMock('vscode', () => ({
      commands: { executeCommand: focus },
      workspace: {
        getConfiguration: () => ({
          get: (key: string, fallback: unknown) => (key === 'notificationSound' ? false : fallback),
        }),
      },
    }));
    const backend = new NotificationCenter();
    vi.doMock('node-notifier', () => ({ notify: backend.notify }));
    const { SystemPresenter } = await import('../../src/presenter/SystemPresenter');
    return { presenter: new SystemPresenter(), focus };
  }

  it.each(['contentsClicked', 'actionClicked'])(
    'routes older and newer %s events to their own windows through the real helper callback',
    async (activationType) => {
      const windowA = await createWindow();
      const windowB = await createWindow();
      await windowA.presenter.present({ message: 'SSH window A' });
      await windowB.presenter.present({ message: 'SSH window B' });
      expect(pending).toHaveLength(2);
      expect(windowA.focus).not.toHaveBeenCalled();
      expect(windowB.focus).not.toHaveBeenCalled();

      // Click A after B was sent. A shared emitter would discard A's older event.
      pending[0].callback(null, JSON.stringify({ activationType }), '');
      expect(windowA.focus).toHaveBeenCalledExactlyOnceWith('workbench.action.focusWindow');
      expect(windowB.focus).not.toHaveBeenCalled();

      pending[1].callback(null, JSON.stringify({ activationType }), '');
      expect(windowB.focus).toHaveBeenCalledExactlyOnceWith('workbench.action.focusWindow');
      expect(windowA.focus).toHaveBeenCalledTimes(1);

      const groups = pending.map(({ args }) => {
        expect(args).not.toContain('-sender');
        expect(args).not.toContain('-activate');
        expect(args[args.indexOf('-timeout') + 1]).toBe('"0"');
        return args[args.indexOf('-group') + 1];
      });
      expect(groups[0]).not.toBe(groups[1]);
    },
  );

  it.each(['closed', 'timeout'])(
    'does not focus either window on a real %s response',
    async (activationType) => {
      const windowA = await createWindow();
      const windowB = await createWindow();
      await windowA.presenter.present({ message: 'SSH window A' });
      await windowB.presenter.present({ message: 'SSH window B' });
      for (const { callback } of pending) {
        callback(null, JSON.stringify({ activationType }), '');
      }
      expect(windowA.focus).not.toHaveBeenCalled();
      expect(windowB.focus).not.toHaveBeenCalled();
    },
  );
});
