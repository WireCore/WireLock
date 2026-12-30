<script lang="ts" setup>
	import { computed, nextTick, ref, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ApiError, Unreachable } from '@wirelock/client';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		PasswordInput,
	} from '@wirecore/wirelayer-vue';
	import MasterWarning from './MasterWarning.vue';
	import FreshFields from '@@/components/FreshFields.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useFresh } from '@@/composables/useFresh';
	import { changeLoginPassword } from '@@/utils/account';
	import { failureOf } from '@@/utils/serverErrors';
	import { notify } from '@@/utils/toast';

	// Exists only while open: no password stays behind
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { checkPassword } = useAuth();
	const fresh = useFresh();
	const { failure } = fresh;

	const old = ref('');
	const password = ref('');
	const repeat = ref('');
	const isMaster = ref(false);
	// The old one is, and nothing was sent
	const warns = ref(false);
	const form = useTemplateRef<HTMLElement>('form');
	const busy = ref(false);
	// Sent without an answer: it may count already
	const sent = ref<string>();

	const mismatch = computed(
		() => !!repeat.value && password.value !== repeat.value
	);
	const tooLong = computed(() => password.value.length > 128);
	const valid = computed(
		() =>
			!!old.value &&
			password.value.length >= 8 &&
			!tooLong.value &&
			password.value === repeat.value &&
			fresh.isFilled(old.value)
	);
	const passwordError = computed(() => {
		if (tooLong.value) return t('server.tooLong');
		return isMaster.value ? t('loginPassword.isMaster') : undefined;
	});

	// Which one counts after a lost answer. Undefined: not known yet.
	async function currentOf(before: string): Promise<string | undefined> {
		const maybe = sent.value;
		if (maybe === undefined) return before;
		if (await fresh.confirm(maybe)) {
			sent.value = undefined;
			return maybe;
		}
		if (failure.value?.text !== 'fresh.wrong') return undefined;
		failure.value = undefined;
		sent.value = undefined;
		return before;
	}

	async function change(before: string, next: string): Promise<boolean> {
		const current = await currentOf(before);
		if (current === undefined) return false;
		if (current === next) return true;
		return fresh.run(async () => {
			try {
				await changeLoginPassword(fresh.origin.value, current, next);
			} catch (error) {
				if (
					error instanceof Unreachable ||
					(error instanceof ApiError && error.status >= 500)
				)
					sent.value = next;
				throw error;
			}
		}, current);
	}

	async function submit(anyway = false) {
		if (!valid.value || busy.value) return;
		const [before, next] = [old.value, password.value];
		isMaster.value = warns.value = false;
		busy.value = true;
		try {
			// It must never get to the server
			if (await checkPassword(next)) {
				isMaster.value = true;
				await nextTick();
				form.value
					?.querySelector<HTMLElement>('[aria-invalid="true"]')
					?.focus();
				return;
			}
			if (!anyway && (await checkPassword(before))) {
				warns.value = true;
				return;
			}
			if (!(await change(before, next))) return;
			open.value = false;
			notify({ title: t('loginPassword.changed'), type: 'success' });
		} catch (error) {
			failure.value = failureOf(error);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="t('loginPassword.title')"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
		>
			<form
				ref="form"
				class="flex flex-col gap-4"
				@submit.prevent="submit()"
			>
				<Field
					:label="t('loginPassword.old')"
					:error="
						failure?.field === 'password'
							? t(failure.text)
							: undefined
					"
				>
					<PasswordInput
						v-model="old"
						autocomplete="off"
						spellcheck="false"
						:invalid="failure?.field === 'password'"
						data-autofocus
						@update:model-value="warns = false"
					/>
				</Field>
				<MasterWarning v-if="warns" :busy="busy" @send="submit(true)" />
				<Field
					:label="t('server.newPassword')"
					:helper-text="`${t('password.minLength')} ${t('loginPassword.notMaster')}`"
					:error="passwordError"
				>
					<PasswordInput
						v-model="password"
						autocomplete="off"
						spellcheck="false"
						:invalid="!!passwordError"
						@update:model-value="isMaster = false"
					/>
				</Field>
				<Field
					:label="t('password.repeat')"
					:error="mismatch ? t('password.mismatch') : undefined"
				>
					<PasswordInput
						v-model="repeat"
						autocomplete="off"
						spellcheck="false"
					/>
				</Field>
				<p class="text-muted text-pretty">
					{{ t('loginPassword.devices') }}
				</p>
				<FreshFields :fresh="fresh" own />
				<Alert v-if="sent !== undefined" status="warn">
					{{ t('loginPassword.unknown') }}
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button type="submit" :loading="busy" :disabled="!valid">
						{{ t('settings.change') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
