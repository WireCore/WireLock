<script lang="ts" setup>
	import { computed, onMounted, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Field,
		Input,
		NativeSelect,
		Textarea,
	} from '@wirecore/wirelayer-vue';
	import { randomId } from '@wirelock/core';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import { useItems } from '@@/composables/useItems';
	import {
		readable,
		folderOptions,
		normalizeUrl,
		shortUrl,
	} from '@@/utils/items';
	import { vFocus } from '@@/utils/focus';
	import type { Bookmark, ReadableItem, Note } from '@@/types/items';

	const props = defineProps<{
		item?: Bookmark | Note;
		type: 'bookmark' | 'note';
		preset?: { title: string; url: string };
		parentId: string | null;
		// Without the bars of the popup: the full page brings its own padding
		bare?: boolean;
		// In a dialog, which places the focus itself
		noFocus?: boolean;
	}>();
	const emit = defineEmits<{ saved: [item: ReadableItem]; cancel: [] }>();

	const { t } = useI18n();
	const { items: stored, vaults, load, save } = useItems();
	const items = computed(() => readable(stored.value));
	onMounted(() =>
		load().catch((error: unknown) => {
			// eslint-disable-next-line no-console -- submitting reads again if there is no vault yet
			console.error('[WireLock]', error);
		})
	);

	// Stays the same when saving is tried again
	const id = props.item?.id ?? randomId();
	const bookmark = props.item?.type === 'bookmark' ? props.item : undefined;
	const title = ref(props.item?.title ?? props.preset?.title ?? '');
	const url = ref(bookmark?.url ?? props.preset?.url ?? '');
	const content = ref(props.item?.type === 'note' ? props.item.content : '');
	const note = ref(bookmark?.note ?? '');
	const chosen = ref(props.item ? props.item.parentId : props.parentId);

	const folders = computed(() => [
		{ value: '', label: t('entry.noFolder') },
		...folderOptions(items.value),
	]);
	// A folder which is gone shows as none
	const folder = computed({
		get: () =>
			folders.value.some((f) => f.value === chosen.value)
				? chosen.value!
				: '',
		set: (value: string) => (chosen.value = value || null),
	});

	const start = {
		title: title.value,
		url: url.value,
		content: content.value,
		note: note.value,
		folder: chosen.value,
	};
	// True while there is input which leaving the form would lose
	const dirty = defineModel<boolean>('dirty', { default: false });
	watch(
		() =>
			title.value !== start.title ||
			url.value !== start.url ||
			content.value !== start.content ||
			note.value !== start.note ||
			chosen.value !== start.folder,
		(value) => (dirty.value = value)
	);

	const invalid = ref('');
	const failed = shallowRef<unknown>(null);
	// The views block their way out while this is true
	const busy = defineModel<boolean>('busy', { default: false });

	function entry(): Bookmark | Note | null {
		// Not touched here: a move made meanwhile stays
		const now = items.value.find((i) => i.id === id);
		const base = {
			id,
			vaultId: props.item?.vaultId ?? vaults.value[0]?.id ?? '',
			parentId:
				now && chosen.value === start.folder
					? now.parentId
					: chosen.value,
			createdAt: props.item?.createdAt ?? Date.now(),
		};
		if (props.type === 'note') {
			const text = content.value.trim();
			const own = title.value.trim() || undefined;
			if (!text && !own) {
				invalid.value = 'entry.emptyNote';
				return null;
			}
			return { ...base, type: 'note', title: own, content: text };
		}
		const href = normalizeUrl(url.value);
		if (!href) {
			invalid.value = 'entry.badAddress';
			return null;
		}
		return {
			...base,
			type: 'bookmark',
			title: title.value.trim() || shortUrl(href),
			url: href,
			note: note.value.trim() || undefined,
		};
	}

	async function submit() {
		if (busy.value) return;
		invalid.value = '';
		failed.value = null;
		busy.value = true;
		try {
			// The first load has failed or is not done
			if (vaults.value.length === 0) await load();
			const item = entry();
			if (item) emit('saved', await save(item));
		} catch (error) {
			failed.value = error;
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<form class="flex min-h-0 flex-1 flex-col" @submit.prevent="submit">
		<div
			class="flex min-h-0 flex-1 flex-col gap-3.5"
			:class="{ 'overflow-y-auto p-3.5': !bare }"
		>
			<template v-if="type === 'bookmark'">
				<Field :label="t('entry.title')">
					<Input
						v-model="title"
						v-focus="!noFocus"
						data-autofocus
						autocomplete="off"
					/>
				</Field>
				<Field
					:label="t('entry.address')"
					:error="invalid ? t(invalid) : undefined"
				>
					<Input v-model="url" autocomplete="off" />
				</Field>
			</template>
			<template v-else>
				<Field :label="t('entry.title')">
					<Input v-model="title" autocomplete="off" />
				</Field>
				<Field
					:label="t('entry.note')"
					:error="invalid ? t(invalid) : undefined"
				>
					<Textarea
						v-model="content"
						v-focus="!noFocus"
						data-autofocus
						:rows="bare ? 8 : 12"
					/>
				</Field>
			</template>
			<Field :label="t('entry.folder')">
				<NativeSelect v-model="folder" :items="folders" />
			</Field>
			<Field v-if="type === 'bookmark'" :label="t('entry.note')">
				<Textarea v-model="note" :rows="3" />
			</Field>
			<StorageAlert v-if="failed" :error="failed" :dirty="dirty" />
		</div>
		<div
			class="flex shrink-0 gap-2"
			:class="bare ? 'mt-4' : 'border-line border-t p-2.5'"
		>
			<Button type="submit" :class="{ 'flex-1': !bare }" :loading="busy">
				{{ t('common.save') }}
			</Button>
			<slot name="secondary" :content="content">
				<Button variant="text" :disabled="busy" @click="emit('cancel')">
					{{ t('common.cancel') }}
				</Button>
			</slot>
		</div>
	</form>
</template>
