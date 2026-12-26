<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { Cloud } from '@lucide/vue';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { useServer } from '@@/composables/useServer';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { openPage } from '@@/utils/pages';
	import { report } from '@@/utils/report';

	const { t } = useI18n();
	const { goOn } = useSyncNotice();
	const { login } = useServer();
</script>

<template>
	<main class="flex flex-1 flex-col gap-4 p-3.5">
		<Alert status="warn" :title="t('sync.signInAgain')">
			{{ t(login?.cloud ? 'cloud.expired' : 'sync.stillHere') }}
		</Alert>
		<!-- The window of WireCloud would close the popup: the page opens it -->
		<Button
			block
			:leading-icon="login?.cloud && Cloud"
			@click="openPage('signin')"
		>
			{{ t(login?.cloud ? 'cloud.signIn' : 'server.signIn') }}
		</Button>
		<Button block variant="text" @click="goOn().catch(report)">
			{{ t('sync.goOn') }}
		</Button>
	</main>
</template>
