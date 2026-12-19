import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("prunes oldest unpinned LRU cache files while preserving pinned CIDs and compacts store.json", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "pp-maint-"));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  try {
    const { MaintenanceService } = await import("../core/node/src/services/MaintenanceService.js");
    const cacheDir = path.join(dataDir, "content-cache");
    const dbDir = path.join(dataDir, "db");
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(dbDir, { recursive: true });

    const pinnedCid = "bafkreipinnedarticle00000000000000000000000000000000000000";
    const oldUnpinnedCid = "bafkreioldunpinned0000000000000000000000000000000000000000";
    const freshUnpinnedCid = "bafkreifreshunpinned00000000000000000000000000000000000000";

    const chunk = "x".repeat(400);
    const oldPath = path.join(cacheDir, `${oldUnpinnedCid}.json`);
    const pinnedPath = path.join(cacheDir, `${pinnedCid}.json`);
    const freshPath = path.join(cacheDir, `${freshUnpinnedCid}.json`);

    writeFileSync(oldPath, chunk);
    writeFileSync(pinnedPath, chunk);
    writeFileSync(freshPath, chunk);

    const nowSec = Date.now() / 1000;
    utimesSync(oldPath, nowSec - 300, nowSec - 300);
    utimesSync(pinnedPath, nowSec - 600, nowSec - 600);
    utimesSync(freshPath, nowSec - 10, nowSec - 10);

    const storePath = path.join(dbDir, "store.json");
    writeFileSync(storePath, JSON.stringify({ content: [{ id: "1", title: "Alpha" }] }, null, 4));
    const initialStoreSize = readFileSync(storePath).byteLength;

    const service = new MaintenanceService({
      dataDir,
      maxStorageBytes: 850,
      getPinnedCids: () => [pinnedCid],
    });

    const result = await service.runMaintenanceCycle();
    assert.equal(result.compactedStore, true);
    assert.equal(result.prunedFiles, 1);
    assert.ok(result.reclaimedBytes >= 400);
    assert.ok(readFileSync(storePath).byteLength < initialStoreSize);

    assert.equal(existsSync(oldPath), false, "oldest unpinned file must be pruned");
    assert.equal(existsSync(pinnedPath), true, "pinned CID must never be pruned");
    assert.equal(existsSync(freshPath), true, "newer unpinned file stays within quota");

    assert.equal(result.telemetry.cacheFiles, 2);
    assert.ok(result.telemetry.cacheBytes <= 850);
    assert.equal(result.telemetry.prunedFilesTotal, 1);
    assert.ok(result.telemetry.lastCompactedAt);
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("exposes storage cache and limit telemetry in GET /api/node/status", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "pp-maint-http-"));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  const { buildServer } = await import("../core/node/src/index.js");
  const app = await buildServer({ logger: false });
  try {
    const res = await app.inject({ method: "GET", url: "/api/node/status" });
    assert.equal(res.statusCode, 200);
    const body = res.json() as any;
    assert.equal(typeof body.storage.cacheBytes, "number");
    assert.equal(typeof body.storage.cacheFiles, "number");
    assert.equal(typeof body.storage.maxStorageBytes, "number");
    assert.equal(typeof body.storage.dbBytes, "number");
    assert.equal(typeof body.storage.walBytes, "number");
    assert.equal(typeof body.storage.prunedFilesTotal, "number");
  } finally {
    await app.close();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  }
});
