import { Hono } from 'hono';
import { getContentStatsFromDB } from '../services/db';
import { Env } from '../types';

export const systemRoutes = new Hono<{ Bindings: Env }>();

systemRoutes.get('/', (c) => {
  return c.json({
    name: 'PressProtocol Sovereign Edge API',
    version: '1.0.6-edge',
    runtime: 'cloudflare-workers',
    specification: 'RFC-PP-009-ENTERPRISE-GATEWAY-AND-API',
    description: 'High-availability global edge backend for PressProtocol publishing and IPFS resolution',
    endpoints: {
      health: '/health',
      nodeStatus: '/api/node/status',
      contentPublish: 'POST /api/content',
      contentRetrieve: 'GET /api/content/:cid',
      contentList: 'GET /api/content',
      resolve: 'GET /api/resolve/:cid',
      mirrors: 'GET /api/mirrors/:cid/health',
      identity: 'POST /api/identity',
      uploadImage: 'POST /api/upload/image',
    },
    docs: 'https://pressprotocol.com/docs',
  });
});

systemRoutes.get('/health', (c) => {
  return c.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'pressprotocol-edge-worker',
    environment: c.env.ENVIRONMENT || 'production',
  });
});

systemRoutes.get('/health/live', (c) => c.json({ status: 'alive', timestamp: new Date().toISOString() }));
systemRoutes.get('/health/ready', (c) => c.json({ status: 'ready', timestamp: new Date().toISOString() }));

systemRoutes.get('/api/node/status', (c) => {
  return c.json({
    status: 'online',
    mode: 'edge-serverless',
    substrate: 'Cloudflare Workers',
    ipfsMode: 'Pinata Gateway + Swarm Race',
    database: c.env.DATABASE_URL ? 'Prisma Postgres Accelerate' : 'stateless',
    timestamp: new Date().toISOString(),
  });
});

systemRoutes.get('/api/manifests/stats', async (c) => {
  const stats = await getContentStatsFromDB(c.env);
  return c.json({
    success: true,
    source: stats ? 'content-index' : 'unavailable',
    totalManifests: stats?.totalManifests ?? null,
    uniqueTags: stats?.uniqueTags ?? null,
    uniquePublishers: stats?.uniquePublishers ?? null,
    totalPeers: null,
    timestamp: new Date().toISOString(),
  });
});
