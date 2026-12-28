import type { FastifyError, FastifyInstance } from 'fastify';
import { ApiError } from '../utils/errors.js';

const failure = (code: string, message: string, details?: unknown) => ({ success: false, error: { code, message, ...(details ? { details } : {}) } });

export function registerErrors(app: FastifyInstance): void {
  app.setNotFoundHandler((_req, reply) => reply.code(404).send(failure('NOT_FOUND', 'This endpoint does not exist.')));

  app.setErrorHandler((error: FastifyError | ApiError, req, reply) => {
    if (error instanceof ApiError) return reply.code(error.statusCode).send(failure(error.code, error.message, error.details));
    if ('validation' in error && error.validation) {
      const details = error.validation.map((v) => ({
        field: v.instancePath.slice(1).replaceAll('/', '.') || String(v.params.missingProperty ?? v.params.additionalProperty ?? ''),
        message: v.message ?? 'is invalid',
      }));
      return reply.code(400).send(failure('VALIDATION_ERROR', 'Some of the information is not valid.', details));
    }
    const status = (error as FastifyError).statusCode;
    if (status && status >= 400 && status < 500) return reply.code(status).send(failure('BAD_REQUEST', 'The request could not be processed.'));
    req.log.error({ err: error }, 'Unhandled error');
    return reply.code(500).send(failure('INTERNAL_ERROR', 'Something went wrong on our side. Please try again.'));
  });
}
