<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button, Progress } from '@wirecore/wirelayer-vue';
	import { useSync } from '@@/composables/useSync';
	import { hintOf } from '@@/utils/renew';
	import { report } from '@@/utils/report';
	import { failureOf } from '@@/utils/serverErrors';
	import type { Vault } from '@@/types/items';

	// A vault whose key gets a successor: it goes by itself, so this only shows how far
	// it is, and what keeps it from going on
	const props = defineProps<{ vault: Vault }>();

	const { t } = useI18n();
	const { stale, renewing, renewNow } = useSync();

	const running = computed(() =>
		renewing.value?.vault === props.vault.id ? renewing.value : undefined
	);
	const hint = computed(() => hintOf(stale.value, props.vault.id));
	// Another try changes nothing about the others
	const canRetry = computed(
		() =>
			!!hint.value &&
			!['right', 'confirm', 'changed', 'unproven'].includes(
				hint.value.reason
			)
	);

	const busy = ref(false);
	const failed = ref('');
	async function retry(org: string) {
		busy.value = true;
		failed.value = '';
		try {
			await renewNow(org);
		} catch (error) {
			report(error);
			const { text, n = 0 } = failureOf(error);
			failed.value = t(text, { n }, n);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Alert v-if="running" status="info" class="mx-6 mb-3">
		<Progress
			:value="running.done"
			:max="running.all || 1"
			:label="t('renewal.running', { name: vault.name })"
			:value-text="
				() =>
					t('renewal.progress', {
						done: running!.done,
						all: running!.all,
					})
			"
		/>
		<p class="mt-2">{{ t('renewal.runningText') }}</p>
	</Alert>
	<Alert
		v-else-if="hint"
		status="warn"
		:title="t('renewal.open', { name: vault.name })"
		class="mx-6 mb-3"
	>
		<p>
			{{
				t(
					`renewal.${hint.reason}`,
					{ n: hint.ids?.length ?? 0 },
					hint.ids?.length ?? 0
				)
			}}
		</p>
		<p v-if="failed" role="alert" class="mt-1">{{ failed }}</p>
		<Button
			v-if="canRetry"
			size="sm"
			variant="soft"
			class="mt-2"
			:loading="busy"
			@click="retry(hint.org)"
		>
			{{ t('renewal.retry') }}
		</Button>
	</Alert>
</template>
