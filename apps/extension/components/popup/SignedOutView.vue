<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { openPage } from '@@/utils/pages';
	import { report } from '@@/utils/report';

	const { t } = useI18n();
	const { goOn } = useSyncNotice();
</script>

<template>
	<main class="flex flex-1 flex-col gap-4 p-3.5">
		<Alert status="warn" :title="t('sync.signInAgain')">
			{{ t('sync.stillHere') }}
		</Alert>
		<Button block @click="openPage('signin')">
			{{ t('server.signIn') }}
		</Button>
		<Button block variant="text" @click="goOn().catch(report)">
			{{ t('sync.goOn') }}
		</Button>
	</main>
</template>
