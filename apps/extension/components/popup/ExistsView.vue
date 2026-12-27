<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft } from '@lucide/vue';
	import { Alert, Button, IconButton } from '@wirecore/wirelayer-vue';
	import EntryTile from '@@/components/EntryTile.vue';
	import TagChip from '@@/components/TagChip.vue';
	import { useItems } from '@@/composables/useItems';
	import { vFocus } from '@@/utils/focus';
	import { longDate, shortUrl, tagsOf } from '@@/utils/items';
	import type { Bookmark } from '@@/types/items';

	// `item` is the newest of `count` entries with the address
	defineProps<{ item: Bookmark; count: number; folder: string }>();
	const emit = defineEmits<{ back: []; edit: []; save: [] }>();

	const { t, locale } = useI18n();
	const { tags, mayIn } = useItems();
</script>

<template>
	<header
		class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b px-2.5"
	>
		<IconButton
			v-focus
			:icon="ArrowLeft"
			:label="t('common.back')"
			variant="text"
			size="sm"
			@click="emit('back')"
		/>
		<h1 class="text-[15px] font-semibold">{{ t('popup.savePage') }}</h1>
	</header>
	<main class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3.5">
		<Alert status="info" :title="t('quickSave.exists')">
			{{
				t('quickSave.existsText', {
					date: longDate(item.createdAt, locale),
				})
			}}
			<template v-if="count > 1">
				{{ t('quickSave.existsMore', { n: count }) }}
			</template>
		</Alert>
		<div class="bg-bg-2 flex items-start gap-3 rounded-xl p-3.5">
			<EntryTile :item="item" />
			<div class="flex min-w-0 flex-col gap-2 wrap-anywhere">
				<div class="flex flex-col">
					<span class="font-semibold">{{ item.title }}</span>
					<span class="text-muted text-xs">
						{{ shortUrl(item.url) }}
					</span>
				</div>
				<span class="text-[13px]">{{ folder }}</span>
				<div
					v-if="tagsOf(item, tags).length > 0"
					class="flex flex-wrap gap-1.5"
				>
					<TagChip
						v-for="{ id, name, color } in tagsOf(item, tags)"
						:key="id"
						:name="name"
						:color="color"
					/>
				</div>
			</div>
		</div>
	</main>
	<footer class="border-line flex shrink-0 gap-2 border-t p-2.5">
		<Button v-if="mayIn(item.vaultId)" class="flex-1" @click="emit('edit')">
			{{ t('entry.editEntry') }}
		</Button>
		<Button variant="text" @click="emit('save')">
			{{ t('quickSave.anyway') }}
		</Button>
	</footer>
</template>
