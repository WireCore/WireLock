<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { Button, Dialog, DialogContent } from '@wirecore/wirelayer-vue';

	defineProps<{ count: number }>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ confirm: [] }>();

	const { t } = useI18n();

	function confirm() {
		open.value = false;
		emit('confirm');
	}
</script>

<template>
	<Dialog v-model:open="open" role="alertdialog">
		<DialogContent
			:title="t('popup.openAllTitle', { n: count })"
			:close-label="t('common.close')"
			size="sm"
		>
			<template #footer>
				<Button variant="text" @click="open = false">
					{{ t('common.cancel') }}
				</Button>
				<Button @click="confirm">{{ t('popup.openAllSubmit') }}</Button>
			</template>
		</DialogContent>
	</Dialog>
</template>
