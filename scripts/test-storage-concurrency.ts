import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { calculateDeterministicCIDv1 } from "../core/node/src/lib/cid.js";
import { StorageService } from "../core/node/src/services/StorageService.js";

test("coalesces concurrent getContentFromIPFS calls for the same CID into one gateway race", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "pp-storage-dedup-"));
  try {
    const cid = calculateDeterministicCIDv1("Concurrent gateway payload");
    let fetchCalls = 0;

    const fakeFetch: typeof fetch = async (input) => {
      fetchCalls++;
      await new Promise((r) => setTimeout(r, 25));
      const url = typeof input === "string" ? input : input.toString();
      if (new URL(url).hostname === "ipfs.io") {
        return new Response(
          JSON.stringify({
            title: "Coalesced Dispatch",
            content: "Concurrent gateway payload",
            tags: ["dedup"],
            timestamp: "2026-12-01T12:00:00Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("miss", { status: 503 });
    };

    const service = new StorageService({
      cacheDir,
      maxMemoryCacheEntries: 10,
      fetchImpl: fakeFetch,
      gatewayTimeoutMs: 2000,
    });

    const results = await Promise.all([
      service.getContentFromIPFS(cid),
      service.getContentFromIPFS(cid),
      service.getContentFromIPFS(cid),
      service.getContentFromIPFS(cid),
      service.getContentFromIPFS(cid),
    ]);

    for (const res of results) {
      assert.equal(res.title, "Coalesced Dispatch");
    }

    const callsAfterFirstWave = fetchCalls;
    // All 5 concurrent callers shared one gateway batch (at most 8 unique gateways, never 5x8 = 40)
    assert.ok(
      callsAfterFirstWave <= 8,
      `expected single gateway batch (<= 8 fetch calls), got ${callsAfterFirstWave}`
    );
    assert.equal(service.getCacheStats().inFlightCount, 0);
    assert.equal(service.getCacheStats().memoryEntries, 1);

    // Subsequent call hits LRU memory cache without invoking fetch or disk
    const cached = await service.getContentFromIPFS(cid);
    assert.equal(cached.title, "Coalesced Dispatch");
    assert.equal(fetchCalls, callsAfterFirstWave);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("clears in-flight promise on failure so subsequent retries succeed and evicts LRU entries cleanly", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "pp-storage-lru-"));
  try {
    const cid1 = calculateDeterministicCIDv1("LRU article 1");
    const cid2 = calculateDeterministicCIDv1("LRU article 2");
    const cid3 = calculateDeterministicCIDv1("LRU article 3");

    let failWave = true;
    let calls = 0;

    const fakeFetch: typeof fetch = async (input) => {
      calls++;
      if (failWave) {
        return new Response("upstream failure", { status: 502 });
      }
      const url = typeof input === "string" ? input : input.toString();
      const matched = url.includes(cid1)
        ? "Article 1"
        : url.includes(cid2)
          ? "Article 2"
          : "Article 3";
      return new Response(
        JSON.stringify({
          title: matched,
          content: matched,
          tags: [],
          timestamp: "2026-12-01T12:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const service = new StorageService({
      cacheDir,
      maxMemoryCacheEntries: 2,
      fetchImpl: fakeFetch,
      gatewayTimeoutMs: 2000,
    });

    await assert.rejects(service.getContentFromIPFS(cid1), /Failed to fetch content/);
    assert.equal(service.getCacheStats().inFlightCount, 0);

    // Next attempt recovers cleanly
    failWave = false;
    assert.equal((await service.getContentFromIPFS(cid1)).title, "Article 1");
    assert.equal((await service.getContentFromIPFS(cid2)).title, "Article 2");

    // Touch cid1 so cid2 becomes least-recently-used before adding cid3
    assert.equal((await service.getContentFromIPFS(cid1)).title, "Article 1");
    assert.equal((await service.getContentFromIPFS(cid3)).title, "Article 3");

    assert.equal(service.getCacheStats().memoryEntries, 2);

    const callsBeforeHit = calls;
    // cid1 should still be warm in memory cache (0 new fetch calls even though cache size = 2)
    assert.equal((await service.getContentFromIPFS(cid1)).title, "Article 1");
    assert.equal(calls, callsBeforeHit);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("rejects malformed CIDs before touching caches or gateways", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "pp-storage-badcid-"));
  try {
    let fetched = false;
    const service = new StorageService({
      cacheDir,
      fetchImpl: async () => {
        fetched = true;
        return new Response("", { status: 200 });
      },
    });
    await assert.rejects(service.getContentFromIPFS("../etc/passwd"));
    assert.equal(fetched, false);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("rejects non-article gateway JSON responses and resolves from healthy peer", async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "pp-storage-badjson-"));
  try {
    const cid = calculateDeterministicCIDv1("Valid fallback payload");
    const service = new StorageService({
      cacheDir,
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (new URL(url).hostname === "dweb.link") {
          return new Response(
            JSON.stringify({
              title: "Healthy Gateway Dispatch",
              content: "Valid fallback payload",
              tags: [],
              timestamp: "2026-12-01T12:00:00Z",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ error: "gateway overloaded" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      gatewayTimeoutMs: 2000,
    });

    const data = await service.getContentFromIPFS(cid);
    assert.equal(data.title, "Healthy Gateway Dispatch");
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
