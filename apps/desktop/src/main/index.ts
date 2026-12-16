import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readFile } from "node:fs/promises";

import { app, type BrowserWindow, dialog, ipcMain } from "electron";
import type { z } from "zod";

import {
  inputs,
  type AppState,
  type CallName,
  type Calls,
  type Update,
} from "../shared/api";
import {
  keepsHost,
  KINDS,
  PLATFORMS,
  type Kind,
  type PlatformId,
} from "../shared/platforms";
import type { Item } from "../shared/rule";
import { openDb } from "./db";
import { demoRemover, seedDemo } from "./demo";
import { connectPage, type Connection } from "./reddit/connection";
import { readExport as readRedditExport } from "./reddit/export";
import { scan as scanReddit } from "./reddit/lists";
import { remove as removeFromReddit } from "./reddit/remove";
import { createRecorder } from "./recorder";
import {
  createRunner,
  matching,
  Skipped,
  SlowDown,
  type Action,
} from "./runner";
import { startUpdates } from "./updates";
import {
  closeWorker,
  createMainWindow,
  forgetAccountSession,
  openAccountBrowser,
  openWorker,
} from "./windows";

const demo = process.argv.includes("--demo");
// The demo never sees real data: it gets a fresh folder every launch.
if (demo)
  app.setPath("userData", mkdtempSync(path.join(tmpdir(), "vanish-demo-")));

if (!app.requestSingleInstanceLock()) app.quit();

/** Platform code by platform. */
type Site = {
  connect: typeof connectPage;
  scan: typeof scanReddit;
  remove: (
    connection: Connection,
    item: Item,
    action: Action,
    pauseMs: number,
  ) => Promise<void>;
  readExport: (zip: Uint8Array) => { account: string | null; items: Item[] };
};
const SITES: Record<PlatformId, Site> = {
  reddit: {
    connect: connectPage,
    scan: scanReddit,
    remove: removeFromReddit,
    readExport: readRedditExport,
  },
};

const PAUSE_MS = demo ? 250 : 1500;
// How long a hidden page stays open after its last use.
const IDLE_MS = 60_000;

const stamp = () => new Date().toISOString().slice(0, 10);

void app.whenReady().then(() => {
  const db = openDb(path.join(app.getPath("userData"), "vanish.db"));
  if (demo) seedDemo(db);

  let window: BrowserWindow | null = null;
  let update: Update | null = null;
  let recording: {
    accountId: number;
    recorder: ReturnType<typeof createRecorder>;
  } | null = null;

  let scanning: { accountId: number; kind: Kind; found: number } | null = null;

  const account = (accountId: number) => {
    const found = db.accounts().find((row) => row.id === accountId);
    if (!found) throw new Error("That account no longer exists.");
    return { ...found, platform: PLATFORMS[found.platform] };
  };

  const state = (): AppState => ({
    accounts: db.accounts(),
    scanning,
    runs: db.activeRuns(),
    recording: recording && {
      accountId: recording.accountId,
      count: recording.recorder.count(),
    },
    update,
    demo,
    version: app.getVersion(),
  });

  const push = () => window?.webContents.send("state", state());
  const itemsChanged = (change: { accountId: number; kind: Kind }) => {
    window?.webContents.send("items", {
      accountId: change.accountId,
      kind: change.kind,
    });
    push();
  };

  const connections = new Map<number, Promise<Connection>>();
  const idle = new Map<number, NodeJS.Timeout>();
  const busy = new Map<number, number>();
  const disconnect = (accountId: number) => {
    clearTimeout(idle.get(accountId));
    idle.delete(accountId);
    connections.delete(accountId);
    closeWorker(accountId);
  };

  const connect = async (accountId: number) => {
    const { platform } = account(accountId);
    const worker = await openWorker(accountId, platform.homeUrl);
    const connection = await SITES[platform.id].connect(
      worker.contents,
      worker.session,
    );
    const owner = `${platform.userPrefix}${connection.user}`;
    const { name } = account(accountId);
    // An account keeps its owner. Someone else signed in to its browser must
    // not have their items mixed in, or removed.
    if (name.startsWith(platform.userPrefix) && name !== owner)
      throw new Error(
        `${platform.name} is signed in as ${owner}, not ${name}. Open ${platform.name} and switch back.`,
      );
    if (name !== owner) {
      db.renameAccount(accountId, owner);
      push();
    }
    return connection;
  };

  /** Runs work on the account's hidden page. An error Vanish does not know closes it, so the next try starts fresh. */
  const withConnection = async <T>(
    accountId: number,
    work: (connection: Connection) => Promise<T>,
  ) => {
    clearTimeout(idle.get(accountId));
    busy.set(accountId, (busy.get(accountId) ?? 0) + 1);
    try {
      const open = await connections.get(accountId)?.catch(() => null);
      // Both windows of an account share one sign-in. If it changed, connecting
      // again checks whose it is, so nothing is changed on another account.
      if (open && !(await open.sameSignIn())) disconnect(accountId);
      const connecting = connections.get(accountId) ?? connect(accountId);
      connections.set(accountId, connecting);
      return await work(await connecting);
    } catch (error) {
      if (!(error instanceof SlowDown || error instanceof Skipped))
        disconnect(accountId);
      throw error;
    } finally {
      const left = (busy.get(accountId) ?? 1) - 1;
      busy.set(accountId, left);
      if (left === 0) {
        clearTimeout(idle.get(accountId));
        idle.set(
          accountId,
          setTimeout(() => disconnect(accountId), IDLE_MS),
        );
      }
    }
  };

  const runner = createRunner({
    db,
    remover: (accountId) =>
      demo
        ? demoRemover
        : {
            remove: (item, action) =>
              withConnection(accountId, (connection) =>
                SITES[account(accountId).platform.id].remove(
                  connection,
                  item,
                  action,
                  PAUSE_MS,
                ),
              ),
          },
    pauseMs: PAUSE_MS,
    onChange: itemsChanged,
  });
  runner.recover();

  const updates = startUpdates((next) => {
    update = next;
    push();
  });

  const browse = async (accountId: number, url?: string) => {
    const { platform, name } = account(accountId);
    if (url && !keepsHost(platform, url))
      throw new Error(`Vanish only opens ${platform.name} here.`);
    await openAccountBrowser(
      accountId,
      `${name} · ${platform.name}`,
      url ?? platform.homeUrl,
      async (contents) => {
        if (recording?.accountId === accountId)
          await recording.recorder.attach(contents);
      },
    );
  };

  const saveJson = async (defaultName: string, data: unknown) => {
    if (!window) return false;
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      defaultPath: path.join(app.getPath("documents"), defaultName),
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (canceled || !filePath) return false;
    writeFileSync(filePath, JSON.stringify(data, null, 2));
    return true;
  };

  const handlers: {
    [Name in CallName]: (
      ...args: z.output<(typeof inputs)[Name]>
    ) => ReturnType<Calls[Name]>;
  } = {
    getState: async () => state(),
    items: async (accountId, kind) => db.items(accountId, kind),
    addAccount: async (platformId) => {
      const platform = PLATFORMS[platformId];
      const count = db
        .accounts()
        .filter((row) => row.platform === platformId).length;
      const accountId = db.addAccount(
        platformId,
        `${platform.name} account ${count + 1}`,
      );
      push();
      await browse(accountId, platform.loginUrl);
      return accountId;
    },
    removeAccount: async (accountId) => {
      runner.stopAccount(accountId);
      if (recording?.accountId === accountId) {
        recording.recorder.stop();
        recording = null;
      }
      disconnect(accountId);
      await forgetAccountSession(accountId);
      db.removeAccount(accountId);
      push();
    },
    openBrowser: async (accountId, url) => browse(accountId, url),
    readExport: async (accountId) => {
      if (!window) return null;
      const { platform } = account(accountId);
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: `Read a ${platform.name} data export`,
        filters: [
          { name: `${platform.name} data export`, extensions: ["zip"] },
        ],
        properties: ["openFile"],
      });
      if (canceled || filePaths.length === 0) return null;
      const read = SITES[platform.id].readExport(await readFile(filePaths[0]));
      if (db.activeRuns().some((run) => run.accountId === accountId))
        throw new Error("Finish or stop this account's cleanup first.");
      // Read after the file picker: a scan may have named the account meanwhile.
      const { name } = account(accountId);
      const owner = read.account && `${platform.userPrefix}${read.account}`;
      // An account is named after its owner once Vanish knows it, so an export
      // from someone else cannot fill it.
      if (owner && name.startsWith(platform.userPrefix) && name !== owner)
        throw new Error(`This export is for ${owner}, not ${name}.`);
      const added = db.saveItems(accountId, read.items, "export");
      if (owner) db.renameAccount(accountId, owner);
      for (const kind of KINDS) itemsChanged({ accountId, kind });
      return { found: read.items.length, added };
    },
    scan: async (accountId, kind) => {
      const { platform } = account(accountId);
      if (demo)
        throw new Error(`The demo does not connect to ${platform.name}.`);
      if (scanning) throw new Error("A scan is already going.");
      if (db.activeRuns().some((run) => run.accountId === accountId))
        throw new Error("Finish or stop this account's cleanup first.");
      const current = { accountId, kind, found: 0 };
      scanning = current;
      push();
      try {
        await withConnection(accountId, (connection) =>
          SITES[platform.id].scan(connection, kind, PAUSE_MS, (items) => {
            db.saveItems(accountId, items, "site");
            current.found += items.length;
            itemsChanged({ accountId, kind });
          }),
        );
        return current.found;
      } finally {
        scanning = null;
        push();
      }
    },
    startRun: async ({ accountId, kind, rule, mode, now }) => {
      if (scanning?.accountId === accountId)
        throw new Error("Wait for the scan to finish first.");
      return runner.start(accountId, kind, rule, mode, now);
    },
    pauseRun: async (runId) => runner.pause(runId),
    resumeRun: async (runId) => runner.resume(runId),
    stopRun: async (runId) => runner.stop(runId),
    saveBackup: async ({ accountId, kind, rule, mode, now }) => {
      const { platform, name } = account(accountId);
      const items = matching(db, accountId, kind, rule, mode, now);
      const saved = await saveJson(
        `vanish-backup-${platform.id}-${kind}-${stamp()}.json`,
        {
          format: "vanish-backup",
          version: 1,
          platform: platform.id,
          account: name,
          kind,
          savedAt: new Date().toISOString(),
          items,
        },
      );
      return { saved, count: items.length };
    },
    history: async () => db.history(),
    getSettings: async () => db.settings(),
    updateSettings: async (change) => {
      db.saveSettings(change);
      return db.settings();
    },
    startRecording: async (accountId) => {
      if (recording) throw new Error("A recording is already going.");
      const { platform } = account(accountId);
      recording = { accountId, recorder: createRecorder(platform, push) };
      push();
      await browse(accountId, platform.homeUrl);
    },
    stopRecording: async ({ save }) => {
      if (!recording) return { saved: false, count: 0 };
      const { accountId, recorder } = recording;
      recording = null;
      const result = recorder.stop();
      push();
      if (!save) return { saved: false, count: result.entries.length };
      const saved = await saveJson(
        `vanish-recording-${account(accountId).platform.id}-${stamp()}.json`,
        { ...result, app: app.getVersion() },
      );
      return { saved, count: result.entries.length };
    },
    installUpdate: () => updates.install(),
    checkForUpdates: () => updates.check(),
  };

  for (const name of Object.keys(inputs) as CallName[]) {
    ipcMain.handle(name, (event, ...args: unknown[]) => {
      // Only the Vanish window may call in. Account browsers have no preload,
      // but a check here costs nothing.
      if (!window || event.sender !== window.webContents)
        throw new Error("Unknown window");
      const parsed = inputs[name].parse(args) as never[];
      return (handlers[name] as (...values: never[]) => unknown)(...parsed);
    });
  }

  const open = () => {
    window = createMainWindow();
    window.on("closed", () => {
      window = null;
      // Account browsers are part of the app, so they close with it.
      if (process.platform !== "darwin") app.quit();
    });
  };
  open();

  app.on("second-instance", () => {
    if (!window) return open();
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.on("activate", () => {
    if (!window) open();
  });
});
