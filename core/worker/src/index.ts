import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { MAX_JSON_BODY_BYTES, MAX_UPLOAD_BYTES, rateLimit } from './lib/limits';
import { isValidCID } from './lib/validation';
import { contentRoutes } from './routes/content';
import { resolveRoutes } from './routes/resolve';
import { systemRoutes } from './routes/system';
import { v1Routes } from './routes/v1';
import { Env } from './types';

const app = new Hono<{ Bindings: Env }>();

// Global CORS Middleware
app.use('*', async (c, next) => {
  const origin = c.env.CORS_ORIGIN || '*';
  const corsMiddleware = cors({
    origin: origin === '*' ? '*' : origin.split(',').map((o) => o.trim()),
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    exposeHeaders: ['Content-Length', 'X-PressProtocol-Node'],
    maxAge: 86400,
  });
  return corsMiddleware(c, next);
});

const jsonBodyLimit = bodyLimit({
  maxSize: MAX_JSON_BODY_BYTES,
  onError: (c) => c.json({ success: false, error: 'Request body too large' }, 413),
});
const uploadBodyLimit = bodyLimit({
  maxSize: MAX_UPLOAD_BYTES + 64 * 1024,
  onError: (c) => c.json({ success: false, error: 'Upload too large' }, 413),
});

app.use('/api/content', jsonBodyLimit);
app.use('/api/identity', jsonBodyLimit);
app.use('/api/v1/*', jsonBodyLimit);
app.use('/api/upload/*', uploadBodyLimit);

for (const path of ['/api/content', '/api/upload/*', '/api/v1/publish/*']) {
  app.on('POST', path, rateLimit('PUBLISH_LIMITER', 'publish'));
}
for (const path of ['/api/content/*', '/api/resolve/*', '/api/mirrors/*', '/api/v1/resolve/*', '/api/v1/verify']) {
  app.use(path, rateLimit('READ_LIMITER', 'read'));
}

for (const path of ['/api/content/:cid', '/api/resolve/:cid', '/api/mirrors/:cid/health', '/api/v1/resolve/:cid']) {
  app.use(path, async (c, next) => {
    const cid = c.req.param('cid');
    if (!isValidCID(cid)) {
      return c.json({ success: false, error: 'Invalid IPFS CID format', cid }, 400);
    }
    await next();
  });
}

app.route('/', systemRoutes);
app.route('/', contentRoutes);
app.route('/', resolveRoutes);
app.route('/', v1Routes);

export default app;
