<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RotateCw } from '@lucide/vue';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { useItems } from '@@/composables/useItems';
	import { vaultLabel } from '@@/utils/items';

	// What the popup and the full page show for an entry which does not open
	const props = defineProps<{ vaultId: string }>();
	const emit = defineEmits<{ delete: [] }>();

	const { t } = useI18n();
	const { vaults, load, mayIn } = useItems();
	const vault = computed(() => vaultLabel(vaults.value, props.vaultId));

	const failed = ref(false);
	function retry() {
		failed.value = false;
		load().catch(() => (failed.value = true));
	}
</script>

<template>
	<div class="flex flex-1 flex-col gap-4">
		<Alert status="warn">
			<div class="flex flex-col gap-1">
				<span class="font-semibold">{{ t('unreadable.heading') }}</span>
				<span>{{ t('unreadable.text') }}</span>
			</div>
		</Alert>
		<dl
			v-if="vault"
			class="grid grid-cols-[90px_minmax(0,1fr)] items-baseline gap-3"
		>
			<dt class="text-muted text-[13px]">{{ t('vault.vault') }}</dt>
			<dd>{{ vault }}</dd>
		</dl>
		<Alert v-if="failed" status="danger">{{ t('start.error') }}</Alert>
		<div class="mt-auto flex flex-wrap gap-2">
			<Button variant="soft" :leading-icon="RotateCw" @click="retry">
				{{ t('start.retry') }}
			</Button>
			<Button
				v-if="mayIn(vaultId)"
				variant="text"
				color="danger"
				@click="emit('delete')"
			>
				{{ t('entry.delete') }}
			</Button>
		</div>
	</div>
</template>
