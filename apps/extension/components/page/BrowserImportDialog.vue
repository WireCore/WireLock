<script lang="ts" setup>
	import { computed, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Checkbox,
		Dialog,
		DialogContent,
		Field,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import { useImport } from '@@/composables/useImport';
	import { useItems } from '@@/composables/useItems';
	import type { ImportNode } from '@@/utils/bookmarksHtml';
	import { countBookmarks } from '@@/utils/transfer';

	// `nodes`: the top folders of the browser. Exists only while open.
	const props = defineProps<{ nodes: ImportNode[] }>();
	const emit = defineEmits<{ close: []; imported: [added: number] }>();
	const busy = defineModel<boolean>('busy', { required: true });

	const { t } = useI18n();
	const { ownVaults } = useItems();

	// What can be ticked in a top folder: its direct subfolders, and the folder
	// itself for the bookmarks right in it
	const partsOf = (top: ImportNode) => {
		const children = top.children ?? [];
		const folders = children.filter((c) => c.type === 'folder');
		return folders.length < children.length ? [top, ...folders] : folders;
	};
	const ticked = shallowRef(new Set(props.nodes.flatMap(partsOf)));
	function tick(parts: ImportNode[], on: boolean) {
		const next = new Set(ticked.value);
		for (const part of parts)
			if (on) next.add(part);
			else next.delete(part);
		ticked.value = next;
	}
	const rows = computed(() =>
		props.nodes.flatMap((top) => {
			const parts = partsOf(top);
			const n = parts.filter((part) => ticked.value.has(part)).length;
			return [
				{
					node: top,
					parts,
					checked:
						n === parts.length ||
						(n > 0 && ('indeterminate' as const)),
				},
				...parts
					.filter((part) => part !== top)
					.map((node) => ({
						node,
						parts: [node],
						checked: ticked.value.has(node),
					})),
			].map((row, i) => ({
				...row,
				inside: i > 0,
				count: countBookmarks(row.node),
			}));
		})
	);

	const {
		vaultId,
		plan,
		busy: importing,
		failed,
		submit,
	} = useImport(() =>
		props.nodes
			.map((top) => ({
				...top,
				children: top.children?.filter((child) =>
					ticked.value.has(child.type === 'folder' ? child : top)
				),
			}))
			.filter((top) => top.children?.length !== 0)
	);
	watch(importing, (value) => (busy.value = value), { flush: 'sync' });

	const text = computed(() => {
		const { existing, skipped } = plan.value;
		return [
			existing && t('transfer.someExist', { n: existing }, existing),
			skipped && t('transfer.someSkipped', { n: skipped }, skipped),
			t('transfer.stay'),
		]
			.filter(Boolean)
			.join(' ');
	});

	async function take() {
		const added = await submit();
		if (added !== undefined) emit('imported', added);
	}
</script>

<template>
	<Dialog
		open
		:close-on-escape="!importing"
		:close-on-interact-outside="false"
		@update:open="!$event && emit('close')"
	>
		<DialogContent
			:title="t('transfer.chooseTitle')"
			:close-label="t('common.close')"
			:closable="!importing"
			size="lg"
			scroll-behavior="inside"
		>
			<form
				id="browser-import"
				class="flex flex-col gap-5"
				@submit.prevent="take"
			>
				<ul>
					<li
						v-for="(
							{ node, parts, checked, inside, count }, index
						) in rows"
						:key="index"
						class="flex min-h-10 items-center"
						:class="{ 'pl-[30px]': inside }"
					>
						<Checkbox
							:checked="checked"
							:disabled="importing"
							class="w-full"
							:classes="{ label: 'flex min-w-0 flex-1 gap-3' }"
							@update:checked="tick(parts, $event === true)"
						>
							<span
								class="min-w-0 flex-1 wrap-anywhere"
								:class="{ 'font-semibold': !inside }"
							>
								{{ node.title || t('transfer.unnamed') }}
							</span>
							<span class="text-muted font-mono text-xs">
								{{ count }}
							</span>
						</Checkbox>
					</li>
				</ul>
				<Field v-if="ownVaults.length > 1" :label="t('transfer.vault')">
					<NativeSelect
						v-model="vaultId"
						:items="
							ownVaults.map((v) => ({
								value: v.id,
								label: v.name,
							}))
						"
						:disabled="importing"
					/>
				</Field>
				<p class="text-muted text-[13px] text-pretty">{{ text }}</p>
				<StorageAlert v-if="failed" :error="failed" />
			</form>
			<template #footer>
				<Button
					variant="text"
					:disabled="importing"
					@click="emit('close')"
				>
					{{ t('common.cancel') }}
				</Button>
				<Button
					type="submit"
					form="browser-import"
					:loading="importing"
					:disabled="plan.added === 0"
				>
					{{ t('transfer.takeSome', { n: plan.added }) }}
				</Button>
			</template>
		</DialogContent>
	</Dialog>
</template>
