<script lang="ts" setup>
	import {
		computed,
		nextTick,
		onBeforeUnmount,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Bookmark, Copy, Lock, TriangleAlert } from '@lucide/vue';
	import {
		Alert,
		Badge,
		Button,
		Field,
		FileUpload,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import { parseBackup, type BackupFile } from '@wirelock/core';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import BackupDialog from '@@/components/page/BackupDialog.vue';
	import BrowserImportDialog from '@@/components/page/BrowserImportDialog.vue';
	import HtmlExportDialog from '@@/components/page/HtmlExportDialog.vue';
	import RestoreDialog from '@@/components/page/RestoreDialog.vue';
	import { useImport } from '@@/composables/useImport';
	import { useItems } from '@@/composables/useItems';
	import {
		parseBookmarksHtml,
		type ImportNode,
	} from '@@/utils/bookmarksHtml';
	import { askBookmarks } from '@@/utils/browserBookmarks';
	import { readable } from '@@/utils/items';
	import { MAX_TAG_NAME } from '@@/utils/tags';
	import { duplicateGroups } from '@@/utils/url';

	const MAX_FILE = 50 * 1024 * 1024;

	// `asked`: the bookmarks of the browser, if it was asked before this view
	const props = defineProps<{
		asked?: ReturnType<typeof askBookmarks>;
	}>();
	const emit = defineEmits<{
		imported: [added: number];
		restored: [result: string];
		duplicates: [];
	}>();
	// Leaving the view waits while this is true
	const busy = defineModel<boolean>('busy', { required: true });

	const { t } = useI18n();
	const { writableItems, vaults, ownVaults } = useItems();
	const twice = computed(
		() =>
			duplicateGroups(
				readable(writableItems.value),
				vaults.value.filter((v) => v.shared).map(({ id }) => id)
			).length
	);

	const file = shallowRef<{ name: string; nodes: ImportNode[] }>();
	const backup = shallowRef<{ name: string; file: BackupFile }>();
	const failed = ref('');
	const {
		vaultId,
		plan,
		busy: importing,
		failed: refused,
		submit,
	} = useImport(() => file.value?.nodes ?? []);
	const dialogBusy = ref(false);
	watch(
		() => importing.value || dialogBusy.value,
		(value) => (busy.value = value),
		// At once: the view is left right after the import
		{ flush: 'sync' }
	);
	onBeforeUnmount(() => (busy.value = false));

	const preview = useTemplateRef<HTMLElement>('preview');
	let latest: File | undefined;
	async function choose([next]: File[]) {
		if (!next) return;
		latest = next;
		failed.value = '';
		refused.value = null;
		file.value = undefined;
		let nodes: ImportNode[];
		let isBackup = false;
		try {
			const text = await next.text();
			// Another one was chosen meanwhile
			if (latest !== next) return;
			// By what is in it, whatever its name is
			isBackup = /^\s*\{/.test(text);
			if (isBackup) {
				backup.value = { name: next.name, file: parseBackup(text) };
				return;
			}
			nodes = parseBookmarksHtml(text);
		} catch {
			if (latest === next)
				failed.value = isBackup
					? 'backup.notOurs'
					: 'transfer.unreadable';
			return;
		}
		if (nodes.length === 0) {
			failed.value = 'transfer.noBookmarks';
			return;
		}
		file.value = { name: next.name, nodes };
		await nextTick();
		preview.value?.focus();
	}
	const REASONS = new Map([
		['FILE_TOO_LARGE', 'transfer.tooLarge'],
		['TOO_MANY_FILES', 'transfer.oneFile'],
		['FILE_INVALID_TYPE', 'transfer.wrongType'],
	]);
	function reject([first]: { errors: string[] }[]) {
		// Also emitted without any
		if (!first) return;
		latest = file.value = undefined;
		failed.value = REASONS.get(first.errors[0]) ?? 'transfer.unreadable';
	}

	const numbers = computed(() => {
		const { added, existing, folders, skipped } = plan.value;
		return [
			{ label: t('transfer.new'), value: added },
			{ label: t('transfer.existing'), value: existing },
			{ label: t('transfer.folders'), value: folders },
			...(skipped > 0
				? [{ label: t('transfer.skipped'), value: skipped }]
				: []),
		];
	});
	async function importFile() {
		const added = await submit();
		if (added !== undefined) emit('imported', added);
	}

	const browserNodes = shallowRef<ImportNode[]>();
	const reading = ref(false);
	async function readBrowser(asked: ReturnType<typeof askBookmarks>) {
		failed.value = '';
		reading.value = true;
		try {
			const nodes = await asked;
			if (nodes) browserNodes.value = nodes;
			else failed.value = 'transfer.refused';
		} catch {
			failed.value = 'transfer.browserFailed';
		} finally {
			reading.value = false;
		}
	}
	if (props.asked) void readBrowser(props.asked);
	async function browserImported(added: number) {
		browserNodes.value = undefined;
		// The dialog holds the focus until it is gone
		await nextTick();
		emit('imported', added);
	}

	async function restored(result: string) {
		backup.value = undefined;
		await nextTick();
		emit('restored', result);
	}

	const exportOpen = ref(false);
	const backupOpen = ref(false);

	const section = 'border-line flex flex-col gap-4 border-t pt-7';
	const title = 'text-lg font-semibold tracking-tight';
	const row = 'flex min-h-12 flex-wrap items-center gap-x-4 gap-y-3';
	const rowText = 'flex min-w-0 flex-[1_1_260px] flex-col gap-0.5';
	const hint = 'text-muted text-[13px]';
</script>

<template>
	<div
		class="mx-auto flex w-full max-w-[864px] flex-col gap-7 px-8 py-10 max-[760px]:px-4"
	>
		<h1
			tabindex="-1"
			class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
		>
			{{ t('transfer.title') }}
		</h1>
		<div v-if="twice > 0" class="border-line border-t pt-7" :class="row">
			<Copy class="text-muted size-[18px] shrink-0" aria-hidden="true" />
			<span class="min-w-0 flex-[1_1_260px] font-semibold">
				{{ t('duplicates.title', { n: twice }, twice) }}
			</span>
			<Button
				variant="soft"
				size="sm"
				:aria-label="t('duplicates.showLabel')"
				:disabled="busy"
				@click="emit('duplicates')"
			>
				{{ t('duplicates.show') }}
			</Button>
		</div>

		<section :class="section">
			<div class="flex flex-col gap-0.5">
				<h2 :class="title">{{ t('transfer.get') }}</h2>
				<p class="text-muted text-pretty">
					{{ t('transfer.getText') }}
				</p>
			</div>
			<FileUpload
				:files="[]"
				accept=".html,.htm,.json,text/html,application/json"
				:max-file-size="MAX_FILE"
				:show-file-list="false"
				:classes="{ errors: 'hidden' }"
				:disabled="busy"
				:dropzone-text="t('transfer.drop')"
				:trigger-label="t('transfer.choose')"
				:hint="t('transfer.dropHint')"
				@files-change="choose"
				@files-reject="reject"
			/>
			<div :class="row">
				<Bookmark
					class="text-muted size-[18px] shrink-0"
					aria-hidden="true"
				/>
				<div :class="rowText">
					<span class="font-semibold">
						{{ t('transfer.browser') }}
					</span>
					<span :class="hint">{{ t('transfer.browserText') }}</span>
				</div>
				<Button
					variant="outline"
					size="sm"
					:aria-label="t('transfer.takeLabel')"
					:loading="reading"
					:disabled="busy"
					@click="readBrowser(askBookmarks())"
				>
					{{ t('transfer.take') }}
				</Button>
			</div>
			<Alert v-if="failed" status="danger">{{ t(failed) }}</Alert>
		</section>

		<section
			v-if="file"
			:aria-label="t('transfer.preview', { name: file.name })"
			:class="section"
		>
			<div class="flex flex-wrap items-center gap-x-4 gap-y-2">
				<h2
					ref="preview"
					tabindex="-1"
					class="min-w-0 flex-1 wrap-anywhere focus:outline-none"
					:class="title"
				>
					{{ t('transfer.preview', { name: file.name }) }}
				</h2>
				<Badge variant="soft">
					{{ t('transfer.found', { n: plan.found }) }}
				</Badge>
			</div>
			<dl
				class="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-4"
			>
				<div
					v-for="{ label, value } in numbers"
					:key="label"
					class="flex flex-col-reverse justify-end"
				>
					<dt :class="hint">{{ label }}</dt>
					<dd class="text-[26px] font-semibold tracking-tight">
						{{ value }}
					</dd>
				</div>
			</dl>
			<p v-if="plan.shortened > 0" :class="hint">
				{{
					t(
						'transfer.shortened',
						{ n: plan.shortened, max: MAX_TAG_NAME },
						plan.shortened
					)
				}}
			</p>
			<form
				class="flex flex-wrap items-end gap-3"
				@submit.prevent="importFile"
			>
				<Field
					v-if="ownVaults.length > 1"
					:label="t('transfer.vault')"
					class="w-full max-w-[260px]"
				>
					<NativeSelect
						v-model="vaultId"
						:items="
							ownVaults.map((v) => ({
								value: v.id,
								label: v.name,
							}))
						"
						:disabled="busy"
					/>
				</Field>
				<Button
					type="submit"
					:loading="importing"
					:disabled="plan.added === 0"
				>
					{{ t('transfer.submit', { n: plan.added }, plan.added) }}
				</Button>
			</form>
			<StorageAlert v-if="refused" :error="refused" no-input />
		</section>

		<section :class="section">
			<h2 :class="title">{{ t('transfer.keep') }}</h2>
			<div :class="row">
				<Lock
					class="text-muted size-[18px] shrink-0"
					aria-hidden="true"
				/>
				<div :class="rowText">
					<span class="font-semibold">{{ t('backup.row') }}</span>
					<span :class="hint">{{ t('backup.rowText') }}</span>
				</div>
				<Button variant="soft" size="sm" @click="backupOpen = true">
					{{ t('backup.create') }}
				</Button>
			</div>
			<div :class="row">
				<TriangleAlert
					class="text-muted size-[18px] shrink-0"
					aria-hidden="true"
				/>
				<div :class="rowText">
					<span class="font-semibold">{{ t('transfer.html') }}</span>
					<span :class="hint">{{ t('transfer.htmlText') }}</span>
				</div>
				<Button
					variant="text"
					color="danger"
					size="sm"
					@click="exportOpen = true"
				>
					{{ t('transfer.export') }}
				</Button>
			</div>
		</section>

		<BrowserImportDialog
			v-if="browserNodes"
			v-model:busy="dialogBusy"
			:nodes="browserNodes"
			@close="browserNodes = undefined"
			@imported="browserImported"
		/>
		<RestoreDialog
			v-if="backup"
			v-model:busy="dialogBusy"
			:name="backup.name"
			:file="backup.file"
			@close="backup = undefined"
			@restored="restored"
		/>
		<BackupDialog v-if="backupOpen" v-model:open="backupOpen" />
		<HtmlExportDialog v-if="exportOpen" v-model:open="exportOpen" />
	</div>
</template>
