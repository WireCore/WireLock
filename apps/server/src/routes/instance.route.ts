import type { FastifyInstance } from 'fastify';
import { describe } from '../services/InstanceService.js';

export function registerInstanceRoutes(app: FastifyInstance): void {
	app.get('/api/v1/instance', () => describe());
}
