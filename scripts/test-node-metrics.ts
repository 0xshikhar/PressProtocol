import assert from "node:assert/strict";
import { test } from "node:test";
import { buildServer } from "../core/node/src/index.js";

test("GET /metrics exposes valid Prometheus v0.0.4 format and tracks requests", async () => {
  const prevToken = process.env.METRICS_AUTH_TOKEN;
  const prevIps = process.env.METRICS_ALLOWED_IPS;
  delete process.env.METRICS_AUTH_TOKEN;
  delete process.env.METRICS_ALLOWED_IPS;

  const app = await buildServer({ logger: false });
  try {
    const healthRes = await app.inject({ method: "GET", url: "/health" });
    assert.equal(healthRes.statusCode, 200);

    const statusRes = await app.inject({ method: "GET", url: "/api/node/status" });
    assert.equal(statusRes.statusCode, 200);

    const res = await app.inject({ method: "GET", url: "/metrics" });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers["content-type"]), /^text\/plain; version=0\.0\.4/);

    const remoteDenied = await app.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "203.0.113.5",
    });
    assert.equal(remoteDenied.statusCode, 403);

    const body = res.body;
    assert.match(body, /# TYPE process_resident_memory_bytes gauge/);
    assert.match(body, /# TYPE process_cpu_user_seconds_total counter/);
    assert.match(body, /# TYPE pressprotocol_dht_peers_total gauge/);
    assert.match(body, /# TYPE pressprotocol_published_articles_total counter/);
    assert.match(body, /# TYPE pressprotocol_tor_circuits_active gauge/);
    assert.match(body, /pressprotocol_requests_total\{method="GET",route="\/health",status="200"\} 1/);
    assert.match(body, /pressprotocol_requests_total\{method="GET",route="\/api\/node\/status",status="200"\} 1/);
    assert.match(body, /pressprotocol_request_duration_seconds_bucket\{method="GET",route="\/health",le="\+Inf"\} 1/);
  } finally {
    await app.close();
    if (prevToken !== undefined) process.env.METRICS_AUTH_TOKEN = prevToken;
    if (prevIps !== undefined) process.env.METRICS_ALLOWED_IPS = prevIps;
  }
});

test("GET /metrics enforces METRICS_AUTH_TOKEN and METRICS_ALLOWED_IPS CIDR filtering", async () => {
  const prevToken = process.env.METRICS_AUTH_TOKEN;
  const prevIps = process.env.METRICS_ALLOWED_IPS;

  const app = await buildServer({ logger: false });
  try {
    process.env.METRICS_AUTH_TOKEN = "prom-secret-token";
    process.env.METRICS_ALLOWED_IPS = "127.0.0.1,10.0.0.0/8";

    const unauth = await app.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "127.0.0.1",
    });
    assert.equal(unauth.statusCode, 401);

    const wrongIp = await app.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "192.168.1.50",
      headers: { authorization: "Bearer prom-secret-token" },
    });
    assert.equal(wrongIp.statusCode, 403);

    const allowedCidr = await app.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "10.24.5.9",
      headers: { authorization: "Bearer prom-secret-token" },
    });
    assert.equal(allowedCidr.statusCode, 200);
  } finally {
    await app.close();
    if (prevToken === undefined) delete process.env.METRICS_AUTH_TOKEN;
    else process.env.METRICS_AUTH_TOKEN = prevToken;
    if (prevIps === undefined) delete process.env.METRICS_ALLOWED_IPS;
    else process.env.METRICS_ALLOWED_IPS = prevIps;
  }
});
