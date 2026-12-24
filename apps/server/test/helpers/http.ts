import type { FastifyInstance, InjectOptions } from 'fastify';
import { buildApp } from '../../src/server.js';

let app: Promise<FastifyInstance> | undefined;

let clients = 0;

/// A request to the app, which all tests of a file share. Each comes from an
/// address of its own, so the limits per address only count where a test sets
/// `remoteAddress`.
export async function inject(options: InjectOptions) {
	app ??= buildApp();
	clients++;
	const remoteAddress = `10.1.${clients >> 8}.${clients & 255}`;
	return (await app).inject({ remoteAddress, ...options });
}
