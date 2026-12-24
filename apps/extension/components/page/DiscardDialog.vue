<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { Button, Dialog, DialogContent } from '@wirecore/wirelayer-vue';

	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ discard: [] }>();

	const { t } = useI18n();
</script>

<template>
	<Dialog v-model:open="open" role="alertdialog">
		<DialogContent
			:title="t('discard.title')"
			:description="t('discard.text')"
			:close-label="t('common.close')"
			size="sm"
		>
			<template #footer>
				<Button variant="text" data-autofocus @click="open = false">
					{{ t('discard.keep') }}
				</Button>
				<Button variant="danger" @click="emit('discard')">
					{{ t('discard.submit') }}
				</Button>
			</template>
		</DialogContent>
	</Dialog>
</template>
