import type { FastifyInstance, InjectOptions } from 'fastify';
import { buildApp } from '../../src/server.js';

let app: Promise<FastifyInstance> | undefined;

/// A request to the app, which all tests of a file share.
export async function inject(options: InjectOptions) {
	app ??= buildApp();
	return (await app).inject(options);
}
