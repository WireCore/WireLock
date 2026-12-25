<script lang="ts" setup>
	// From the address of a server to a login there. Nothing typed here is
	// stored: a closed window goes on with what `useServer` keeps, the address.
	import {
		computed,
		nextTick,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ApiError } from '@wirelock/client';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import AddressForm from './AddressForm.vue';
	import EmailCodeForm from './EmailCodeForm.vue';
	import ResetLoginForm from './ResetLoginForm.vue';
	import ServerFailure from './ServerFailure.vue';
	import SignInForm from './SignInForm.vue';
	import SignUpForm from './SignUpForm.vue';
	import TotpForm from './TotpForm.vue';
	import { useServer } from '@@/composables/useServer';
	import {
		hostOf,
		normalizeAddress,
		readInstance,
		type Instance,
	} from '@@/utils/server';
	import {
		failureOf,
		type Failure,
		type LoginField,
	} from '@@/utils/serverErrors';

	type View =
		'address' | 'signIn' | 'signUp' | 'totp' | 'emailCode' | 'reset';

	// `useServer().start()` has to be done. `notice`: why it is shown.
	const props = defineProps<{ notice?: string }>();
	const emit = defineEmits<{
		// With the login password, for the comparison with the master password
		signedIn: [password: string];
		leave: [];
	}>();

	const { t } = useI18n();
	const {
		login,
		connect,
		signIn,
		verifyTotp,
		signUp,
		sendCode,
		verifyEmail,
		requestReset,
		resetPassword,
		signOut,
	} = useServer();

	// None while the server is asked who may sign up
	const view = ref<View>();
	const instance = shallowRef<Instance>();
	// As this window knows it; another one may connect elsewhere
	const origin = ref<string>();
	const address = ref('');
	const email = ref('');
	const password = ref('');
	const resetSent = ref(false);
	// Instead of a code of the app
	const isBackup = ref(false);
	const notice = ref(props.notice);
	const failure = shallowRef<Failure>();
	const busy = ref(false);

	const registration = computed(
		() => instance.value?.registration ?? 'invite'
	);
	const host = computed(() => hostOf(origin.value ?? ''));

	const FIELDS: Record<View, LoginField[]> = {
		address: ['address'],
		signIn: ['email', 'password'],
		signUp: ['email', 'password', 'invite'],
		totp: ['code'],
		emailCode: ['code'],
		reset: ['email', 'password', 'code'],
	};
	const errors = computed<Partial<Record<LoginField, string>>>(() => {
		const { field, text } = failure.value ?? {};
		return field && view.value && FIELDS[view.value].includes(field)
			? { [field]: t(text!) }
			: {};
	});
	const isAtField = computed(() => Object.keys(errors.value).length > 0);

	const heading = computed<{ title: string; text?: string }>(() => {
		const named = { host: host.value, email: email.value };
		switch (view.value) {
			case 'signUp':
				return registration.value === 'setup'
					? {
							title: t('server.firstTitle'),
							text: t('server.firstText', named),
						}
					: { title: t('server.create') };
			case 'totp':
				return {
					title: t('server.codeTitle'),
					text: t(
						isBackup.value
							? 'server.backupText'
							: 'server.codeText',
						named
					),
				};
			case 'emailCode':
				return {
					title: t('server.mailTitle'),
					text: t('server.mailText', named),
				};
			case 'reset':
				if (!instance.value?.mail)
					return {
						title: t('server.resetTitle'),
						text: t('server.noMail'),
					};
				return resetSent.value
					? {
							title: t('server.newPassword'),
							text: t('server.resetSent', named),
						}
					: {
							title: t('server.resetTitle'),
							text: t('server.resetText'),
						};
			default:
				return { title: t('server.title') };
		}
	});

	function show(next: View, why?: string) {
		failure.value = undefined;
		notice.value = why;
		view.value = next;
	}

	// The user goes there: a password belongs to the form it was typed in
	function go(next: View) {
		password.value = '';
		resetSent.value = false;
		show(next);
	}

	function fail(error: unknown) {
		failure.value = {
			...failureOf(error),
			host: view.value === 'address' ? hostOf(address.value) : host.value,
		};
	}

	// `task` begins at once: `connect` has to, in the click
	async function run(task: () => Promise<void>) {
		if (busy.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			await task();
		} catch (error) {
			fail(error);
		} finally {
			busy.value = false;
		}
	}

	const root = useTemplateRef<HTMLElement>('root');
	watch(failure, async () => {
		if (!isAtField.value) return;
		await nextTick();
		root.value
			?.querySelector<HTMLElement>('[aria-invalid="true"]')
			?.focus();
	});

	function arrive(now: Instance) {
		instance.value = now;
		show(now.registration === 'setup' ? 'signUp' : 'signIn', notice.value);
	}

	// Goes on where the login is now
	async function resume() {
		origin.value = login.value?.origin;
		address.value = origin.value ?? address.value;
		email.value ||= login.value?.email ?? '';
		view.value = undefined;
		if (origin.value)
			await run(async () => arrive(await readInstance(origin.value!)));
		// Not reached: from the click on it also asks for the permission
		view.value ??= 'address';
	}
	watch(
		() => login.value?.origin,
		(now) => {
			if (!busy.value && now !== origin.value) void resume();
		}
	);
	void resume();

	const submitAddress = () =>
		run(async () => {
			const found = connect(address.value);
			notice.value = undefined;
			const now = await found;
			origin.value = normalizeAddress(address.value);
			arrive(now);
		});

	async function enter() {
		try {
			if ((await signIn(email.value, password.value)) === 'code') {
				isBackup.value = false;
				show('totp');
			} else emit('signedIn', password.value);
		} catch (error) {
			if (
				!(error instanceof ApiError) ||
				error.code !== 'EMAIL_NOT_VERIFIED'
			)
				throw error;
			// The first code may be too old, or there was none
			show('emailCode');
			await sendCode(email.value.trim()).catch(fail);
		}
	}
	// What came before is done, and its code used up
	async function enterAfter(done: string) {
		try {
			await enter();
		} catch (error) {
			show('signIn', done);
			throw error;
		}
	}

	const submitSignUp = (inviteCode?: string) =>
		run(async () => {
			try {
				const result = await signUp(
					email.value,
					password.value,
					inviteCode
				);
				if (result === 'verify') show('emailCode');
				else emit('signedIn', password.value);
			} catch (error) {
				// Somebody else was first, or the server has changed
				if (error instanceof ApiError && error.code === 'I-RQ')
					instance.value = {
						...instance.value!,
						registration: 'invite',
					};
				throw error;
			}
		});

	const submitCode = (code: string) =>
		run(async () => {
			try {
				await verifyTotp(code);
			} catch (error) {
				const { field } = failureOf(error);
				const known = error instanceof ApiError ? error.code : '';
				if (field === 'code' || known === 'RL') throw error;
				// The first step is over in any case
				if (known === 'INVALID_TWO_FACTOR_COOKIE')
					return show('signIn', 'server.expired');
				if (failureOf(error).text === 'server.otherAccount') {
					show('signIn');
					throw error;
				}
				return show('signIn', 'server.codeUsed');
			}
			emit('signedIn', password.value);
		});

	const submitEmailCode = (code: string) =>
		run(async () => {
			await verifyEmail(email.value.trim(), code);
			await enterAfter('server.verified');
		});
	const resend = () =>
		run(async () => {
			notice.value = undefined;
			await sendCode(email.value.trim());
			notice.value = 'server.resent';
		});

	const askForReset = () =>
		run(async () => {
			notice.value = undefined;
			await requestReset(email.value.trim());
			if (resetSent.value) notice.value = 'server.resent';
			resetSent.value = true;
		});
	const savePassword = (code: string, next: string) =>
		run(async () => {
			await resetPassword(email.value.trim(), code, next);
			password.value = next;
			await enterAfter('server.resetDone');
		});

	const endLogin = () =>
		run(async () => {
			await signOut();
			origin.value = undefined;
			show('address', 'server.signedOut');
		});
</script>

<template>
	<p v-if="!view" class="text-muted" role="status">{{ t('loading') }}</p>
	<div v-else ref="root" class="flex flex-col gap-6">
		<div class="flex flex-col gap-1.5">
			<h1 class="text-[26px] font-semibold tracking-tight text-balance">
				{{ heading.title }}
			</h1>
			<p
				v-if="heading.text"
				class="text-muted text-[15px] text-pretty wrap-anywhere"
			>
				{{ heading.text }}
			</p>
			<p
				v-if="view === 'signIn' || view === 'signUp'"
				class="flex flex-wrap items-center gap-x-3 text-[15px] wrap-anywhere"
			>
				<template v-if="!heading.text">
					{{ t('server.at', { host }) }}
				</template>
				<Button variant="link" :disabled="busy" @click="go('address')">
					{{ t('server.changeAddress') }}
				</Button>
			</p>
		</div>
		<Alert v-if="notice" status="info">{{ t(notice) }}</Alert>
		<ServerFailure v-if="failure && !isAtField" :failure="failure">
			<Button
				v-if="failure.text === 'server.otherAccount'"
				size="sm"
				variant="secondary"
				@click="endLogin"
			>
				{{ t('server.signOutHere') }}
			</Button>
		</ServerFailure>

		<AddressForm
			v-if="view === 'address'"
			v-model:address="address"
			:busy="busy"
			:error="errors.address"
			:retry="!!failure"
			@submit="submitAddress"
			@leave="emit('leave')"
		/>
		<SignInForm
			v-else-if="view === 'signIn'"
			v-model:email="email"
			v-model:password="password"
			:busy="busy"
			:errors="errors"
			:invited="registration === 'invite'"
			@submit="run(enter)"
			@sign-up="go('signUp')"
			@forgot="go('reset')"
		/>
		<SignUpForm
			v-else-if="view === 'signUp'"
			v-model:email="email"
			v-model:password="password"
			:busy="busy"
			:errors="errors"
			:registration="registration"
			@submit="submitSignUp"
			@sign-in="go('signIn')"
		/>
		<TotpForm
			v-else-if="view === 'totp'"
			v-model:backup="isBackup"
			:busy="busy"
			:error="errors.code"
			@update:backup="failure = undefined"
			@submit="submitCode"
			@leave="go('signIn')"
		/>
		<EmailCodeForm
			v-else-if="view === 'emailCode'"
			:busy="busy"
			:error="errors.code"
			@submit="submitEmailCode"
			@resend="resend"
			@sign-in="go('signIn')"
		/>
		<ResetLoginForm
			v-else
			v-model:email="email"
			:busy="busy"
			:errors="errors"
			:mail="instance?.mail ?? false"
			:sent="resetSent"
			@request="askForReset"
			@save="savePassword"
			@leave="go('signIn')"
		/>
	</div>
</template>
