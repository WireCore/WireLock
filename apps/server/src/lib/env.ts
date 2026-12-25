import { readFileSync } from 'node:fs';
import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65_535);
const address = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);

/// Only scheme, host and port: the paths of the server are fixed.
function isOrigin(value: string): boolean {
	const url = URL.parse(value);
	return (
		(url?.protocol === 'https:' || url?.protocol === 'http:') &&
		url.href === `${url.origin}/`
	);
}

/// The connection takes nothing else from the address, so options such as `ssl`
/// are refused instead of ignored.
function isDatabaseUrl(value: string): boolean {
	const url = URL.parse(value);
	return (
		url?.protocol === 'mysql:' &&
		/^\/[^/]+$/.test(url.pathname) &&
		!url.search &&
		!url.hash
	);
}

const settings = z.object({
	NODE_ENV: z.string().optional(),
	PUBLIC_URL: z
		.string()
		.refine(isOrigin)
		.transform((value) => new URL(value).origin),
	DATABASE_URL: z.string().refine(isDatabaseUrl),
	BETTER_AUTH_SECRET: z.string().min(32),
	REGISTRATION: z.enum(['invite', 'open']).default('invite'),
	/// Without a host the server sends no mails.
	SMTP_HOST: z.string().optional(),
	SMTP_PORT: port.default(587),
	SMTP_USER: z.string().optional(),
	SMTP_PASSWORD: z.string().optional(),
	SMTP_FROM: z.string().optional(),
	/// How many reverse proxies are in front, or their addresses. There is no
	/// "trust all": any client could then choose its address.
	TRUST_PROXY: z
		.union([
			z.string().regex(/^\d+$/).transform(Number),
			z
				.string()
				.transform((value) => value.split(',').map((v) => v.trim()))
				.pipe(z.array(address)),
		])
		.or(z.literal(false))
		.default(false),
	PORT: port.default(8100),
});
const schema = settings
	.refine((env) => !env.SMTP_HOST || env.SMTP_FROM, { path: ['SMTP_FROM'] })
	// The one of docker-compose.yml, which anyone can read.
	.refine(
		(env) =>
			env.NODE_ENV !== 'production' ||
			!env.BETTER_AUTH_SECRET.startsWith('dev-only-'),
		{ path: ['BETTER_AUTH_SECRET'] }
	);

const SECRETS = ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'SMTP_PASSWORD'];

/// The settings in `source`. Empty counts as missing, `<secret>_FILE` names a
/// file to read the secret from. The error names the variables, never a value.
export function readEnv(source: NodeJS.ProcessEnv): z.infer<typeof schema> {
	const values = new Map(Object.entries(source).filter(([, v]) => v));
	for (const name of SECRETS) {
		const file = values.get(`${name}_FILE`);
		if (!file) continue;
		try {
			// eslint-disable-next-line security/detect-non-literal-fs-filename -- path from the operator
			values.set(name, readFileSync(file, 'utf8').trim());
		} catch {
			throw new Error(`missing or invalid: ${name}_FILE`);
		}
	}
	const result = schema.safeParse(Object.fromEntries(values));
	if (result.success) return result.data;
	const names = new Set(result.error.issues.map(({ path }) => path[0]));
	throw new Error(`missing or invalid: ${[...names].join(', ')}`);
}

export const env = readEnv(process.env);
