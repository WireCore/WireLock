// Switches two-factor sign-in off and ends all sessions of an account:
// node dist/scripts/reset-2fa.js <e-mail address>
import prisma from '../database.js';

const user = await prisma.user.findUnique({
	where: { email: process.argv[2]?.toLowerCase() ?? '' },
});
if (user) {
	const where = { userId: user.id };
	await prisma.$transaction([
		prisma.user.update({
			where: { id: user.id },
			data: { twoFactorEnabled: false },
		}),
		prisma.twoFactor.deleteMany({ where }),
		prisma.session.deleteMany({ where }),
	]);
	process.stdout.write('two-factor sign-in is off, all sessions ended\n');
} else {
	process.stderr.write('no account with this e-mail address\n');
	process.exitCode = 1;
}
await prisma.$disconnect();
