<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		PasswordInput,
	} from '@wirecore/wirelayer-vue';
	import { useApp } from '@@/composables/useApp';
	import { useAuth } from '@@/composables/useAuth';
	import { notify } from '@@/utils/toast';
	import type { SavingMethod } from '@@/types/items';

	// Exists only while open: no password stays behind
	const props = defineProps<{ savingMethod: SavingMethod }>();
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { changePassword } = useAuth();
	const { isCutOff } = useApp();

	const old = ref('');
	const password = ref('');
	const repeat = ref('');
	const wrong = ref(false);
	const failed = ref(false);
	const busy = ref(false);

	const mismatch = computed(
		() => !!repeat.value && password.value !== repeat.value
	);
	const valid = computed(
		() =>
			!isCutOff.value &&
			!!old.value &&
			password.value.length >= 8 &&
			password.value === repeat.value
	);
	// Only a vault in this browser has no other devices
	const text = computed(() =>
		[
			...(props.savingMethod !== 'local'
				? [t('changePassword.devices')]
				: []),
			t('changePassword.keyStays'),
		].join(' ')
	);

	async function submit() {
		if (!valid.value || busy.value) return;
		wrong.value = failed.value = false;
		busy.value = true;
		try {
			if (await changePassword(old.value, password.value)) {
				open.value = false;
				notify({
					title: t('changePassword.changed'),
					type: 'success',
				});
			} else wrong.value = true;
		} catch {
			failed.value = true;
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
			:title="t('changePassword.title')"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<Field
					:label="t('changePassword.old')"
					:error="wrong ? t('changePassword.wrong') : undefined"
				>
					<PasswordInput
						v-model="old"
						autocomplete="off"
						:invalid="wrong"
						data-autofocus
					/>
				</Field>
				<Field
					:label="t('password.new')"
					:helper-text="t('password.minLength')"
				>
					<PasswordInput v-model="password" autocomplete="off" />
				</Field>
				<Field
					:label="t('password.repeat')"
					:error="mismatch ? t('password.mismatch') : undefined"
				>
					<PasswordInput v-model="repeat" autocomplete="off" />
				</Field>
				<p class="text-muted text-pretty">{{ text }}</p>
				<Alert v-if="isCutOff" status="warn">
					{{ t('server.needed') }}
				</Alert>
				<Alert v-if="failed" status="danger">
					{{ t('changePassword.failed') }}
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
						{{ t('changePassword.submit') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
