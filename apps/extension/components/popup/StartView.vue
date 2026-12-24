<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { Button } from '@wirecore/wirelayer-vue';
	import { openPage } from '@@/utils/pages';

	const { t } = useI18n();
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
		<Button block @click="openPage()">{{ t('welcome.setUp') }}</Button>
	</main>
</template>
