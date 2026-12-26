<script lang="ts" setup>
	// Signing in again, with the vault which is here
	import { watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Dialog, DialogContent } from '@wirecore/wirelayer-vue';
	import ServerLogin from './ServerLogin.vue';
	import { useServer } from '@@/composables/useServer';
	import { notify } from '@@/utils/toast';

	const open = defineModel<boolean>('open', { required: true });
	const { t } = useI18n();

	const { login } = useServer();

	function finish() {
		if (!open.value) return;
		open.value = false;
		notify({ title: t('sync.signedIn'), type: 'success' });
	}
	// Through WireCloud the background can do it too, without a window
	watch(
		() => login.value?.cloud && login.value.token,
		(token) => token && finish()
	);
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
