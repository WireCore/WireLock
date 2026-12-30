<script lang="ts" setup>
	import { computed, nextTick, ref, shallowRef, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ApiError } from '@wirelock/client';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		DownloadTrigger,
		Field,
		PasswordInput,
		PinInput,
		QrCode,
	} from '@wirecore/wirelayer-vue';
	import ServerFailure from './ServerFailure.vue';
	import FreshFields from '@@/components/FreshFields.vue';
	import { useFresh } from '@@/composables/useFresh';
	import { useServer } from '@@/composables/useServer';
	import { startTwoFactor, verifyTwoFactor } from '@@/utils/account';
	import { copyText } from '@@/utils/clipboard';
	import { vFocus } from '@@/utils/focus';
	import { report } from '@@/utils/report';
	import { hostOf } from '@@/utils/server';
	import { failureOf, type Failure } from '@@/utils/serverErrors';

	// Exists only while open: no password, secret or code stays behind
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ changed: [] }>();

	const { t } = useI18n();
	const { confirmFresh } = useServer();
	const fresh = useFresh('fresh.isMaster');

	const step = ref<'password' | 'scan' | 'codes'>('password');
	const password = ref('');
	const uri = ref('');
	const backupCodes = shallowRef<string[]>([]);
	const code = ref('');
	const failure = shallowRef<Failure>();
	const busy = ref(false);
	// `unknown`: no answer, so it may be on. `signIn`: on, but the session ended
	// with that.
	const after = ref<'unknown' | 'signIn'>();
	// Why it is unknown
	const reason = shallowRef<Failure>();
	// With these the same would come again
	const canCheck = computed(
		() =>
			!['server.wrongLogin', 'server.expired', 'fresh.changed'].includes(
				reason.value?.text ?? ''
			)
	);

	const secret = computed(
		() => new URL(uri.value).searchParams.get('secret') ?? ''
	);
	const secretGroups = computed(() => secret.value.match(/.{1,4}/g) ?? []);
	const codeError = computed(() =>
		failure.value?.field === 'code' ? t(failure.value.text) : undefined
	);

	const root = useTemplateRef<HTMLElement>('root');
	async function show(next: 'scan' | 'codes') {
		failure.value = undefined;
		step.value = next;
		await nextTick();
		if (next === 'codes')
			root.value?.querySelector<HTMLElement>('[data-codes]')?.focus();
	}

	async function begin() {
		if (busy.value || !password.value || !fresh.isFilled(password.value))
			return;
		const sent = password.value;
		busy.value = true;
		try {
			const isDone = await fresh.run(async () => {
				const found = await startTwoFactor(fresh.origin.value, sent);
				uri.value = found.totpURI;
				backupCodes.value = found.backupCodes;
			}, sent);
			password.value = sent;
			if (isDone) await show('scan');
		} catch (error) {
			if (
				error instanceof ApiError &&
				error.code === 'TOTP_ALREADY_ENABLED'
			) {
				fresh.failure.value = { text: 'twoFactor.already' };
				emit('changed');
			} else fresh.failure.value = failureOf(error);
		} finally {
			busy.value = false;
		}
	}

	async function finish(state?: 'unknown' | 'signIn', why?: Failure) {
		after.value = state;
		reason.value = why;
		emit('changed');
		await show('codes');
	}

	// The answer to a valid code can be lost, and the old session with it. The
	// backup codes count from then on: so they show unless it is surely off.
	async function settle(typed: string) {
		const [origin, sent] = [fresh.origin.value, password.value];
		let isOn: boolean;
		try {
			// The server asks for a code only if it is on
			isOn = (await confirmFresh(origin, sent)) === 'code';
		} catch (error) {
			return finish('unknown', failureOf(error));
		}
		if (isOn) {
			// Else the user signs in with the next code
			const result = await confirmFresh(origin, sent, typed).catch(
				report
			);
			return finish(result === 'done' ? undefined : 'signIn');
		}
		// It goes on with the next code
		if (step.value === 'codes') await show('scan');
		after.value = undefined;
		code.value = '';
		failure.value = { text: 'twoFactor.notYet', field: 'code' };
	}

	async function verify() {
		if (busy.value || code.value.length !== 6) return;
		const typed = code.value;
		failure.value = undefined;
		busy.value = true;
		try {
			await verifyTwoFactor(fresh.origin.value, typed);
			await finish();
		} catch (error) {
			const known = failureOf(error);
			const isRefused =
				error instanceof ApiError &&
				error.status < 500 &&
				!['A-UA', 'INVALID_TWO_FACTOR_COOKIE'].includes(error.code);
			if (isRefused || known.text === 'fresh.changed') {
				failure.value = known;
				if (known.field === 'code') {
					code.value = '';
					await focusCode();
				}
			} else await settle(typed);
		} finally {
			busy.value = false;
		}
	}
	async function focusCode() {
		await nextTick();
		root.value?.querySelector<HTMLElement>('[data-pin] input')?.focus();
	}

	async function checkAgain() {
		if (busy.value) return;
		busy.value = true;
		try {
			await settle(code.value);
		} finally {
			busy.value = false;
		}
	}

	const copySecret = () =>
		copyText(
			secret.value,
			t('recoveryKey.copied'),
			t('recoveryKey.copyFailed')
		);
	const copyCodes = () =>
		copyText(
			backupCodes.value.join('\n'),
			t('recoveryKey.copied'),
			t('recoveryKey.copyFailed')
		);
	const sheetTitle = computed(() =>
		t('twoFactor.sheetTitle', { host: hostOf(fresh.origin.value) })
	);
	const file = () =>
		[
			sheetTitle.value,
			backupCodes.value.join('\n'),
			t('twoFactor.sheetText'),
		].join('\n\n') + '\n';
	const print = () => window.print();
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy && step !== 'codes'"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="
				t(step === 'codes' ? 'twoFactor.codesTitle' : 'twoFactor.title')
			"
			:close-label="t('common.close')"
			:closable="!busy && step !== 'codes'"
			size="md"
		>
			<div ref="root">
				<form
					v-if="step === 'password'"
					class="flex flex-col gap-4"
					@submit.prevent="begin"
				>
					<p class="text-muted text-pretty">
						{{ t('twoFactor.protects') }}
					</p>
					<Field
						:label="t('server.password')"
						:error="
							fresh.failure.value?.field === 'password'
								? t(fresh.failure.value.text)
								: undefined
						"
					>
						<PasswordInput
							v-model="password"
							autocomplete="off"
							spellcheck="false"
							:invalid="fresh.failure.value?.field === 'password'"
							data-autofocus
						/>
					</Field>
					<FreshFields :fresh="fresh" own />
					<div class="flex flex-wrap justify-end gap-2">
						<Button
							variant="text"
							:disabled="busy"
							@click="open = false"
						>
							{{ t('common.cancel') }}
						</Button>
						<Button
							type="submit"
							:loading="busy"
							:disabled="!password || !fresh.isFilled(password)"
						>
							{{ t('setup.next') }}
						</Button>
					</div>
				</form>

				<form
					v-else-if="step === 'scan'"
					class="flex flex-col gap-4"
					@submit.prevent="verify"
				>
					<p class="text-pretty">{{ t('twoFactor.scan') }}</p>
					<!-- Its own label: the default one reads out the secret -->
					<QrCode
						:value="uri"
						:size="180"
						:label="t('twoFactor.qr')"
						class="self-center"
					/>
					<div class="flex flex-col gap-1.5">
						<span class="text-muted text-[13px]">
							{{ t('twoFactor.byHand') }}
						</span>
						<div class="flex flex-wrap items-center gap-2">
							<code
								class="flex flex-1 flex-wrap gap-x-2 font-mono text-sm"
							>
								<span
									v-for="(group, index) in secretGroups"
									:key="index"
									>{{ group }}</span
								>
							</code>
							<Button
								variant="outline"
								size="sm"
								:aria-label="t('twoFactor.copyKey')"
								@click="copySecret"
							>
								{{ t('recoveryKey.copy') }}
							</Button>
						</div>
					</div>
					<Field
						data-pin
						:label="t('server.code')"
						:error="codeError"
					>
						<PinInput
							v-model="code"
							v-focus
							:invalid="!!codeError"
						/>
					</Field>
					<ServerFailure
						v-if="failure && !failure.field"
						:failure="{
							...failure,
							host: hostOf(fresh.origin.value),
						}"
					/>
					<p class="text-muted text-[13px] text-pretty">
						{{ t('twoFactor.protects') }}
					</p>
					<div class="flex flex-wrap justify-end gap-2">
						<Button
							variant="text"
							:disabled="busy"
							@click="open = false"
						>
							{{ t('common.cancel') }}
						</Button>
						<Button
							type="submit"
							:loading="busy"
							:disabled="code.length !== 6"
						>
							{{ t('twoFactor.turnOn') }}
						</Button>
					</div>
				</form>

				<div v-else class="flex flex-col gap-4">
					<Alert v-if="after" status="warn">
						{{
							t(
								after === 'unknown'
									? 'twoFactor.maybeOn'
									: 'twoFactor.signInAgain'
							)
						}}
					</Alert>
					<ServerFailure
						v-if="reason"
						:failure="{
							...reason,
							host: hostOf(fresh.origin.value),
						}"
					>
						<Button
							v-if="canCheck"
							size="sm"
							variant="secondary"
							:loading="busy"
							@click="checkAgain"
						>
							{{ t('twoFactor.check') }}
						</Button>
					</ServerFailure>
					<p
						data-codes
						tabindex="-1"
						class="text-pretty focus:outline-none"
					>
						{{ t('twoFactor.codesText') }}
					</p>
					<div data-print>
						<p class="hidden pb-4 font-semibold print:block">
							{{ sheetTitle }}
						</p>
						<ul
							:aria-label="t('twoFactor.codes')"
							class="bg-bg-2 grid grid-cols-2 gap-x-2 gap-y-2.5 rounded-xl px-4 py-5 text-center font-mono text-sm"
						>
							<li v-for="item in backupCodes" :key="item">
								{{ item }}
							</li>
						</ul>
						<p class="hidden pt-4 print:block">
							{{ t('twoFactor.sheetText') }}
						</p>
					</div>
					<div class="flex flex-wrap gap-2">
						<Button variant="secondary" @click="copyCodes">
							{{ t('recoveryKey.copy') }}
						</Button>
						<DownloadTrigger
							variant="secondary"
							file-name="WireLock-2FA.txt"
							:data="file"
						>
							{{ t('recoveryKey.save') }}
						</DownloadTrigger>
						<Button variant="secondary" @click="print">
							{{ t('recoveryKey.print') }}
						</Button>
					</div>
					<p class="text-muted text-[13px] text-pretty">
						{{ t('twoFactor.codesLost') }}
					</p>
					<Button
						class="self-end"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('twoFactor.stored') }}
					</Button>
				</div>
			</div>
		</DialogContent>
	</Dialog>
</template>
