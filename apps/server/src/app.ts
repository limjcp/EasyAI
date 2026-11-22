import Fastify, { type FastifyInstance } from 'fastify';
import { loggerOptions } from './logger.js';
import { registerAdminWorkersRoutes } from './routes/adminWorkers.js';
import { registerChatRoutes } from './routes/chat.js';
import { registerPublicRoutes } from './routes/models.js';
import { registerModelsAdminRoutes } from './routes/modelsAdmin.js';
import {
  registerPublicSiteRoutes,
  type PublicSiteDeps,
} from './routes/publicSite.js';
import { registerWorkerRoutes } from './routes/worker.js';
import { registerWorkerChatRoutes } from './routes/workerChat.js';
import { registerWorkerEnrollRoutes } from './routes/workerEnroll.js';

/** Global JSON body cap required by the API contract. */
export const MAX_JSON_BODY_BYTES = 1024 * 1024;

export interface BuildAppOptions {
  /** Test seam for the public status route; production uses the real loader. */
  publicSiteDeps?: PublicSiteDeps;
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: loggerOptions,
    bodyLimit: MAX_JSON_BODY_BYTES,
    // The control plane must sit behind Caddy on localhost so `request.ip` is
    // the Caddy-forwarded client address used by the waitlist rate limit. The
    // firewall MUST block direct access to this port; otherwise a client could
    // spoof `X-Forwarded-For`. No second proxy layer is trusted.
    trustProxy: true,
  });

  app.get('/health', async () => ({ status: 'ok' }));

  app.get('/metrics', async (_request, reply) => {
    return reply.code(501).send({
      error: {
        code: 'NOT_IMPLEMENTED',
        message: 'Prometheus metrics are not implemented yet',
      },
    });
  });

  registerPublicSiteRoutes(app, options.publicSiteDeps);
  registerWorkerEnrollRoutes(app);
  registerWorkerRoutes(app);
  registerWorkerChatRoutes(app);
  registerModelsAdminRoutes(app);
  registerAdminWorkersRoutes(app);
  registerChatRoutes(app);
  registerPublicRoutes(app);

  return app;
}
