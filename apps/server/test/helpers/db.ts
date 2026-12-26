import prisma from '../../src/database.js';
import { env } from '../../src/lib/env.js';
import { testDatabase } from './testDb.js';

/// Empties every table except Prisma's own and `InstanceSetting`, whose row
/// comes from the migration.
export async function resetDb(): Promise<void> {
	testDatabase(env.DATABASE_URL);
	const tables = await prisma.$queryRaw<{ name: string }[]>`
		SELECT TABLE_NAME AS name FROM information_schema.TABLES
		WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
		AND TABLE_NAME NOT IN ('_prisma_migrations', 'InstanceSetting')`;
	// One transaction = one connection, so the setting applies to the deletes.
	await prisma.$transaction(async (tx) => {
		await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
		for (const { name } of tables) {
			await tx.$executeRawUnsafe(`DELETE FROM \`${name}\``);
		}
		await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
	});
}

/// Every row of every table as text, binary columns also as they are.
export async function dump() {
	const tables = await prisma.$queryRaw<{ name: string }[]>`
		SELECT TABLE_NAME AS name FROM information_schema.TABLES
		WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'`;
	const rows: unknown[] = [];
	for (const { name } of tables) {
		rows.push(
			...(await prisma.$queryRawUnsafe<unknown[]>(
				`SELECT * FROM \`${name}\``
			))
		);
	}
	return JSON.stringify(rows, (_, value: unknown) =>
		value instanceof Uint8Array
			? Buffer.from(value).toString('latin1')
			: typeof value === 'bigint'
				? String(value)
				: value
	);
}
