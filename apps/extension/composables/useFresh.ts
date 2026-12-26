import {
	computed,
	getCurrentScope,
	onScopeDispose,
	ref,
	shallowRef,
} from 'vue';
import { ApiError } from '@wirelock/client';
import { CloudError } from '../utils/wirecloud';
import { StorageError } from '../utils/records';
import {
	OTHER_CLOUD_ACCOUNT,
	failureOf,
	type Failure,
} from '../utils/serverErrors';
import { useAuth } from './useAuth';
import { useServer } from './useServer';

// The session is too old, or over
export const needsLogin = (error: unknown): boolean =>
	error instanceof ApiError && ['A-RA', 'A-UA'].includes(error.code);

// For a dialog whose request may want the login password once more: it asks in
// the same dialog (`FreshFields.vue`) and then goes on with `task`. One per
// opened dialog. A login through WireCloud has no password: 'cloud' asks for its
// window, which the next `run` or `confirm` opens. Once its view is gone, nothing
// begins any more. `isMaster`: what to say to the master password of the open
// account, which then never leaves this device.
export function useFresh(isMaster?: string) {
	const { checkPassword } = useAuth();
	const { login, confirmFresh } = useServer();

	// As shown, and the only one which gets what is typed here
	const origin = ref(login.value?.origin ?? '');
	const asks = ref<'password' | 'code' | 'cloud'>();
	const password = ref('');
	const code = ref('');
	const failure = shallowRef<Failure>();
	const attempt = shallowRef<{
		stop: AbortController;
		token?: string | null;
	}>();
	const checks = computed(() => !!attempt.value);
	// While the window of WireCloud is open. A new token means that it is done.
	const waits = computed(
		() =>
			!!login.value?.cloud &&
			checks.value &&
			login.value.token === attempt.value?.token
	);
	const stop = () => attempt.value?.stop.abort();
	// The window which `submit` opens asks which account, and no later one: the
	// form may refuse to go on
	let isOther = false;
	function useOther(submit: () => void) {
		isOther = true;
		submit();
		isOther = false;
	}
	let isGone = false;
	if (getCurrentScope())
		onScopeDispose(() => {
			isGone = true;
			stop();
		});
	// `own` as in `run`
	const isFilled = (own = password.value) =>
		(!asks.value || asks.value === 'cloud' || !!own) &&
		(asks.value !== 'code' || !!code.value.trim());

	function ask() {
		origin.value = login.value?.origin ?? '';
		password.value = code.value = '';
		failure.value = undefined;
		asks.value = login.value?.cloud ? 'cloud' : 'password';
	}

	// Before anything is sent. `failure` says why not.
	async function maySend(sent: string): Promise<boolean> {
		failure.value = undefined;
		try {
			if (sent && isMaster && (await checkPassword(sent)))
				failure.value = { text: isMaster, field: 'password' };
		} catch (error) {
			failure.value = failureOf(error);
		}
		return !failure.value && !isGone;
	}

	// Reads the fields at once. False: it needs a code, or `failure` says what
	// is wrong.
	async function confirm(
		sent = password.value,
		check = confirmFresh
	): Promise<boolean> {
		const [typed, other] = [typedCode(), isOther];
		return (await maySend(sent)) && send(sent, typed, other, check);
	}
	const typedCode = () => (asks.value === 'code' ? code.value.trim() : '');

	async function send(
		sent: string,
		typed: string,
		other: boolean,
		check = confirmFresh
	): Promise<boolean> {
		failure.value = undefined;
		const controller = new AbortController();
		attempt.value = { stop: controller, token: login.value?.token };
		try {
			const result = await check(
				origin.value,
				sent,
				typed || undefined,
				controller.signal,
				other
			);
			code.value = '';
			asks.value = result === 'code' ? 'code' : undefined;
			return result === 'done' && !isGone;
		} catch (error) {
			// The user has closed the window
			if (error instanceof CloudError && error.code === 'cancelled')
				return false;
			if (
				login.value?.cloud &&
				error instanceof StorageError &&
				error.code === 'otherAccount'
			) {
				failure.value = OTHER_CLOUD_ACCOUNT;
				return false;
			}
			const isWrong =
				error instanceof ApiError &&
				error.code === 'INVALID_EMAIL_OR_PASSWORD';
			// The address was not typed here
			failure.value = isWrong
				? { text: 'fresh.wrong', field: 'password' }
				: failureOf(error);
			return false;
		} finally {
			attempt.value = undefined;
		}
	}

	// False as `confirm`; what else goes wrong with `task` it throws. `own`: the
	// dialog has asked for the login password itself, and `task` sends it.
	async function run(
		task: () => Promise<unknown>,
		own?: string
	): Promise<boolean> {
		const [sent, typed, other] = [
			own ?? password.value,
			typedCode(),
			isOther,
		];
		if ((asks.value || own !== undefined) && !(await maySend(sent)))
			return false;
		if (asks.value && !(await send(sent, typed, other))) return false;
		failure.value = undefined;
		try {
			await task();
			return true;
		} catch (error) {
			if (!needsLogin(error)) throw error;
		}
		if (own === undefined || login.value?.cloud) {
			ask();
			return false;
		}
		if (!(await send(own, '', false))) return false;
		await task();
		return true;
	}

	return {
		origin,
		asks,
		password,
		code,
		failure,
		checks,
		waits,
		stop,
		useOther,
		isFilled,
		ask,
		confirm,
		run,
	};
}

export type Fresh = ReturnType<typeof useFresh>;
