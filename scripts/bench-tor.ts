import * as http from 'http';
import * as net from 'net';
import assert from 'node:assert/strict';
import { TorService } from '../core/node/src/services/TorService.js';

interface HarnessState {
  socksPort: number;
  socksConnections: number;
  httpRequests: number;
  requestedDomains: string[];
  close: () => Promise<void>;
}

/**
 * Starts a local RFC 1928 SOCKS5 server + keep-alive HTTP/1.1 origin server
 * that simulates cold Tor circuit setup latency once per new SOCKS5 tunnel.
 */
async function startSocks5BenchmarkHarness(handshakeDelayMs: number): Promise<HarnessState> {
  let httpRequests = 0;
  let socksConnections = 0;
  const requestedDomains: string[] = [];
  const openSockets = new Set<net.Socket>();

  const httpServer = http.createServer((req, res) => {
    httpRequests += 1;
    const payload = JSON.stringify({ ok: true, path: req.url ?? '/' });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(payload)),
      Connection: 'keep-alive',
    });
    res.end(req.method === 'HEAD' ? undefined : payload);
  });
  httpServer.keepAliveTimeout = 30_000;

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const httpAddr = httpServer.address() as net.AddressInfo;

  const socksServer = net.createServer((client) => {
    socksConnections += 1;
    openSockets.add(client);
    client.on('close', () => openSockets.delete(client));

    let stage: 'greeting' | 'request' | 'tunnel' = 'greeting';
    let buffer = Buffer.alloc(0);
    let upstream: net.Socket | null = null;

    const cleanup = () => {
      if (upstream && !upstream.destroyed) upstream.destroy();
      if (!client.destroyed) client.destroy();
    };
    client.on('error', cleanup);

    client.on('data', (chunk) => {
      if (stage === 'tunnel' && upstream) {
        upstream.write(chunk);
        return;
      }

      buffer = Buffer.concat([buffer, chunk]);

      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        const nMethods = buffer[1];
        if (buffer.length < 2 + nMethods) return;
        buffer = buffer.subarray(2 + nMethods);
        stage = 'request';
        client.write(Buffer.from([0x05, 0x00]));
      }

      if (stage === 'request') {
        if (buffer.length < 5) return;
        const cmd = buffer[1];
        const atyp = buffer[3];
        let headerLen = 0;
        let targetHost = '';

        if (atyp === 0x01) {
          headerLen = 10;
          if (buffer.length < headerLen) return;
          targetHost = Array.from(buffer.subarray(4, 8)).join('.');
        } else if (atyp === 0x03) {
          const domainLen = buffer[4];
          headerLen = 5 + domainLen + 2;
          if (buffer.length < headerLen) return;
          targetHost = buffer.subarray(5, 5 + domainLen).toString('utf8');
        } else {
          cleanup();
          return;
        }

        if (cmd !== 0x01) {
          client.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }

        requestedDomains.push(targetHost);
        const remaining = buffer.subarray(headerLen);
        buffer = Buffer.alloc(0);
        stage = 'tunnel';

        // Simulate Tor 3-hop circuit establishment cost on fresh SOCKS5 tunnels.
        setTimeout(() => {
          if (client.destroyed) return;
          upstream = net.connect(httpAddr.port, '127.0.0.1', () => {
            openSockets.add(upstream!);
            upstream!.on('close', () => openSockets.delete(upstream!));
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (remaining.length > 0) {
              upstream!.write(remaining);
            }
            upstream!.on('data', (data) => {
              if (!client.destroyed) client.write(data);
            });
            upstream!.on('error', cleanup);
          });
          upstream.on('error', cleanup);
        }, handshakeDelayMs);
      }
    });
  });

  await new Promise<void>((resolve) => socksServer.listen(0, '127.0.0.1', resolve));
  const socksAddr = socksServer.address() as net.AddressInfo;

  return {
    socksPort: socksAddr.port,
    get socksConnections() {
      return socksConnections;
    },
    get httpRequests() {
      return httpRequests;
    },
    requestedDomains,
    close: async () => {
      for (const s of openSockets) s.destroy();
      await Promise.all([
        new Promise<void>((resolve) => socksServer.close(() => resolve())),
        new Promise<void>((resolve) => httpServer.close(() => resolve())),
      ]);
    },
  };
}

async function main() {
  const liveTarget = process.env.TOR_BENCH_TARGET;
  if (liveTarget) {
    console.log(`🧅 Running live Tor circuit benchmark against ${liveTarget}...`);
    const tor = new TorService();
    try {
      const result = await tor.benchmarkOnionCircuit(liveTarget, {
        samples: Number(process.env.TOR_BENCH_SAMPLES ?? 5),
        warmup: 1,
        compareUnpooled: true,
        timeoutMs: 30_000,
      });
      console.log(JSON.stringify({ benchmark: result, poolStats: tor.getPoolStats() }, null, 2));
      assert(result && result.samplesSucceeded > 0, 'Expected at least one live Tor probe to succeed');
    } finally {
      tor.destroy();
    }
    return;
  }

  console.log('🧅 Running local SOCKS5h Tor circuit pooling benchmark...');
  const handshakeDelayMs = 25;
  const harness = await startSocks5BenchmarkHarness(handshakeDelayMs);
  const tor = new TorService({ proxyHost: '127.0.0.1', proxyPort: harness.socksPort });

  try {
    const onionUrl = 'http://6wst2skhjdkaltwvy37clw2mzk75lteq66qu5qzg3ujhresdhloy63yd.onion/api/node/health';
    const result = await tor.benchmarkOnionCircuit(onionUrl, {
      samples: 10,
      warmup: 1,
      compareUnpooled: true,
      timeoutMs: 5_000,
    });

    assert(result !== null, 'Benchmark should return latency metrics');
    assert.equal(result.samplesSucceeded, 10, 'All 10 pooled probes should succeed');
    assert(result.p95Ms !== null && result.unpooledP95Ms !== null, 'Both pooled and unpooled p95 must be recorded');
    assert(
      result.p95ImprovementPct !== null && result.p95ImprovementPct !== undefined && result.p95ImprovementPct > 25,
      `Expected >25% p95 latency reduction with keep-alive pooling, got ${result.p95ImprovementPct}%`,
    );

    // 1 connection for warmup + 10 pooled requests, plus 10 connections for 10 unpooled requests = 11 total SOCKS connections.
    assert.equal(
      harness.socksConnections,
      11,
      `Expected 1 pooled SOCKS tunnel + 10 unpooled tunnels (11), saw ${harness.socksConnections}`,
    );
    assert.equal(harness.httpRequests, 21, 'Expected 1 warmup + 10 pooled + 10 unpooled HTTP requests');
    assert(
      harness.requestedDomains.every((d) => d.endsWith('.onion')),
      'All SOCKS5 requests should preserve .onion hostname via socks5h://',
    );

    const poolStats = tor.getPoolStats();
    assert.equal(poolStats.misses, 1, 'Pooled SocksProxyAgent should be initialized once');
    assert(poolStats.hits >= 10, 'Subsequent pooled probes should reuse cached SocksProxyAgent');

    const roundedLatency = await tor.measureOnionLatency(onionUrl);
    assert(
      typeof roundedLatency === 'number' && Number.isInteger(roundedLatency),
      'measureOnionLatency must return an integer ms value compatible with Prisma Int column',
    );

    const invalidScheme = await tor.measureOnionLatency('ftp://invalid.onion/test');
    assert.equal(invalidScheme, null, 'Non-HTTP schemes should cleanly return null');

    const deadTor = new TorService({ proxyHost: '127.0.0.1', proxyPort: 1 });
    try {
      const deadLatency = await deadTor.measureOnionLatency(onionUrl, { timeoutMs: 250 });
      assert.equal(deadLatency, null, 'Unreachable Tor proxy must return null instead of throwing or fabricating');
    } finally {
      deadTor.destroy();
    }

    console.log(
      JSON.stringify(
        {
          target: result.target,
          pooledP50Ms: result.p50Ms,
          pooledP95Ms: result.p95Ms,
          unpooledP50Ms: result.unpooledP50Ms,
          unpooledP95Ms: result.unpooledP95Ms,
          p95ImprovementPct: result.p95ImprovementPct,
          socksConnectionsOpened: harness.socksConnections,
          httpRequestsServed: harness.httpRequests,
          poolStats: tor.getPoolStats(),
        },
        null,
        2,
      ),
    );
    console.log('✅ Tor SOCKS5h pooling benchmark & regression assertions passed.');
  } finally {
    tor.destroy();
    await harness.close();
  }
}

main().catch((err) => {
  console.error('❌ Tor benchmark failed:', err);
  process.exit(1);
});
