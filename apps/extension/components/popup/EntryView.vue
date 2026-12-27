<script lang="ts" setup>
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, ExternalLink, Pencil, Trash2 } from '@lucide/vue';
	import { Button, IconButton } from '@wirecore/wirelayer-vue';
	import EntryForm from '@@/components/EntryForm.vue';
	import TagChip from '@@/components/TagChip.vue';
	import UnreadableEntry from '@@/components/UnreadableEntry.vue';
	import { useItems } from '@@/composables/useItems';
	import { copyText } from '@@/utils/clipboard';
	import { vFocus } from '@@/utils/focus';
	import { longDate, shortUrl, tagsOf } from '@@/utils/items';
	import type { Bookmark, ReadableItem, Unreadable } from '@@/types/items';

	defineProps<{ item: Bookmark | Unreadable; folder: string }>();
	const editing = defineModel<boolean>('editing', { required: true });
	const emit = defineEmits<{
		back: [];
		delete: [];
		open: [];
		saved: [item: ReadableItem];
	}>();

	const busy = ref(false);
	const { t, locale } = useI18n();
	const { tags, mayIn } = useItems();
</script>

<template>
	<header
		class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b px-2.5"
	>
		<IconButton
			:key="`${editing}-${item.type}`"
			v-focus
			:icon="ArrowLeft"
			:label="t('common.back')"
			:disabled="busy"
			variant="text"
			size="sm"
			@click="editing ? (editing = false) : emit('back')"
		/>
		<h1 class="flex-1 text-[15px] font-semibold">
			{{
				t(
					item.type === 'unreadable'
						? 'unreadable.title'
						: editing
							? 'entry.editEntry'
							: 'entry.entry'
				)
			}}
		</h1>
		<template
			v-if="!editing && item.type !== 'unreadable' && mayIn(item.vaultId)"
		>
			<IconButton
				:icon="Pencil"
				:label="t('entry.edit')"
				variant="text"
				size="sm"
				@click="editing = true"
			/>
			<IconButton
				:icon="Trash2"
				:label="t('entry.delete')"
				variant="text"
				size="sm"
				@click="emit('delete')"
			/>
		</template>
	</header>

	<main
		v-if="item.type === 'unreadable'"
		class="flex min-h-0 flex-1 flex-col overflow-y-auto p-3.5"
	>
		<UnreadableEntry :vault-id="item.vaultId" @delete="emit('delete')" />
	</main>
	<EntryForm
		v-else-if="editing"
		v-model:busy="busy"
		:item="item"
		type="bookmark"
		:place="item"
		@saved="emit('saved', $event)"
		@cancel="editing = false"
	/>
	<template v-else>
		<main
			class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3.5 wrap-anywhere"
		>
			<div class="flex flex-col gap-1.5">
				<h2 class="text-xl font-semibold tracking-tight">
					{{ item.title }}
				</h2>
				<span class="text-muted text-[13px]">
					{{ shortUrl(item.url) }}
				</span>
			</div>
			<p
				v-if="item.note"
				class="text-[15px] leading-relaxed whitespace-pre-wrap"
			>
				{{ item.note }}
			</p>
			<dl
				class="border-line grid grid-cols-[90px_minmax(0,1fr)] items-baseline gap-3 border-t pt-4"
			>
				<dt class="text-muted text-[13px]">{{ t('entry.folder') }}</dt>
				<dd>{{ folder }}</dd>
				<template v-if="tagsOf(item, tags).length > 0">
					<dt class="text-muted text-[13px]">
						{{ t('tags.title') }}
					</dt>
					<dd class="flex min-w-0 flex-wrap gap-1.5">
						<TagChip
							v-for="{ id, name, color } in tagsOf(item, tags)"
							:key="id"
							:name="name"
							:color="color"
						/>
					</dd>
				</template>
				<dt class="text-muted text-[13px]">{{ t('entry.savedOn') }}</dt>
				<dd>{{ longDate(item.createdAt, locale) }}</dd>
			</dl>
		</main>
		<footer class="border-line flex shrink-0 gap-2 border-t p-2.5">
			<Button
				class="flex-1"
				:leading-icon="ExternalLink"
				@click="emit('open')"
			>
				{{ t('entry.open') }}
			</Button>
			<Button
				class="flex-1"
				variant="soft"
				@click="
					copyText(
						item.url,
						t('entry.linkCopied'),
						t('entry.copyFailed')
					)
				"
			>
				{{ t('entry.copyLink') }}
			</Button>
		</footer>
	</template>
</template>
