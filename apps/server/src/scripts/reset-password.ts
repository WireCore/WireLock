// Prints a code that resets the login password like the one of the mail, for a
// server without mail: node dist/scripts/reset-password.js <e-mail address>
import prisma from '../database.js';
import { auth } from '../lib/auth.js';

const user = await prisma.user.findUnique({
	where: { email: process.argv[2]?.toLowerCase() ?? '' },
});
if (user) {
	const code = await auth.api.createVerificationOTP({
		body: { email: user.email, type: 'forget-password' },
	});
	process.stdout.write(`${code} (valid for 10 minutes)\n`);
} else {
	process.stderr.write('no account with this e-mail address\n');
	process.exitCode = 1;
}
await prisma.$disconnect();
