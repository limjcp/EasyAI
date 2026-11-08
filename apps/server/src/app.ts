import Fastify, { type FastifyInstance } from 'fastify';
import { loggerOptions } from './logger.js';
import { registerAdminWorkersRoutes } from './routes/adminWorkers.js';
import { registerChatRoutes } from './routes/chat.js';
import { registerPublicRoutes } from './routes/models.js';
import { registerModelsAdminRoutes } from './routes/modelsAdmin.js';
import { registerWorkerRoutes } from './routes/worker.js';

/** Global JSON body cap required by the API contract. */
export const MAX_JSON_BODY_BYTES = 1024 * 1024;

export function buildApp(): FastifyInstance {
  const app = Fastify({
    logger: loggerOptions,
    bodyLimit: MAX_JSON_BODY_BYTES,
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

  registerWorkerRoutes(app);
  registerModelsAdminRoutes(app);
  registerAdminWorkersRoutes(app);
  registerChatRoutes(app);
  registerPublicRoutes(app);

  return app;
}
