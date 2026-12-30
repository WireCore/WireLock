<script lang="ts" setup>
	import { computed, nextTick, onUnmounted, ref, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Fingerprint } from '@lucide/vue';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import SecretInput from '@@/components/SecretInput.vue';
	import { CoreError } from '@wirelock/core';
	import { useAuth } from '@@/composables/useAuth';
	import { longDate } from '@@/utils/items';
	import { MAX_PASSKEYS, PasskeyError, type Passkey } from '@@/utils/passkey';
	import { StorageError } from '@@/utils/records';
	import { notify } from '@@/utils/toast';

	// Exists only while open: no password stays behind
	const open = defineModel<boolean>('open', { required: true });

	const { t, locale } = useI18n();
	const { passkeys, addPasskey, removePasskey } = useAuth();
	const isFull = computed(() => passkeys.value.length >= MAX_PASSKEYS);

	const name = ref('');
	const password = ref('');
	const passwordInput = useTemplateRef<{ focus(): void }>('passwordInput');
	const wrong = ref(false);
	const failed = ref('');
	const busy = ref(false);

	// Also when WireLock locks, which closes the dialog
	const giveUp = new AbortController();
	onUnmounted(() => giveUp.abort());

	const TEXTS = {
		cancelled: '',
		noPrf: 'passkey.noPrf',
		known: 'passkey.known',
		full: 'passkey.full',
		failed: 'passkey.failed',
	};
	function textOf(error: unknown): string {
		if (error instanceof PasskeyError) return TEXTS[error.reason];
		if (error instanceof StorageError && error.code === 'locked')
			return 'passkey.locked';
		if (error instanceof CoreError)
			return error.code === 'memory'
				? 'backup.noMemory'
				: 'passkey.damaged';
		return 'passkey.failed';
	}

	async function submit() {
		if (!name.value.trim() || !password.value || busy.value) return;
		wrong.value = false;
		failed.value = removed.value = '';
		busy.value = true;
		let isDone = false;
		try {
			wrong.value = !(await addPasskey(
				password.value,
				name.value.trim(),
				giveUp.signal
			));
			if (wrong.value) return;
			isDone = true;
			open.value = false;
			notify({ title: t('passkey.created'), type: 'success' });
		} catch (error) {
			failed.value = textOf(error);
		} finally {
			busy.value = false;
			// Else somebody else here could add a passkey of their own
			password.value = '';
			if (!isDone) passwordInput.value?.focus();
		}
	}

	const removed = ref('');
	const status = useTemplateRef<HTMLElement>('status');
	async function remove(passkey: Passkey) {
		failed.value = '';
		try {
			await removePasskey(passkey.credentialId);
			removed.value = passkey.name;
			// Its button is gone
			await nextTick();
			status.value?.focus();
		} catch {
			failed.value = 'passkey.removeFailed';
		}
	}
</script>

<template>
	<Dialog v-model:open="open" :close-on-interact-outside="false">
		<DialogContent
			:title="t('passkey.unlock')"
			:close-label="t('common.close')"
			size="md"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<p class="text-muted text-pretty">
					{{ t('passkey.text') }} {{ t('passkey.onlyHere') }}
				</p>
				<Alert v-if="isFull" status="info">
					{{ t('passkey.full', { n: MAX_PASSKEYS }) }}
				</Alert>
				<template v-else>
					<Field :label="t('passkey.name')">
						<Input
							v-model="name"
							autocomplete="off"
							spellcheck="false"
							data-autofocus
						/>
					</Field>
					<Field
						:label="t('password.label')"
						:error="wrong ? t('unlock.wrong') : undefined"
					>
						<SecretInput
							ref="passwordInput"
							v-model="password"
							:invalid="wrong"
						/>
					</Field>
				</template>
				<div v-if="passkeys.length > 0" class="flex flex-col">
					<h3 id="passkeys" class="text-[13px] font-medium">
						{{ t('passkey.list') }}
					</h3>
					<ul aria-labelledby="passkeys">
						<li
							v-for="passkey in passkeys"
							:key="passkey.credentialId"
							class="flex min-h-12 items-center gap-4 py-1"
						>
							<Fingerprint
								class="text-muted size-[18px] shrink-0"
								aria-hidden="true"
							/>
							<div class="flex min-w-0 flex-1 flex-col gap-0.5">
								<span class="font-semibold wrap-anywhere">
									{{ passkey.name }}
								</span>
								<span class="text-muted text-[13px]">
									{{
										t('passkey.since', {
											date: longDate(
												passkey.createdAt,
												locale
											),
										})
									}}
								</span>
							</div>
							<Button
								variant="text"
								size="sm"
								class="text-danger"
								:aria-label="
									t('passkey.removeOf', {
										name: passkey.name,
									})
								"
								:disabled="busy"
								@click="remove(passkey)"
							>
								{{ t('passkey.remove') }}
							</Button>
						</li>
					</ul>
				</div>
				<p
					ref="status"
					class="text-pretty empty:sr-only focus:outline-none"
					role="status"
					tabindex="-1"
				>
					{{ removed && t('passkey.removed', { name: removed }) }}
				</p>
				<Alert v-if="failed" status="danger">
					{{ t(failed, { n: MAX_PASSKEYS }) }}
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="text" @click="open = false">
						{{ t(isFull ? 'common.close' : 'common.cancel') }}
					</Button>
					<Button
						v-if="!isFull"
						type="submit"
						:loading="busy"
						:disabled="!name.trim() || !password"
					>
						{{ t('passkey.create') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
