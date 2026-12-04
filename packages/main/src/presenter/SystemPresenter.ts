import { randomUUID } from 'crypto';
import * as path from 'path';

import * as vscode from 'vscode';

import * as notifier from 'node-notifier';

import { fileExists, NotificationPayload, NotificationPresenter } from 'remote-notifier-shared';

import { SoundPlayer } from './SoundPlayer';

const ICONS: Record<string, string> = {
  transparent: path.join(__dirname, 'icon-transparent.png'),
  dark: path.join(__dirname, 'icon.png'),
};

const BUNDLED_SOUND = path.join(__dirname, 'notification.wav');
// terminal-notifier 1.7.2 waits without expiry for -timeout 0. Keep the value
// as a CLI string: node-notifier 10.0.1 mapToMac replaces numeric 0 with 10.
const MACOS_CLICK_TIMEOUT = '0';

export class SystemPresenter implements NotificationPresenter {
  private readonly soundPlayer: SoundPlayer;

  constructor(private readonly log?: vscode.OutputChannel) {
    this.soundPlayer = new SoundPlayer(log);
  }

  async present(payload: NotificationPayload): Promise<string | undefined> {
    const title = payload.title ?? 'Remote Notifier';
    const config = vscode.workspace.getConfiguration('remoteNotifier');
    const soundEnabled = config.get<boolean>('notificationSound', true);
    const customPlayer = config.get<string>('notificationSoundPlayer', '');

    const iconPath = await this.resolveIconPath(payload, config);
    const { soundPath, useNativeSound } = await this.resolveSoundPath(payload, config);

    if (soundEnabled && soundPath) {
      this.soundPlayer.play(soundPath, customPlayer);
    }

    this.log?.appendLine(
      `[SystemPresenter] Sending OS notification: title="${title}" message="${payload.message}" icon="${iconPath}" nativeSound=${useNativeSound}`,
    );

    try {
      notifier.notify(
        {
          title,
          message: payload.message,
          icon: iconPath,
          sound: useNativeSound,
          wait: false,
          appName: 'Remote Notifier',
          ...(process.platform === 'darwin'
            ? {
                // Keep each notification distinct across windows, and keep the helper
                // alive to report clicks without delaying present(). Do not set sender:
                // terminal-notifier must retain its own identity to receive click events.
                group: `remote-notifier-${randomUUID()}`,
                timeout: MACOS_CLICK_TIMEOUT,
              }
            : {}),
        } as notifier.Notification,
        (err, _response, metadata) => {
          if (err) {
            this.log?.appendLine(`[SystemPresenter] System notification error: ${err}`);
            return;
          }
          // Use the per-notification callback. node-notifier's shared click event
          // only forwards the most recent notification and can lose older clicks.
          // The default Notification Center Show button is actionClicked.
          // This presenter adds no custom actions or reply controls.
          if (
            process.platform === 'darwin' &&
            ['contentsClicked', 'actionClicked'].includes(metadata?.activationType ?? '')
          ) {
            void this.openNotificationTarget(payload);
          }
        },
      );
      this.log?.appendLine('[SystemPresenter] notifier.notify() called successfully');
    } catch (err) {
      this.log?.appendLine(`[SystemPresenter] notifier.notify() threw: ${err}`);
    }

    return undefined;
  }

  private async openNotificationTarget(payload: NotificationPayload): Promise<void> {
    try {
      const target = payload.codex;
      if (target !== undefined) {
        // Validate at the UI boundary too: the installed Router accepts extra JSON
        // fields. Never allow a notification to open an arbitrary URI or command.
        if (
          !target ||
          !['work', 'vscode'].includes(target.app) ||
          typeof target.thread_id !== 'string' ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(target.thread_id) ||
          (target.host_id !== undefined &&
            (typeof target.host_id !== 'string' || !/^[a-z0-9:._-]{1,180}$/i.test(target.host_id)))
        ) {
          this.log?.appendLine('[SystemPresenter] Ignored invalid Codex click target.');
          return;
        }
        if (target.app === 'work') {
          const query = target.host_id ? `?hostId=${encodeURIComponent(target.host_id)}` : '';
          const opened = await vscode.env.openExternal(
            vscode.Uri.parse(`codex://threads/${target.thread_id}${query}`),
          );
          this.log?.appendLine(`[SystemPresenter] Work conversation click: opened=${opened}`);
          return;
        }
      }
      // This command runs in the same UI extension host that received the Router's
      // notification, so it focuses that window rather than the last active window.
      await vscode.commands.executeCommand('workbench.action.focusWindow');
      if (target) {
        // vscode.open dispatches the application URI through this window's URL
        // service. Opening it through the OS could select another SSH window.
        await vscode.commands.executeCommand(
          'vscode.open',
          vscode.Uri.parse(`${vscode.env.uriScheme}://openai.chatgpt/local/${target.thread_id}`),
        );
      }
      this.log?.appendLine('[SystemPresenter] Notification clicked; focused originating window.');
    } catch (err) {
      this.log?.appendLine(`[SystemPresenter] Could not focus originating window: ${err}`);
    }
  }

  private async resolveIconPath(
    payload: NotificationPayload,
    config: vscode.WorkspaceConfiguration,
  ): Promise<string> {
    const iconMappings = config.get<Record<string, string>>('iconMappings', {});
    const iconStyle = config.get<string>('notificationIcon', 'transparent');
    const defaultIcon = ICONS[iconStyle] || ICONS.transparent;

    if (payload.icon) {
      const mappedPath = iconMappings[payload.icon];
      if (mappedPath) {
        if (await fileExists(mappedPath)) {
          this.log?.appendLine(
            `[SystemPresenter] Using mapped icon: "${payload.icon}" -> "${mappedPath}"`,
          );
          return mappedPath;
        } else {
          this.log?.appendLine(
            `[SystemPresenter] Mapped icon path does not exist: "${mappedPath}". Falling back.`,
          );
        }
      } else {
        this.log?.appendLine(
          `[SystemPresenter] No icon mapping found for key: "${payload.icon}". Falling back.`,
        );
      }
    }

    this.log?.appendLine(`[SystemPresenter] Using default icon: "${defaultIcon}"`);
    return defaultIcon;
  }

  private async resolveSoundPath(
    payload: NotificationPayload,
    config: vscode.WorkspaceConfiguration,
  ): Promise<{ soundPath?: string; useNativeSound: boolean }> {
    const soundEnabled = config.get<boolean>('notificationSound', true);
    if (!soundEnabled) {
      this.log?.appendLine('[SystemPresenter] Sound is disabled in settings.');
      return { useNativeSound: false };
    }

    const soundMappings = config.get<Record<string, string>>('soundMappings', {});
    const globalSoundPath = config.get<string>('notificationSoundPath', '');

    // 1. Check mapped sound
    if (payload.sound) {
      const mappedPath = soundMappings[payload.sound];
      if (mappedPath) {
        if (await fileExists(mappedPath)) {
          this.log?.appendLine(
            `[SystemPresenter] Using mapped sound: "${payload.sound}" -> "${mappedPath}"`,
          );
          return { soundPath: mappedPath, useNativeSound: false };
        } else {
          this.log?.appendLine(
            `[SystemPresenter] Mapped sound path does not exist: "${mappedPath}". Falling back.`,
          );
        }
      } else {
        this.log?.appendLine(
          `[SystemPresenter] No sound mapping found for key: "${payload.sound}". Falling back.`,
        );
      }
    }

    // 2. Check global custom sound
    if (globalSoundPath) {
      if (await fileExists(globalSoundPath)) {
        this.log?.appendLine(`[SystemPresenter] Using global custom sound: "${globalSoundPath}"`);
        return { soundPath: globalSoundPath, useNativeSound: false };
      } else {
        this.log?.appendLine(
          `[SystemPresenter] Global custom sound path does not exist: "${globalSoundPath}". Falling back.`,
        );
      }
    }

    // 3. Platform-specific defaults
    if (process.platform === 'linux') {
      this.log?.appendLine(`[SystemPresenter] Using bundled Linux sound: "${BUNDLED_SOUND}"`);
      return { soundPath: BUNDLED_SOUND, useNativeSound: false };
    }

    this.log?.appendLine('[SystemPresenter] Using OS native notification sound.');
    return { useNativeSound: true };
  }
}
