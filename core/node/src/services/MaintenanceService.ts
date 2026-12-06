import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { embeddedDB } from '../lib/embedded-db.js';
import { prisma } from '../lib/prisma.js';

const BYTES_PER_GB = 1024 * 1024 * 1024;
const DEFAULT_MAX_STORAGE_GB = 10;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface StorageTelemetry {
  cacheBytes: number;
  cacheFiles: number;
  maxStorageBytes: number;
  dbBytes: number;
  walBytes: number;
  prunedFilesTotal: number;
  lastCompactedAt: string | null;
}

export interface MaintenanceResult {
  checkpointed: boolean;
  compactedStore: boolean;
  prunedFiles: number;
  reclaimedBytes: number;
  telemetry: StorageTelemetry;
}

export interface MaintenanceServiceOptions {
  dataDir?: string;
  maxStorageBytes?: number;
  intervalMs?: number;
  getPinnedCids?: () => string[];
}

function parseMaxStorageBytes(): number {
  const raw = process.env.MAX_STORAGE_GB;
  if (!raw) return DEFAULT_MAX_STORAGE_GB * BYTES_PER_GB;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_MAX_STORAGE_GB * BYTES_PER_GB;
  }
  return Math.floor(parsed * BYTES_PER_GB);
}

export class MaintenanceService {
  private readonly dataDir: string;
  private readonly maxStorageBytesOverride?: number;
  private readonly intervalMs: number;
  private readonly getPinnedCidsFn: () => string[];
  private scheduler: ReturnType<typeof setInterval> | null = null;
  private prunedFilesTotal = 0;
  private lastCompactedAt: string | null = null;

  constructor(options: MaintenanceServiceOptions = {}) {
    this.dataDir = options.dataDir ?? env.DATA_DIR;
    this.maxStorageBytesOverride = options.maxStorageBytes;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.getPinnedCidsFn = options.getPinnedCids ?? (() => embeddedDB.getPins());
  }

  private get maxStorageBytes(): number {
    return this.maxStorageBytesOverride ?? parseMaxStorageBytes();
  }

  private get cacheDir(): string {
    return path.join(this.dataDir, 'content-cache');
  }

  private get dbDir(): string {
    return path.join(this.dataDir, 'db');
  }

  private resolveSqlitePath(): string | null {
    const dbUrl = process.env.DATABASE_URL ?? env.DATABASE_URL ?? '';
    if (dbUrl.startsWith('file:')) {
      const target = dbUrl.slice('file:'.length).split('?')[0];
      return path.isAbsolute(target) ? target : path.resolve(this.dataDir, target);
    }
    if (fs.existsSync(this.dbDir)) {
      const sqliteEntry = fs
        .readdirSync(this.dbDir)
        .find((name) => name.endsWith('.db') || name.endsWith('.sqlite'));
      if (sqliteEntry) {
        return path.join(this.dbDir, sqliteEntry);
      }
    }
    return null;
  }

  getStorageTelemetry(): StorageTelemetry {
    let cacheBytes = 0;
    let cacheFiles = 0;

    if (fs.existsSync(this.cacheDir)) {
      for (const entry of fs.readdirSync(this.cacheDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.endsWith('.tmp')) continue;
        try {
          const stat = fs.statSync(path.join(this.cacheDir, entry.name));
          cacheBytes += stat.size;
          cacheFiles++;
        } catch {
          // Ignore file removed concurrently
        }
      }
    }

    let dbBytes = 0;
    let walBytes = 0;
    if (fs.existsSync(this.dbDir)) {
      for (const entry of fs.readdirSync(this.dbDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        try {
          const stat = fs.statSync(path.join(this.dbDir, entry.name));
          if (entry.name.endsWith('-wal')) {
            walBytes += stat.size;
          } else {
            dbBytes += stat.size;
          }
        } catch {
          // Ignore concurrent updates
        }
      }
    }

    return {
      cacheBytes,
      cacheFiles,
      maxStorageBytes: this.maxStorageBytes,
      dbBytes,
      walBytes,
      prunedFilesTotal: this.prunedFilesTotal,
      lastCompactedAt: this.lastCompactedAt,
    };
  }

  private async checkpointSqliteIfConfigured(): Promise<boolean> {
    const sqlitePath = this.resolveSqlitePath();
    if (!sqlitePath) return false;

    const executeRaw = (prisma as any)?.$executeRawUnsafe;
    if (typeof executeRaw !== 'function') return false;

    try {
      await executeRaw.call(prisma, 'PRAGMA wal_checkpoint(TRUNCATE);');
      await executeRaw.call(prisma, 'PRAGMA incremental_vacuum;');
      return true;
    } catch {
      return false;
    }
  }

  private compactEmbeddedStore(): boolean {
    const storePath = path.join(this.dbDir, 'store.json');
    if (!fs.existsSync(storePath)) return false;

    try {
      const raw = fs.readFileSync(storePath, 'utf-8');
      const parsed = JSON.parse(raw);
      const compact = JSON.stringify(parsed);
      if (Buffer.byteLength(compact, 'utf-8') < Buffer.byteLength(raw, 'utf-8')) {
        const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpPath, compact, 'utf-8');
        fs.renameSync(tmpPath, storePath);
        this.lastCompactedAt = new Date().toISOString();
        return true;
      }
      this.lastCompactedAt = new Date().toISOString();
      return false;
    } catch {
      return false;
    }
  }

  private pruneUnpinnedCache(): { prunedFiles: number; reclaimedBytes: number } {
    if (!fs.existsSync(this.cacheDir)) {
      return { prunedFiles: 0, reclaimedBytes: 0 };
    }

    const pinned = new Set(this.getPinnedCidsFn());
    const entries: Array<{ filePath: string; cid: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;

    for (const dirent of fs.readdirSync(this.cacheDir, { withFileTypes: true })) {
      if (!dirent.isFile() || dirent.name.endsWith('.tmp')) continue;
      const filePath = path.join(this.cacheDir, dirent.name);
      try {
        const stat = fs.statSync(filePath);
        totalBytes += stat.size;
        const cid = dirent.name.endsWith('.json') ? dirent.name.slice(0, -5) : dirent.name;
        if (!pinned.has(cid)) {
          entries.push({ filePath, cid, size: stat.size, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // Ignore transient cache files
      }
    }

    const limit = this.maxStorageBytes;
    if (totalBytes <= limit) {
      return { prunedFiles: 0, reclaimedBytes: 0 };
    }

    // Evict oldest unpinned cached blocks first (LRU) until under MAX_STORAGE_GB
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let prunedFiles = 0;
    let reclaimedBytes = 0;

    for (const entry of entries) {
      if (totalBytes <= limit) break;
      try {
        fs.unlinkSync(entry.filePath);
        totalBytes -= entry.size;
        reclaimedBytes += entry.size;
        prunedFiles++;
        this.prunedFilesTotal++;
      } catch {
        // Ignore file already deleted
      }
    }

    if (prunedFiles > 0) {
      console.info(
        JSON.stringify({
          component: 'MaintenanceService',
          event: 'cache_pruned',
          prunedFiles,
          reclaimedBytes,
          remainingCacheBytes: totalBytes,
          maxStorageBytes: limit,
        })
      );
    }

    return { prunedFiles, reclaimedBytes };
  }

  async runMaintenanceCycle(): Promise<MaintenanceResult> {
    const checkpointed = await this.checkpointSqliteIfConfigured();
    const compactedStore = this.compactEmbeddedStore();
    const { prunedFiles, reclaimedBytes } = this.pruneUnpinnedCache();
    const telemetry = this.getStorageTelemetry();

    return {
      checkpointed,
      compactedStore,
      prunedFiles,
      reclaimedBytes,
      telemetry,
    };
  }

  startScheduler(): void {
    if (this.scheduler) return;
    this.scheduler = setInterval(() => {
      void this.runMaintenanceCycle().catch((err) => {
        console.warn('Storage maintenance cycle failed:', err);
      });
    }, this.intervalMs);
    this.scheduler.unref();
  }

  stopScheduler(): void {
    if (!this.scheduler) return;
    clearInterval(this.scheduler);
    this.scheduler = null;
  }
}

export const maintenanceService = new MaintenanceService();
