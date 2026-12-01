// Ensure Promise.withResolvers is available across Node.js versions (e.g. Node 20 LTS) for Helia
if (typeof (Promise as any).withResolvers === 'undefined') {
  (Promise as any).withResolvers = function <T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: any) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

import Fastify, { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyRateLimit from '@fastify/rate-limit';
import { pathToFileURL } from 'node:url';
import { env } from './config/env.js';
import { prisma } from './lib/prisma.js';
import { contentRoutes } from './routes/content.js';
import { resolveRoutes } from './routes/resolve.js';
import { discoveryRoutes } from './routes/discovery.js';
import { identityRoutes } from './routes/identity.js';
import { mirrorsRoutes } from './routes/mirrors.js';
import { uploadRoutes } from './routes/upload.js';
import { manifestRoutes } from './routes/manifest.js';
import { nodeRoutes } from './routes/node.js';
import { bridgeRoutes } from './routes/bridge.js';
import { v1Routes } from './routes/v1.js';
import { torService } from './services/TorService.js';
import { ipfsDHTService } from './services/IPFSDHTService.js';
import { metricsService } from './services/MetricsService.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

/**
 * Builds the Fastify app with all plugins and routes, without listening.
 * Exported for in-process route testing via fastify.inject().
 */
export async function buildServer(options?: { logger?: boolean }): Promise<FastifyInstance> {
  const loggerEnabled = options?.logger ?? env.NODE_ENV === 'development';
  const fastify = Fastify({
    bodyLimit: 2 * 1024 * 1024, // 2 MiB cap on JSON/urlencoded bodies
    logger: loggerEnabled
      ? {
          level: env.NODE_ENV === 'development' ? 'info' : 'warn',
          transport:
            env.NODE_ENV === 'development'
              ? {
                  target: 'pino-pretty',
                  options: {
                    colorize: true,
                    translateTime: 'HH:MM:ss Z',
                    ignore: 'pid,hostname',
                  },
                }
              : undefined,
        }
      : false,
  });

  // Capture the exact request body bytes (needed for webhook HMAC verification)
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    (_req as any).rawBody = body;
    try {
      done(null, JSON.parse(body as string));
    } catch (err: any) {
      err.statusCode = 400;
      done(err);
    }
  });

  // Register plugins
  await fastify.register(fastifyRateLimit, {
    global: true,
    max: 600,
    timeWindow: '1 minute',
  });

  await fastify.register(cors, {
    origin: env.CORS_ORIGIN.split(',').map(origin => origin.trim()),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  });

  await fastify.register(multipart, {
    limits: {
      fieldNameSize: 100,
      fieldSize: 100,
      fields: 10,
      fileSize: 10 * 1024 * 1024, // 10MB
      files: 5,
      headerPairs: 2000,
    },
  });

  // Request timing & Prometheus metrics collection
  const requestStartTimes = new WeakMap<object, bigint>();
  fastify.addHook('onRequest', async (request) => {
    requestStartTimes.set(request, process.hrtime.bigint());
  });
  fastify.addHook('onResponse', async (request, reply) => {
    const start = requestStartTimes.get(request);
    const elapsedSeconds = start ? Number(process.hrtime.bigint() - start) / 1_000_000_000 : 0;
    const route = request.routeOptions?.url || 'unmatched';
    if (route !== '/metrics') {
      metricsService.recordRequest(request.method, route, reply.statusCode, elapsedSeconds);
    }
  });

  // Prometheus text exposition endpoint
  fastify.get('/metrics', async (request, reply) => {
    const auth = metricsService.authorizeRequest(request.headers.authorization, request.ip);
    if (!auth.allowed) {
      return reply.status(auth.status).send({ success: false, error: auth.error });
    }
    const payload = await metricsService.renderPrometheus();
    return reply
      .header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(payload);
  });

  // Health check routes
  fastify.get('/health', async () => {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      service: 'anonpress-backend',
    };
  });

  fastify.get('/health/ready', async (_request, reply) => {
    try {
      // Check database connection if configured
      if (env.DATABASE_URL) {
        await prisma.$queryRaw`SELECT 1`;
      }

      return reply.send({
        status: 'ready',
        timestamp: new Date().toISOString(),
        database: env.DATABASE_URL ? 'connected' : 'embedded',
      });
    } catch (error) {
      return reply.status(503).send({
        status: 'not ready',
        timestamp: new Date().toISOString(),
        database: 'disconnected',
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  });

  fastify.get('/health/live', async () => {
    return {
      status: 'alive',
      timestamp: new Date().toISOString(),
    };
  });

  // Register API routes
  await fastify.register(nodeRoutes);
  await fastify.register(contentRoutes);
  await fastify.register(resolveRoutes);
  await fastify.register(discoveryRoutes);
  await fastify.register(identityRoutes);
  await fastify.register(mirrorsRoutes);
  await fastify.register(uploadRoutes);
  await fastify.register(manifestRoutes);
  await fastify.register(bridgeRoutes);
  await fastify.register(v1Routes);

  // Root route
  fastify.get('/', async () => {
    const onionAddress = await torService.getSelfOnionAddress();
    return {
      name: 'PressProtocol Sovereign Node API',
      version: '1.0.0-sovereign',
      specification: 'RFC-PP-009-ENTERPRISE-GATEWAY-AND-API',
      description: 'Universal decentralized publishing substrate, P2P federation, OpenAPI 3.1 gateway, and multi-tenant publishing engine',
      onionAddress: onionAddress || 'Pending daemon startup',
      endpoints: {
        nodeStatus: '/api/node/status',
        nodeHealth: '/api/node/health',
        federationPeers: '/api/node/federation/peers',
        federationGossip: '/api/node/gossip',
        federationPolicy: '/api/node/federation/policy',
        content: '/api/content',
        resolve: '/api/resolve/:cid',
        discovery: '/api/discovery',
        identity: '/api/identity',
        mirrors: '/api/mirrors/:cid/health',
        uploadImage: '/api/upload/image',
        uploadJson: '/api/upload/json',
        manifest: '/api/manifest/:cid',
        manifestsRecent: '/api/manifests/recent',
        manifestsStats: '/api/manifests/stats',
        bridgeStatus: '/api/bridge/status',
        bridgeMedium: '/api/bridge/medium',
        bridgeSubstack: '/api/bridge/substack',
        bridgeGhost: '/api/bridge/ghost',
        bridgeStrapi: '/api/bridge/strapi',
        bridgeCms: '/api/bridge/cms',
        bridgeCleanse: '/api/bridge/cleanse',
        v1PublishRaw: '/api/v1/publish/raw',
        v1PublishSigned: '/api/v1/publish/signed',
        v1Resolve: '/api/v1/resolve/:cid',
        v1Verify: '/api/v1/verify',
        v1OpenApi: '/api/v1/openapi.json',
        v1AdminKeys: '/api/v1/admin/keys',
        v1Metrics: '/api/v1/metrics',
        prometheusMetrics: '/metrics',
      },
      docs: 'https://github.com/0xshikhar/PressProtocol',
    };
  });

  // Error handler
  fastify.setErrorHandler((error: any, _request, reply) => {
    fastify.log.error(error);

    reply.status(error.statusCode || 500).send({
      success: false,
      error: error.message || 'Internal Server Error',
      statusCode: error.statusCode || 500,
    });
  });

  return fastify;
}

async function start(): Promise<void> {
  const fastify = await buildServer();

  // Graceful shutdown
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      fastify.log.info(`Received ${signal}, closing gracefully...`);

      try {
        if (env.DATABASE_URL) {
          await prisma.$disconnect();
        }
        await ipfsDHTService.shutdown();
        await fastify.close();
        process.exit(0);
      } catch (error) {
        fastify.log.error({ error }, 'Error during shutdown');
        process.exit(1);
      }
    });
  }

  try {
    // Initialize IPFS DHT Service (with Helia if available)
    console.log('🔧 Initializing IPFS DHT Service...');
    await ipfsDHTService.init();

    const port = parseInt(env.PORT);
    const host = '0.0.0.0'; // Listen on all interfaces

    await fastify.listen({ port, host });

    const onionAddress = await torService.getSelfOnionAddress();
    const isSovereign = !env.PINATA_API_KEY;

    console.log('');
    console.log('===============================================================');
    console.log('  🌐 PRESSPROTOCOL AUTONOMOUS COMMUNITY NODE (WAVE 4)');
    console.log('===============================================================');
    console.log(`  🚀 API Gateway:     http://${host}:${port}`);
    console.log(`  🧅 Tor Onion:       ${onionAddress ? `http://${onionAddress}` : 'Initializing v3 key...'}`);
    console.log(`  📦 Node Mode:       ${isSovereign ? '🌱 Pure Sovereign (Helia/Tor)' : '⚡ Hybrid (Pinata/Cloud)'}`);
    console.log(`  📁 Storage Path:    ${env.DATA_DIR}`);
    console.log(`  📡 Node Status:     http://${host}:${port}/api/node/status`);
    console.log('===============================================================');
    console.log('');

    fastify.log.info(`🚀 PressProtocol Node running at http://${host}:${port}`);
    fastify.log.info(`📝 Environment: ${env.NODE_ENV}`);
    fastify.log.info(`🌐 CORS Origin: ${env.CORS_ORIGIN}`);
  } catch (error) {
    fastify.log.error(error);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start();
}
