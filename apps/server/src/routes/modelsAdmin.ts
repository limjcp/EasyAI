import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { authenticateUser } from '../auth/middleware.js';
import { ManifestError, registerModel } from '../models/registry.js';

/**
 * Admin model-registry routes (`/v1/admin/*`).
 *
 * Authentication reuses `authenticateUser` (API key + active user). The
 * minimal admin policy for this slice is a required `admin` scope on the API
 * key: a valid key without it gets `403 FORBIDDEN`.
 */
export function registerModelsAdminRoutes(app: FastifyInstance): void {
  app.register(
    async (scope) => {
      scope.post(
        '/models',
        { preHandler: authenticateUser },
        async (request, reply) => {
          if (!request.apiKey?.scopes?.includes('admin')) {
            return reply.code(403).send({ error: { code: 'FORBIDDEN' } });
          }

          try {
            const result = await registerModel(request.body);
            return reply.code(201).send(result);
          } catch (error) {
            if (error instanceof ManifestError || error instanceof ZodError) {
              return reply
                .code(400)
                .send({ error: { code: 'INVALID_MANIFEST' } });
            }
            request.log.error({ err: error }, 'model registration failed');
            return reply.code(500).send({ error: { code: 'INTERNAL' } });
          }
        },
      );
    },
    { prefix: '/v1/admin' },
  );
}
