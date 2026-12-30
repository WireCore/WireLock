<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { useServer } from '@@/composables/useServer';
	import { openPage } from '@@/utils/pages';

	const { t } = useI18n();
	const { status } = useServer();
</script>

<template>
	<main class="flex flex-1 flex-col justify-center gap-6 px-7 text-center">
		<div class="flex flex-col items-center gap-3.5">
			<img src="/icon/128.png" alt="" class="size-[88px]" />
			<h1 class="text-[22px] font-semibold tracking-tight text-balance">
				{{ t('welcome.title') }}
			</h1>
			<p class="text-muted text-pretty">{{ t('welcome.text') }}</p>
		</div>
		<Alert
			v-if="status.reset"
			status="info"
			class="text-left"
			:title="t('setup.deleted')"
		>
			{{ t('setup.deletedText') }}
		</Alert>
		<div class="flex flex-col gap-2">
			<Button block @click="openPage('setup')">{{
				t('welcome.setUp')
			}}</Button>
			<Button block variant="text" @click="openPage('signin')">
				{{ t('server.haveAccount') }}
			</Button>
		</div>
	</main>
</template>
