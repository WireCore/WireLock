import type { FastifyInstance } from 'fastify';
import { env } from '../lib/env.js';

/// The events of WireCloud that this server understands.
const EVENTS = [
	'membership.revoked',
	'membership.role_changed',
	'team.deleted',
	'account.suspended',
	'account.deleted',
	'org.deleted',
	'membership.snapshot',
	'team.member_added',
	'team.member_removed',
	'org.suspended',
	'org.resumed',
];

/// Only in the mode `wirecloud`.
export function registerWireCloudRoutes(app: FastifyInstance): void {
	/// How WireCloud learns what this server is and can do.
	app.get('/.well-known/wirecloud-tool.json', () => ({
		contract_version: 1,
		tool: 'wirelock',
		audience: env.PUBLIC_URL,
		role_keys: ['owner', 'admin', 'member'],
		capabilities: { teams: true, events: true, limits: false },
		project_shares: 'tool',
		admin_api: '/wc/v1',
		events: EVENTS,
		wirecloud_url:
			(env.AUTH_MODE === 'wirecloud' && env.WIRECLOUD_APP_URL) || null,
	}));
}
