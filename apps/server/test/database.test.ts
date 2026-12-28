import { beforeEach, describe, expect, it } from 'vitest';
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { resetDb } from './helpers/db.js';

const LOWER = 'A'.repeat(21) + 'a';
const UPPER = 'A'.repeat(21) + 'A';

describe('database', () => {
	beforeEach(async () => {
		await resetDb();
		await prisma.user.create({
			data: { id: 'u', name: 'u', email: 'u@example.com' },
		});
	});

	it('keeps ids apart that differ only in upper and lower case', async () => {
		for (const id of [LOWER, UPPER]) {
			await prisma.vault.create({
				data: { id, userId: 'u', key: id, name: id, epoch: id },
			});
			await prisma.item.create({
				data: { id, vaultId: id, k: id, d: id, seq: 1 },
			});
		}
		const items = await prisma.item.findMany({ where: { vaultId: LOWER } });
		expect(items.map((item) => item.d)).toEqual([LOWER]);
		expect(await prisma.vault.count({ where: { epoch: UPPER } })).toBe(1);
	});

	it('compares every column with a 22-character id byte by byte', async () => {
		const columns = await prisma.$queryRaw<
			{ name: string; collation: string }[]
		>`SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS name,
			COLLATION_NAME AS collation FROM information_schema.COLUMNS
			WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_TYPE = 'char(22)'`;
		expect(columns.map(({ name }) => name).sort()).toEqual([
			'Item.id',
			'Item.vaultId',
			'KeyRequest.memberId',
			'KeyRequest.vaultId',
			'KeyVouch.recipientId',
			'KeyVouch.subject',
			'Member.id',
			'MembershipKey.memberId',
			'OrgKeyGrant.memberId',
			'Provisioner.memberId',
			'RecoveryRequest.memberId',
			'ResetAccount.accountId',
			'UserKeys.accountId',
			'Vault.epoch',
			'Vault.id',
			'VaultGrant.vaultId',
		]);
		for (const { name, collation } of columns) {
			expect(collation, name).toBe('ascii_bin');
		}
	});

	it('compares ids of WireCloud and exact values byte by byte', async () => {
		const columns = await prisma.$queryRaw<{ name: string }[]>`
			SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS name
			FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
			AND COLLATION_NAME = 'ascii_bin' AND COLUMN_TYPE <> 'char(22)'`;
		expect(columns.map(({ name }) => name).sort()).toEqual([
			'CloudSignIn.challenge',
			'CloudSignIn.state',
			'ContractEvent.eventId',
			'ContractEvent.issuer',
			'ContractEvent.scopeKey',
			'ExternalRef.externalId',
			'ExternalRef.issuer',
			'ExternalRef.kind',
			'ExternalRef.localId',
			'InstanceInvite.teamId',
			'KeyRequest.teamId',
			'PlanLimit.ownerKey',
			'PlanLimit.planKey',
			'Suspension.ownerKey',
			'Team.id',
			'TeamKey.teamId',
			'TeamKeyGrant.granteeId',
			'TeamKeyGrant.teamId',
			'TeamMember.teamId',
			'VaultGrant.granteeId',
		]);
	});

	it('holds 1 MB of content and any time of deletion', async () => {
		await prisma.vault.create({
			data: { id: LOWER, userId: 'u', epoch: LOWER },
		});
		const d = 'x'.repeat(1024 * 1024);
		for (const t of [8.64e15, 1_766_600_000_000.123, -1, 1e300]) {
			await prisma.item.deleteMany();
			await prisma.item.create({
				data: { id: LOWER, vaultId: LOWER, d, t, seq: 1 },
			});
			const item = await prisma.item.findUniqueOrThrow({
				where: { id: LOWER },
			});
			expect(item.t).toBe(t);
			expect(item.d === d).toBe(true);
		}
	});

	it('has the row that locks the registration', async () => {
		expect(
			await prisma.instanceSetting.count({
				where: { key: 'registration-lock' },
			})
		).toBe(1);
	});

	it('empties no database whose name does not end in _test', async () => {
		const url = env.DATABASE_URL;
		env.DATABASE_URL =
			'mysql://wirelock:wirelock@wirelock_db:3306/wirelock';
		await expect(resetDb()).rejects.toThrow('_test');
		env.DATABASE_URL = url;
		expect(await prisma.user.count()).toBe(1);
	});
});
