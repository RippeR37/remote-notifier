import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMockExtensionContext } from '../helpers/vscode-mock';
import { SessionManager } from '../../src/session/SessionManager';

describe('per-extension-host notification session registry', () => {
  let directory: string;
  let sessionFile: string;
  let registryFile: string;
  let manager: SessionManager;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-notification-session-'));
    sessionFile = path.join(directory, 'session.json');
    registryFile = path.join(directory, 'sessions', `${process.pid}.json`);
    manager = new SessionManager(createMockExtensionContext() as any, {
      sessionFilePath: sessionFile,
    });
  });

  afterEach(async () => {
    await manager.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('publishes a private session keyed by the extension host pid', async () => {
    await manager.initialize(12345);
    const info = JSON.parse(await fs.readFile(registryFile, 'utf-8'));
    expect(info).toMatchObject({ pid: process.pid, port: 12345, token: manager.token });
    expect(info).toEqual(JSON.parse(await fs.readFile(sessionFile, 'utf-8')));
    if (process.platform !== 'win32') {
      expect((await fs.stat(registryFile)).mode & 0o777).toBe(0o600);
    }
  });

  it('updates the registry when credentials rotate', async () => {
    await manager.initialize(12345);
    const previousToken = manager.token;
    await manager.regenerateToken(12345);
    const info = JSON.parse(await fs.readFile(registryFile, 'utf-8'));
    expect(info.token).toBe(manager.token);
    expect(info.token).not.toBe(previousToken);
  });

  it('does not delete another windows shared session on shutdown', async () => {
    await manager.initialize(12345);
    await fs.writeFile(sessionFile, JSON.stringify({ pid: process.pid + 100, port: 54321 }));
    await manager.dispose();
    expect(JSON.parse(await fs.readFile(sessionFile, 'utf-8')).port).toBe(54321);
    await expect(fs.stat(registryFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
