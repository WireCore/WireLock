<script lang="ts" setup>
	import { computed, inject, nextTick, useTemplateRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ExternalLink } from '@lucide/vue';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import EntryForm from '@@/components/EntryForm.vue';
	import TagChip from '@@/components/TagChip.vue';
	import UnreadableEntry from '@@/components/UnreadableEntry.vue';
	import { useItems } from '@@/composables/useItems';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { copyText } from '@@/utils/clipboard';
	import { longDate, shortUrl, tagsOf, titleOf } from '@@/utils/items';
	import { ITEM } from '@@/utils/records';
	import type {
		Bookmark,
		ReadableItem,
		Note,
		Unreadable,
	} from '@@/types/items';

	const props = defineProps<{
		item: Bookmark | Note | Unreadable;
		// Empty where there is only one
		vault: string;
		folder: string;
	}>();
	const editing = defineModel<boolean>('editing', { required: true });
	const busy = defineModel<boolean>('busy', { required: true });
	const dirty = defineModel<boolean>('dirty', { required: true });
	const emit = defineEmits<{
		open: [url: string];
		move: [];
		delete: [];
		saved: [item: ReadableItem];
	}>();

	const { t, locale } = useI18n();
	const { tags, mayIn } = useItems();
	const canWrite = computed(() => mayIn(props.item.vaultId));
	const { conflicts } = useSyncNotice();
	const toPage = inject<((view: 'conflicts') => void) | null>('toPage', null);

	// Where editing started
	const root = useTemplateRef<HTMLElement>('root');
	watch(editing, async (value) => {
		if (value) return;
		await nextTick();
		root.value?.querySelector<HTMLElement>('[data-edit]')?.focus();
	});

	// Read again successfully: the buttons of the unreadable view are gone
	watch(
		() => props.item.type,
		async () => {
			await nextTick();
			if (document.activeElement === document.body)
				root.value?.querySelector<HTMLElement>('[data-edit]')?.focus();
		}
	);

	const copyLink = (url: string) =>
		copyText(url, t('entry.linkCopied'), t('entry.copyFailed'));
</script>

<template>
	<div ref="root" class="flex flex-col gap-5 wrap-anywhere">
		<Alert
			v-if="!editing && conflicts.has(ITEM + item.id)"
			status="warn"
			:title="t('conflict.heading')"
		>
			<div class="flex flex-col items-start gap-2">
				{{ t('conflict.here') }}
				<Button variant="link" @click="toPage?.('conflicts')">
					{{ t('conflict.solve') }}
				</Button>
			</div>
		</Alert>
		<template v-if="item.type === 'unreadable'">
			<h2 class="text-xl font-semibold tracking-tight">
				{{ t('unreadable.title') }}
			</h2>
			<UnreadableEntry
				:vault-id="item.vaultId"
				@delete="emit('delete')"
			/>
		</template>
		<template v-else-if="editing">
			<h2 class="text-xl font-semibold tracking-tight">
				{{ t('entry.editEntry') }}
			</h2>
			<EntryForm
				:key="item.id"
				v-model:busy="busy"
				v-model:dirty="dirty"
				:item="item"
				:type="item.type"
				:place="item"
				bare
				@saved="emit('saved', $event)"
				@cancel="editing = false"
			/>
		</template>
		<template v-else>
			<div class="flex flex-col gap-1.5">
				<h2 class="text-xl leading-tight font-semibold tracking-tight">
					{{ titleOf(item) }}
				</h2>
				<span
					v-if="item.type === 'bookmark'"
					class="text-muted font-mono text-[13px]"
				>
					{{ shortUrl(item.url) }}
				</span>
			</div>
			<div class="flex flex-wrap gap-2">
				<template v-if="item.type === 'bookmark'">
					<Button
						:leading-icon="ExternalLink"
						@click="emit('open', item.url)"
					>
						{{ t('entry.open') }}
					</Button>
					<Button variant="soft" @click="copyLink(item.url)">
						{{ t('entry.copyLink') }}
					</Button>
				</template>
				<Button
					v-if="canWrite"
					variant="outline"
					data-edit
					@click="editing = true"
				>
					{{ t('entry.edit') }}
				</Button>
			</div>
			<p
				v-if="item.type === 'note' ? item.content : item.note"
				class="text-[15px] leading-relaxed whitespace-pre-wrap"
			>
				{{ item.type === 'note' ? item.content : item.note }}
			</p>
			<dl
				class="border-line grid grid-cols-[104px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-3 border-t pt-5"
			>
				<template v-if="vault">
					<dt class="text-muted text-[13px]">
						{{ t('vault.vault') }}
					</dt>
					<dd>{{ vault }}</dd>
				</template>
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
			<div
				v-if="canWrite"
				class="border-line flex flex-wrap gap-2 border-t pt-4"
			>
				<Button variant="soft" size="sm" @click="emit('move')">
					{{ t('page.move') }}
				</Button>
				<Button
					variant="text"
					color="danger"
					size="sm"
					@click="emit('delete')"
				>
					{{ t('entry.delete') }}
				</Button>
			</div>
		</template>
	</div>
</template>
