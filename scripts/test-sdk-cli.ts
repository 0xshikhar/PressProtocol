import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageUrl = new URL("../packages/sdk/package.json", import.meta.url);
const { version } = JSON.parse(readFileSync(packageUrl, "utf8"));
const loader = createRequire(packageUrl).resolve("tsx");
const cli = fileURLToPath(new URL("../packages/sdk/src/bin/cli.ts", import.meta.url));

function runCli(args: string[], cwd: string = tmpdir()) {
  return spawnSync(process.execPath, ["--import", loader, cli, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
  });
}

function runCliAsync(args: string[], cwd: string = tmpdir()): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", loader, cli, ...args], { cwd });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("runCliAsync timed out"));
    }, 10_000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

for (const flag of ["--version", "-v"]) {
  test(`${flag} prints the SDK version from another working directory`, () => {
    const result = runCli([flag]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.trim(), `pressprotocol v${version}`);
  });
}

test("help documents both version flags and verify command", () => {
  const result = runCli(["--help"]);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--version, -v\s+Show/);
  assert.match(result.stdout, /\bverify\b/);
});

test("verify validates local air-gapped .pressproof.json and rejects tampering", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "pressprotocol-cli-verify-"));
  try {
    const {
      generateKeypairSync,
      calculateDeterministicCIDv1,
      signArticleV2,
    } = await import("../packages/sdk/src/index.ts");

    const keypair = generateKeypairSync();
    const content = "# Air-Gapped Dispatch\n\nVerified offline.";
    const title = "Offline Dispatch";
    const tags = ["audit"];
    const timestamp = "2026-12-01T12:00:00.000Z";
    const cid = calculateDeterministicCIDv1(content);
    const signature = await signArticleV2({ title, tags, timestamp, content }, keypair.privateKey);

    const proofPath = path.join(workDir, "sample.pressproof.json");
    const validProof = {
      cid,
      title,
      content,
      tags,
      timestamp,
      publisher: { publicKey: keypair.publicKey, signature },
    };
    writeFileSync(proofPath, JSON.stringify(validProof, null, 2), "utf8");

    const ok = runCli(["verify", proofPath, "--json"], workDir);
    assert.ifError(ok.error);
    assert.equal(ok.status, 0, ok.stderr || ok.stdout);
    const okJson = JSON.parse(ok.stdout);
    assert.equal(okJson.mode, "local-proof");
    assert.equal(okJson.valid, true);
    assert.equal(okJson.cidMatches, true);
    assert.equal(okJson.isValid, true);

    const tamperedPath = path.join(workDir, "tampered.pressproof.json");
    writeFileSync(
      tamperedPath,
      JSON.stringify({ ...validProof, content: "# Tampered" }, null, 2),
      "utf8"
    );
    const bad = runCli(["verify", tamperedPath, "--json"], workDir);
    assert.equal(bad.status, 1);
    const badJson = JSON.parse(bad.stdout);
    assert.equal(badJson.valid, false);
    assert.equal(badJson.cidMatches, false);
    assert.equal(badJson.isValid, false);

    const missing = runCli(["verify", path.join(workDir, "missing.pressproof.json")], workDir);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Proof file not found/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("verify resolves and validates a network CID", async () => {
  const {
    generateKeypairSync,
    calculateDeterministicCIDv1,
    signArticleV2,
  } = await import("../packages/sdk/src/index.ts");

  const keypair = generateKeypairSync();
  const content = "# Network Dispatch\n\nServed from mock daemon.";
  const title = "Network Dispatch";
  const tags = ["network"];
  const timestamp = "2026-12-01T12:00:00.000Z";
  const cid = calculateDeterministicCIDv1(content);
  const signature = await signArticleV2({ title, tags, timestamp, content }, keypair.privateKey);

  const server = http.createServer((req, res) => {
    if (req.url === `/api/content/${cid}`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            cid,
            title,
            content,
            tags,
            createdAt: timestamp,
            publisher: { publicKey: keypair.publicKey, signature },
            signature,
          },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    const endpoint = `http://127.0.0.1:${addr.port}`;

    const res = await runCliAsync(["verify", cid, "--endpoint", endpoint, "--json"]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const out = JSON.parse(res.stdout);
    assert.equal(out.mode, "network");
    assert.equal(out.cid, cid);
    assert.equal(out.valid, true);
  } finally {
    server.close();
  }
});
