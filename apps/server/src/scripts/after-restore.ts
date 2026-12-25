// Gives every vault a new epoch, so that all devices compare everything with
// the server, and ends all sessions: some may have been ended on purpose after
// the backup was made. Run it after restoring a backup of the database, before the
// server starts again: node dist/scripts/after-restore.js
import prisma from '../database.js';
import { newEpoch } from '../lib/format.js';

const vaults = await prisma.vault.findMany({ select: { id: true } });
for (const { id } of vaults) {
	await prisma.vault.updateMany({
		where: { id },
		data: { epoch: newEpoch() },
	});
}
await prisma.session.deleteMany();
process.stdout.write(
	`${vaults.length} vaults will sync as a whole, everyone has to sign in again\n`
);
await prisma.$disconnect();
