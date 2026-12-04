import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as notifier from 'node-notifier';
import { setMockConfig, clearMockConfig, commands, env } from 'vscode';
import { SystemPresenter } from '../../src/presenter/SystemPresenter';
import { SoundPlayer } from '../../src/presenter/SoundPlayer';
import * as shared from 'remote-notifier-shared';

vi.mock('../../src/presenter/SoundPlayer');
vi.mock('remote-notifier-shared', async () => {
  const actual = (await vi.importActual('remote-notifier-shared')) as any;
  return {
    ...actual,
    fileExists: vi.fn(),
  };
});

describe('SystemPresenter', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let presenter: SystemPresenter;
  let playSpy: any;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(notifier.notify).mockReset();
    vi.mocked(commands.executeCommand).mockReset().mockResolvedValue(undefined);
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    clearMockConfig();
    presenter = new SystemPresenter();
    playSpy = vi.spyOn(SoundPlayer.prototype, 'play');
    vi.mocked(shared.fileExists).mockResolvedValue(true);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
  });

  describe('click to focus the originating window', () => {
    const thread = '11111111-1111-4111-8111-111111111111';

    it.each(['contentsClicked', 'actionClicked'])(
      'opens a Work conversation without focusing VS Code for %s',
      async (activationType) => {
        await presenter.present({
          message: 'Work done',
          codex: { app: 'work', thread_id: thread, host_id: 'remote-control:env_test' },
        });
        expect(env.openExternal).not.toHaveBeenCalled();
        vi.mocked(notifier.notify).mock.calls[0][1]!(null, 'activate', {
          activationType,
        });
        await vi.waitFor(() => expect(env.openExternal).toHaveBeenCalledOnce());
        expect(vi.mocked(env.openExternal).mock.calls[0][0].toString()).toBe(
          `codex://threads/${thread}?hostId=remote-control%3Aenv_test`,
        );
        expect(commands.executeCommand).not.toHaveBeenCalled();
      },
    );

    it.each(['contentsClicked', 'actionClicked'])(
      'opens the Codex conversation through the receiving window URL service for %s',
      async (activationType) => {
        await presenter.present({
          message: 'IDE done',
          codex: { app: 'vscode', thread_id: thread },
        });
        vi.mocked(notifier.notify).mock.calls[0][1]!(null, 'activate', {
          activationType,
        });
        await vi.waitFor(() => expect(commands.executeCommand).toHaveBeenCalledTimes(2));
        expect(vi.mocked(commands.executeCommand).mock.calls[0]).toEqual([
          'workbench.action.focusWindow',
        ]);
        expect(vi.mocked(commands.executeCommand).mock.calls[1][0]).toBe('vscode.open');
        expect(vi.mocked(commands.executeCommand).mock.calls[1][1].toString()).toBe(
          `vscode://openai.chatgpt/local/${thread}`,
        );
        expect(env.openExternal).not.toHaveBeenCalled();
      },
    );

    it.each([
      null,
      { app: 'work', thread_id: 'https://example.com' },
      { app: 'other', thread_id: thread },
      { app: 'work', thread_id: thread, host_id: 'x&prompt=bad' },
    ])('rejects invalid Codex click targets: %j', async (codex) => {
      await presenter.present({ message: 'Untrusted target', codex } as any);
      vi.mocked(notifier.notify).mock.calls[0][1]!(null, 'activate', {
        activationType: 'contentsClicked',
      });
      await Promise.resolve();
      expect(commands.executeCommand).not.toHaveBeenCalled();
      expect(env.openExternal).not.toHaveBeenCalled();
    });

    it.each(['contentsClicked', 'actionClicked'])(
      'focuses when a macOS notification is opened via %s',
      async (activationType) => {
        await presenter.present({ message: 'Build done' });
        expect(commands.executeCommand).not.toHaveBeenCalled();

        const callback = vi.mocked(notifier.notify).mock.calls[0][1]!;
        callback(null, 'activate', { activationType });
        await vi.waitFor(() => {
          expect(commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
            'workbench.action.focusWindow',
          );
        });
      },
    );

    it.each(['closed', 'timeout', 'none', 'replied'])(
      'does not steal focus for %s events',
      async (activationType) => {
        await presenter.present({ message: 'Build done' });
        const callback = vi.mocked(notifier.notify).mock.calls[0][1]!;
        callback(null, activationType, { activationType });
        expect(commands.executeCommand).not.toHaveBeenCalled();
      },
    );

    it('does not focus on helper errors or missing click metadata', async () => {
      await presenter.present({ message: 'Build done' });
      const callback = vi.mocked(notifier.notify).mock.calls[0][1]!;
      callback(new Error('helper failed'), 'activate', { activationType: 'contentsClicked' });
      callback(null, '');
      expect(commands.executeCommand).not.toHaveBeenCalled();
    });

    it('logs a failed focus request without an unhandled rejection', async () => {
      const log = { appendLine: vi.fn() };
      presenter = new SystemPresenter(log as any);
      vi.mocked(commands.executeCommand).mockRejectedValueOnce(new Error('window closed'));
      await presenter.present({ message: 'Build done' });
      vi.mocked(notifier.notify).mock.calls[0][1]!(null, 'activate', {
        activationType: 'contentsClicked',
      });
      await vi.waitFor(() => {
        expect(log.appendLine).toHaveBeenCalledWith(
          expect.stringContaining('Could not focus originating window: Error: window closed'),
        );
      });
    });

    it('keeps concurrent notifications distinct without impersonating VS Code', async () => {
      await presenter.present({ message: 'First notification' });
      await presenter.present({ message: 'Second notification' });
      const [first, second] = vi.mocked(notifier.notify).mock.calls.map(([options]) => options);
      expect(first).toMatchObject({
        timeout: '0',
        group: expect.stringMatching(/^remote-notifier-/),
      });
      expect(second).toMatchObject({
        timeout: '0',
        group: expect.stringMatching(/^remote-notifier-/),
      });
      expect((first as any).group).not.toBe((second as any).group);
      expect(first).not.toHaveProperty('sender');
      expect(first).not.toHaveProperty('activate');
    });

    it.each(['linux', 'win32'])('preserves notification behavior on %s', async (platform) => {
      Object.defineProperty(process, 'platform', { value: platform });
      await presenter.present({ message: 'Build done' });
      const [options, callback] = vi.mocked(notifier.notify).mock.calls[0];
      expect(options).not.toHaveProperty('group');
      expect(options).not.toHaveProperty('timeout');
      callback!(null, 'activate', { activationType: 'contentsClicked' });
      expect(commands.executeCommand).not.toHaveBeenCalled();
    });
  });

  it('calls notifier.notify with sound: true by default on non-linux', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    await presenter.present({ message: 'Build done', title: 'CI' });
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        sound: true,
      }),
      expect.any(Function),
    );
    expect(playSpy).not.toHaveBeenCalled();
  });

  it('uses SoundPlayer for bundled sound on linux by default', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    await presenter.present({ message: 'Build done', title: 'CI' });
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        sound: false,
      }),
      expect.any(Function),
    );
    expect(playSpy).toHaveBeenCalledWith(expect.stringContaining('notification.wav'), '');
  });

  it('uses SoundPlayer for custom sound path', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    setMockConfig('remoteNotifier.notificationSoundPath', '/custom/sound.mp3');
    await presenter.present({ message: 'Build done' });

    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ sound: false }),
      expect.any(Function),
    );
    expect(playSpy).toHaveBeenCalledWith('/custom/sound.mp3', '');
  });

  it('passes custom player to SoundPlayer', async () => {
    setMockConfig('remoteNotifier.notificationSoundPath', '/custom/sound.mp3');
    setMockConfig('remoteNotifier.notificationSoundPlayer', 'mpg123');
    await presenter.present({ message: 'Build done' });

    expect(playSpy).toHaveBeenCalledWith('/custom/sound.mp3', 'mpg123');
  });

  describe('sound mappings', () => {
    it('uses mapped sound path when payload sound key matches', async () => {
      setMockConfig('remoteNotifier.soundMappings', { success: '/custom/success.wav' });
      await presenter.present({ message: 'test', sound: 'success' });
      expect(playSpy).toHaveBeenCalledWith('/custom/success.wav', '');
    });

    it('falls back to global sound path when sound key is not in mappings', async () => {
      setMockConfig('remoteNotifier.notificationSoundPath', '/global/sound.mp3');
      setMockConfig('remoteNotifier.soundMappings', { success: '/custom/success.wav' });
      await presenter.present({ message: 'test', sound: 'unknown' });
      expect(playSpy).toHaveBeenCalledWith('/global/sound.mp3', '');
    });

    it('falls back to default behavior when sound key is not in mappings and no global path', async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      setMockConfig('remoteNotifier.soundMappings', { success: '/custom/success.wav' });
      await presenter.present({ message: 'test', sound: 'unknown' });
      expect(notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ sound: true }),
        expect.any(Function),
      );
      expect(playSpy).not.toHaveBeenCalled();
    });

    it('falls back when mapped sound path does not exist', async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      setMockConfig('remoteNotifier.soundMappings', { success: '/non-existent.wav' });
      vi.mocked(shared.fileExists).mockResolvedValue(false);

      await presenter.present({ message: 'test', sound: 'success' });

      expect(notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ sound: true }),
        expect.any(Function),
      );
      expect(playSpy).not.toHaveBeenCalled();
    });
  });

  it('disables sound when notificationSound is false', async () => {
    setMockConfig('remoteNotifier.notificationSound', false);
    await presenter.present({ message: 'Build done' });

    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ sound: false }),
      expect.any(Function),
    );
    expect(playSpy).not.toHaveBeenCalled();
  });

  it('uses "Remote Notifier" as default title when none provided', async () => {
    await presenter.present({ message: 'Hello' });
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Remote Notifier' }),
      expect.any(Function),
    );
  });

  it('passes the message as-is', async () => {
    await presenter.present({ message: 'Special chars: <>&"\'\\n' });
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Special chars: <>&"\'\\n' }),
      expect.any(Function),
    );
  });

  it('returns immediately without waiting', async () => {
    const result = await presenter.present({ message: 'test' });
    expect(result).toBeUndefined();
  });

  it('does not throw when notifier throws', async () => {
    vi.mocked(notifier.notify).mockImplementation(() => {
      throw new Error('notifier failed');
    });
    await expect(presenter.present({ message: 'test' })).resolves.toBeUndefined();
  });

  describe('icon mappings', () => {
    it('uses mapped icon path when payload icon key matches', async () => {
      setMockConfig('remoteNotifier.iconMappings', { claude: '/custom/claude-icon.png' });
      await presenter.present({ message: 'test', icon: 'claude' });
      expect(notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ icon: '/custom/claude-icon.png' }),
        expect.any(Function),
      );
    });

    it('falls back to default icon when icon key is not in mappings', async () => {
      setMockConfig('remoteNotifier.iconMappings', { claude: '/custom/claude-icon.png' });
      await presenter.present({ message: 'test', icon: 'unknown' });
      expect(notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ icon: expect.stringContaining('icon-transparent.png') }),
        expect.any(Function),
      );
    });

    it('falls back when mapped icon path does not exist', async () => {
      setMockConfig('remoteNotifier.iconMappings', { claude: '/non-existent.png' });
      vi.mocked(shared.fileExists).mockResolvedValue(false);

      await presenter.present({ message: 'test', icon: 'claude' });

      expect(notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ icon: expect.stringContaining('icon-transparent.png') }),
        expect.any(Function),
      );
    });

    it('falls back to default icon when no icon key in payload', async () => {
      setMockConfig('remoteNotifier.iconMappings', { claude: '/custom/claude-icon.png' });
      await presenter.present({ message: 'test' });
      expect(notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ icon: expect.stringContaining('icon-transparent.png') }),
        expect.any(Function),
      );
    });

    it('falls back to default icon when iconMappings is empty', async () => {
      await presenter.present({ message: 'test', icon: 'claude' });
      expect(notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ icon: expect.stringContaining('icon-transparent.png') }),
        expect.any(Function),
      );
    });
  });
});
