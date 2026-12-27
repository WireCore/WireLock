<script lang="ts" setup>
	import { computed, onUnmounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		PasswordInput,
	} from '@wirecore/wirelayer-vue';
	import { CoreError, sealBackup } from '@wirelock/core';
	import { useAuth } from '@@/composables/useAuth';
	import { useItems } from '@@/composables/useItems';
	import { download } from '@@/utils/download';
	import { unreadableOf } from '@@/utils/items';

	// Exists only while open: no password stays behind
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { userKey } = useAuth();
	const { items, trash, vaults, ownVaults, backupContent } = useItems();
	const shared = computed(() => vaults.value.length - ownVaults.value.length);

	const password = ref('');
	const repeat = ref('');
	const mismatch = computed(
		() => !!repeat.value && password.value !== repeat.value
	);
	const valid = computed(
		() => password.value.length >= 8 && password.value === repeat.value
	);
	const failed = ref('');
	const stopped = ref(false);
	const busy = ref(false);
	const missing = ref(
		unreadableOf([...items.value, ...trash.value]).filter(
			({ vaultId }) =>
				!vaults.value.some((v) => v.id === vaultId && v.shared)
		).length
	);

	let gone = false;
	onUnmounted(() => (gone = true));

	async function submit() {
		if (!valid.value || busy.value) return;
		failed.value = '';
		stopped.value = false;
		busy.value = true;
		try {
			const { content, unreadable } = await backupContent();
			// More than the dialog says: that comes first
			stopped.value = unreadable > missing.value;
			missing.value = unreadable;
			if (stopped.value) return;
			const file = await sealBackup(password.value, content);
			// Locked or left meanwhile
			if (gone || !userKey.value) return;
			// Swedish dates are written as YYYY-MM-DD
			const date = new Date(file.createdAt).toLocaleDateString('sv');
			download(
				`wirelock-backup-${date}.json`,
				JSON.stringify(file),
				'application/json'
			);
			open.value = false;
		} catch (error) {
			failed.value =
				error instanceof CoreError && error.code === 'memory'
					? 'backup.noMemory'
					: 'backup.saveFailed';
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="t('backup.createTitle')"
			:close-label="t('common.close')"
			:closable="!busy"
			size="lg"
		>
			<form class="flex flex-col gap-5" @submit.prevent="submit">
				<p class="text-muted text-pretty">
					{{ t('backup.createText') }}
				</p>
				<Alert v-if="shared > 0" status="info">
					{{ t('backup.shared', { n: shared }, shared) }}
				</Alert>
				<Alert v-if="missing > 0" status="warn">
					{{ t('backup.unreadable', { n: missing }, missing) }}
				</Alert>
				<div class="flex flex-col gap-4">
					<Field
						:label="t('backup.password')"
						:helper-text="t('password.minLength')"
					>
						<PasswordInput
							v-model="password"
							autocomplete="off"
							:read-only="busy"
							data-autofocus
						/>
					</Field>
					<Field
						:label="t('password.repeat')"
						:error="mismatch ? t('password.mismatch') : undefined"
					>
						<PasswordInput
							v-model="repeat"
							autocomplete="off"
							:read-only="busy"
						/>
					</Field>
				</div>
				<Alert status="warn">{{ t('backup.warning') }}</Alert>
				<Alert v-if="failed" status="danger">
					{{ t(failed) }}
				</Alert>
				<Alert v-if="stopped" status="warn">
					{{ t('backup.stopped') }}
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button type="submit" :loading="busy" :disabled="!valid">
						{{ t('backup.save') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
