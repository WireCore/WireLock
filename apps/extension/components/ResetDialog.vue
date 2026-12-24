<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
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
	import { report } from '@@/utils/report';
	import { useStorageMove } from '@@/composables/useStorageMove';

	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { resetVault, accountId } = useAuth();
	const { savingMethod } = useApp();
	const { vaultElsewhere } = useStorageMove();

	const typed = ref('');
	const failed = ref(false);
	const busy = ref(false);
	// The other area holds a vault too, which stays
	const elsewhere = ref(false);
	watch(open, (value) => {
		typed.value = '';
		failed.value = false;
		if (!value) return;
		elsewhere.value = false;
		vaultElsewhere()
			.then((method) => (elsewhere.value = method !== null))
			.catch(report);
	});

	// With nothing open the reset cannot tell whose records it deletes
	const description = computed(() => {
		const cloud = savingMethod.value === 'browsercloud';
		const text = accountId.value
			? [t('reset.text'), cloud && t('reset.allDevices')]
			: [t('reset.everything'), cloud && t('reset.everyDevice')];
		return text.filter(Boolean).join(' ');
	});

	async function reset() {
		if (typed.value !== t('reset.word') || busy.value) return;
		failed.value = false;
		busy.value = true;
		try {
			await resetVault();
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
		:close-on-interact-outside="!busy"
	>
		<DialogContent
			:title="t('reset.title')"
			:description="description"
			:close-label="t('common.close')"
			size="lg"
			title-position="header"
			:closable="!busy"
		>
			<form class="flex flex-col gap-5" @submit.prevent="reset">
				<p v-if="elsewhere" class="text-pretty">
					{{ t('reset.elsewhere') }}
				</p>
				<Field :label="t('reset.confirm', { word: t('reset.word') })">
					<Input v-model="typed" autocomplete="off" />
				</Field>
				<Alert v-if="failed" status="danger">
					{{ t('reset.failed') }}
				</Alert>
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
