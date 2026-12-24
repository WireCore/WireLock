<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Field,
		PasswordInput,
		Textarea,
	} from '@wirecore/wirelayer-vue';
	import ResetDialog from './ResetDialog.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useApp } from '@@/composables/useApp';

	const { t } = useI18n();
	const { recover } = useAuth();
	const { area } = useApp();

	const recoveryKey = ref('');
	const password = ref('');
	const repeat = ref('');
	const wrongKey = ref(false);
	const failed = ref(false);
	const busy = ref(false);
	const resetOpen = ref(false);

	const mismatch = computed(
		() => !!repeat.value && password.value !== repeat.value
	);
	const valid = computed(
		() =>
			!!recoveryKey.value.trim() &&
			password.value.length >= 8 &&
			password.value === repeat.value
	);

	async function submit() {
		if (!valid.value || busy.value) return;
		wrongKey.value = failed.value = false;
		busy.value = true;
		try {
			wrongKey.value = !(await recover(
				recoveryKey.value,
				password.value,
				area()
			));
		} catch {
			failed.value = true;
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<div class="flex flex-col gap-4">
		<form class="flex flex-col gap-4" @submit.prevent="submit">
			<Field
				:label="t('recover.key')"
				:error="wrongKey ? t('recover.wrong') : undefined"
			>
				<Textarea
					v-model="recoveryKey"
					:rows="3"
					class="font-mono uppercase"
					autocomplete="off"
					spellcheck="false"
				/>
			</Field>
			<Field
				:label="t('password.new')"
				:helper-text="t('password.minLength')"
			>
				<PasswordInput v-model="password" autocomplete="new-password" />
			</Field>
			<Field
				:label="t('password.repeat')"
				:error="mismatch ? t('password.mismatch') : undefined"
			>
				<PasswordInput v-model="repeat" autocomplete="new-password" />
			</Field>
			<Alert v-if="failed" status="danger">
				{{ t('recover.failed') }}
			</Alert>
			<Button type="submit" block :loading="busy" :disabled="!valid">
				{{ t('recover.submit') }}
			</Button>
		</form>
		<Button variant="link" class="self-center" @click="resetOpen = true">
			{{ t('recover.lostKey') }}
		</Button>
		<ResetDialog v-model:open="resetOpen" />
	</div>
</template>
