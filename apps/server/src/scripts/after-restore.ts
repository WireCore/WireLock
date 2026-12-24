// Gives every vault a new epoch, so that all devices compare everything with
// the server. Run it after restoring a backup of the database, before the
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
process.stdout.write(`${vaults.length} vaults will sync as a whole\n`);
await prisma.$disconnect();
