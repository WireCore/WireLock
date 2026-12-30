<script lang="ts" setup>
	import { computed, onUnmounted, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { File } from '@lucide/vue';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import SecretInput from '@@/components/SecretInput.vue';
	import { CoreError, openBackup, type BackupFile } from '@wirelock/core';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import { useItems } from '@@/composables/useItems';
	import { longDate } from '@@/utils/items';
	import type { OnDuplicate } from '@@/utils/transfer';

	// `name`: of the file. Exists only while open: no password stays behind.
	const props = defineProps<{ name: string; file: BackupFile }>();
	// `result`: what happened to the entries, in words
	const emit = defineEmits<{ close: []; restored: [result: string] }>();
	const busy = defineModel<boolean>('busy', { required: true });

	const { t, locale } = useI18n();
	const { load, restoreBackup } = useItems();

	const password = ref('');
	const mode = ref<OnDuplicate>('keep');
	const modes = computed((): { value: OnDuplicate; label: string }[] => [
		{ value: 'keep', label: t('backup.keep') },
		{ value: 'both', label: t('backup.both') },
		{ value: 'replace', label: t('backup.replace') },
	]);

	const restoring = ref(false);
	watch(restoring, (value) => (busy.value = value), { flush: 'sync' });
	const failed = shallowRef<unknown>();
	const code = computed(() =>
		failed.value instanceof CoreError ? failed.value.code : undefined
	);
	const unchanged = ref<string>();
	let gone = false;
	onUnmounted(() => (gone = true));

	// Undefined if nothing was written
	async function restore(): Promise<string | undefined> {
		if (!password.value || restoring.value) return;
		failed.value = unchanged.value = undefined;
		restoring.value = true;
		try {
			const content = await openBackup(props.file, password.value);
			// Locked or left meanwhile
			if (gone) return;
			const { changed, skipped, added, replaced, kept } =
				await restoreBackup(content, mode.value);
			const left =
				skipped > 0 && t('backup.skipped', { n: skipped }, skipped);
			if (!changed) {
				unchanged.value = [t('backup.nothingNew'), left]
					.filter(Boolean)
					.join(' ');
				return;
			}
			// The list keeps its last state
			await load().catch(() => {});
			const numbers = [
				added > 0 && t('backup.added', { n: added }),
				replaced > 0 && t('backup.replaced', { n: replaced }),
				kept > 0 && t('backup.kept', { n: kept }),
			]
				.filter(Boolean)
				.join(', ');
			return [numbers && `${numbers}.`, left].filter(Boolean).join(' ');
		} catch (error) {
			failed.value = error;
		} finally {
			restoring.value = false;
		}
	}
	async function submit() {
		const result = await restore();
		if (result !== undefined && !gone) emit('restored', result);
	}
</script>

<template>
	<Dialog
		open
		:close-on-escape="!restoring"
		:close-on-interact-outside="false"
		@update:open="!$event && emit('close')"
	>
		<DialogContent
			:title="t('backup.restoreTitle')"
			:close-label="t('common.close')"
			:closable="!restoring"
			size="lg"
		>
			<form class="flex flex-col gap-5" @submit.prevent="submit">
				<div class="bg-bg-2 flex items-center gap-3 rounded-xl p-3.5">
					<File class="size-5 shrink-0" aria-hidden="true" />
					<div class="flex min-w-0 flex-col">
						<span class="font-semibold wrap-anywhere">
							{{ name }}
						</span>
						<span class="text-muted text-[13px]">
							{{
								t('backup.createdAt', {
									date: longDate(file.createdAt, locale),
								})
							}}
						</span>
					</div>
				</div>
				<Field
					:label="t('backup.itsPassword')"
					:error="code === 'decrypt' ? t('backup.wrong') : undefined"
				>
					<SecretInput
						v-model="password"
						:invalid="code === 'decrypt'"
						:read-only="restoring"
						data-autofocus
					/>
				</Field>
				<Field :label="t('backup.duplicates')">
					<NativeSelect
						v-model="mode"
						:items="modes"
						:disabled="restoring"
					/>
				</Field>
				<Alert v-if="unchanged" status="info">
					{{ unchanged }}
				</Alert>
				<Alert v-else-if="code === 'format'" status="danger">
					{{ t('backup.damaged') }}
				</Alert>
				<Alert v-else-if="code === 'memory'" status="danger">
					{{ t('backup.noMemory') }}
				</Alert>
				<StorageAlert
					v-else-if="failed && code !== 'decrypt'"
					:error="failed"
				/>
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="restoring"
						@click="emit('close')"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button
						type="submit"
						:loading="restoring"
						:disabled="!password"
					>
						{{ t('backup.restore') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
