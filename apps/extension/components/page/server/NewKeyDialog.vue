<script lang="ts" setup>
	// Before a new recovery key, if the server wants the login password
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import FreshFields from '@@/components/FreshFields.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useFresh } from '@@/composables/useFresh';

	// Exists only while open: no password stays behind
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { createRecoveryKey } = useAuth();
	const fresh = useFresh('fresh.isMaster');
	fresh.ask();

	const busy = ref(false);
	const failed = ref(false);
	const valid = computed(() => fresh.isFilled());

	async function submit() {
		if (!valid.value || busy.value) return;
		failed.value = false;
		busy.value = true;
		try {
			// The page then shows the new key
			if (await fresh.run(createRecoveryKey)) open.value = false;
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
			:title="t('newKey.title')"
			:description="t('settings.recoveryText')"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<FreshFields :fresh="fresh" />
				<Alert v-if="failed" status="danger">
					{{ t('settings.failed') }}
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
						{{ t('settings.newKey') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
