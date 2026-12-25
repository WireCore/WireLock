<script lang="ts" setup>
	// Signing in again, with the vault which is here
	import { useI18n } from 'vue-i18n';
	import { Dialog, DialogContent } from '@wirecore/wirelayer-vue';
	import ServerLogin from './ServerLogin.vue';
	import { notify } from '@@/utils/toast';

	const open = defineModel<boolean>('open', { required: true });
	const { t } = useI18n();

	function finish() {
		open.value = false;
		notify({ title: t('sync.signedIn'), type: 'success' });
	}
</script>

<template>
	<Dialog v-model:open="open" :close-on-interact-outside="false">
		<DialogContent
			:title="t('server.title')"
			hide-title
			:close-label="t('common.close')"
			size="md"
		>
			<ServerLogin again @signed-in="finish" @leave="open = false" />
		</DialogContent>
	</Dialog>
</template>
