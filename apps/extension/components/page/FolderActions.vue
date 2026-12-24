<script lang="ts" setup>
	import { computed, nextTick, ref, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Copy, Folder, FolderInput, Pencil, Trash2 } from '@lucide/vue';
	import { Button, Dialog, DialogContent } from '@wirecore/wirelayer-vue';
	import type { Folder as FolderItem } from '@@/types/items';

	const props = defineProps<{ folder: FolderItem; links: number }>();
	const emit = defineEmits<{
		select: [action: 'open' | 'create' | 'rename' | 'move' | 'delete'];
	}>();

	const { t } = useI18n();
	const open = ref(false);
	const actions = computed(() =>
		(
			[
				['open', 'page.openAll', Copy],
				['create', 'folder.createSub', Folder],
				['rename', 'folder.rename', Pencil],
				['move', 'page.moveFolder', FolderInput],
				['delete', 'folder.delete', Trash2],
			] as const
		)
			.filter(([action]) => action !== 'open' || props.links > 0)
			.map(([action, label, icon]) => ({ action, label: t(label), icon }))
	);

	const root = useTemplateRef<HTMLElement>('root');
	async function select(action: (typeof actions.value)[number]['action']) {
		open.value = false;
		// The next dialog returns the focus to where it was opened from
		await nextTick();
		root.value?.querySelector('button')?.focus();
		emit('select', action);
	}
</script>

<template>
	<div ref="root">
		<Button
			variant="outline"
			size="sm"
			aria-haspopup="dialog"
			@click="open = true"
		>
			{{ t('page.folderActions') }}
		</Button>
		<Dialog v-model:open="open">
			<DialogContent
				:title="t('page.folderTitle', { name: folder.name })"
				:close-label="t('common.close')"
				closable
				size="md"
				class="wrap-anywhere"
			>
				<div class="-mx-2.5 flex flex-col">
					<button
						v-for="item in actions"
						:key="item.action"
						type="button"
						class="focus-visible:outline-fg hover:bg-line flex min-h-12 cursor-pointer items-center gap-3 rounded-lg px-2.5 text-left font-medium focus-visible:outline-2"
						:class="{ 'text-danger': item.action === 'delete' }"
						@click="select(item.action)"
					>
						<component
							:is="item.icon"
							class="size-[18px] shrink-0"
							aria-hidden="true"
						/>
						{{ item.label }}
					</button>
				</div>
			</DialogContent>
		</Dialog>
	</div>
</template>
