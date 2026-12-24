<script lang="ts" setup>
	import { ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useApp } from '@@/composables/useApp';

	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { resetVault } = useAuth();
	const { area, savingMethod } = useApp();

	const typed = ref('');
	const failed = ref(false);
	const busy = ref(false);
	watch(open, () => {
		typed.value = '';
		failed.value = false;
	});

	async function reset() {
		if (typed.value !== t('reset.word') || busy.value) return;
		failed.value = false;
		busy.value = true;
		try {
			await resetVault(area());
		} catch {
			failed.value = true;
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog v-model:open="open">
		<DialogContent
			:title="t('reset.title')"
			:description="
				savingMethod === 'browsercloud'
					? `${t('reset.text')} ${t('reset.allDevices')}`
					: t('reset.text')
			"
			:close-label="t('reset.close')"
			size="lg"
			title-position="header"
			closable
		>
			<form class="flex flex-col gap-5" @submit.prevent="reset">
				<Field :label="t('reset.confirm', { word: t('reset.word') })">
					<Input v-model="typed" autocomplete="off" />
				</Field>
				<Alert v-if="failed" status="danger">
					{{ t('reset.failed') }}
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="text" @click="open = false">
						{{ t('reset.cancel') }}
					</Button>
					<Button
						type="submit"
						variant="danger"
						:loading="busy"
						:disabled="typed !== t('reset.word')"
					>
						{{ t('reset.submit') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
