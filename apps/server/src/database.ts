import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaClient } from './generated/prisma/client.js';
import { env } from './lib/env.js';

const url = new URL(env.DATABASE_URL);
const adapter = new PrismaMariaDb({
	host: url.hostname,
	port: Number(url.port) || 3306,
	user: decodeURIComponent(url.username),
	password: decodeURIComponent(url.password),
	database: decodeURIComponent(url.pathname.slice(1)),
	// The driver's 10 s would keep every request waiting without a database.
	acquireTimeout: 2_000,
});

const prisma = new PrismaClient({ adapter });

export default prisma;
