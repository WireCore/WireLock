<script lang="ts" setup>
	import {
		computed,
		nextTick,
		onMounted,
		reactive,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Field, Input, Textarea } from '@wirecore/wirelayer-vue';
	import { randomId } from '@wirelock/core';
	import OtherValue from '@@/components/OtherValue.vue';
	import PlaceFields from '@@/components/PlaceFields.vue';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import TagField from '@@/components/TagField.vue';
	import { useItems } from '@@/composables/useItems';
	import { usePlace } from '@@/composables/usePlace';
	import { ChangedError } from '@@/utils/changes';
	import { normalizeUrl, shortUrl, tagsOf } from '@@/utils/items';
	import { vFocus } from '@@/utils/focus';
	import { tagKey, uniqueNames, withColors } from '@@/utils/tags';
	import type { Bookmark, Place, ReadableItem, Note } from '@@/types/items';

	const props = defineProps<{
		item?: Bookmark | Note;
		type: 'bookmark' | 'note';
		preset?: { title: string; url: string };
		// Where a new entry goes, or the one of `item`
		place: Place;
		// Without the bars of the popup: the full page brings its own padding
		bare?: boolean;
		// In a dialog, which places the focus itself
		noFocus?: boolean;
		// Saves the preset at once. The form stays if that fails.
		submitNow?: boolean;
	}>();
	const emit = defineEmits<{ saved: [item: ReadableItem]; cancel: [] }>();

	const { t } = useI18n();
	const { tags, vaults, writable, load, save } = useItems();
	onMounted(() => {
		// Reads them itself
		if (props.submitNow) return void submit();
		load().catch((error: unknown) => {
			// eslint-disable-next-line no-console -- submitting reads again if there is no vault yet
			console.error('[WireLock]', error);
		});
	});

	// Stays the same when saving is tried again
	const id = props.item?.id ?? randomId();
	const bookmark = props.item?.type === 'bookmark' ? props.item : undefined;
	const title = ref(props.item?.title ?? props.preset?.title ?? '');
	const url = ref(bookmark?.url ?? props.preset?.url ?? '');
	const content = ref(props.item?.type === 'note' ? props.item.content : '');
	const note = ref(bookmark?.note ?? '');
	const {
		place: target,
		start: startPlace,
		changed: moved,
		begin,
		chosen,
		refused,
		vaultName,
	} = usePlace();
	begin(id, props.place);

	// The tags are names here: they stay when the vault changes
	const shownTags = props.item ? tagsOf(props.item, tags.value) : [];
	const tagNames = ref(
		uniqueNames(
			shownTags.map(({ name }) => name),
			shownTags
		)
	);
	const keysOf = (names: string[]) => names.map(tagKey).sort().join('\n');
	const startTags = keysOf(tagNames.value);
	const tagsChanged = computed(() => keysOf(tagNames.value) !== startTags);
	// Shown ones which were taken away: typed again, they count as added
	const shownKeys = new Set(tagNames.value.map(tagKey));
	const takenAway = new Set<string>();
	watch(tagNames, (names) => {
		const keys = new Set(names.map(tagKey));
		for (const key of shownKeys) if (!keys.has(key)) takenAway.add(key);
	});
	const inVault = (vaultId: string) =>
		tags.value.filter((tag) => tag.vaultId === vaultId);
	const colors = new Map(
		shownTags.map(({ name, color }) => [tagKey(name), color])
	);
	watch(
		() => target.value.vaultId,
		(_, before) => {
			for (const { name, color } of inVault(before))
				colors.set(tagKey(name), color);
		}
	);

	const start = reactive({
		title: title.value,
		url: url.value,
		content: content.value,
		note: note.value,
	});
	// The entry which `start` stands for
	let known = props.item;
	// What the same fields have become elsewhere
	const others = ref<Partial<typeof start>>({});
	// True while there is input which leaving the form would lose
	const dirty = defineModel<boolean>('dirty', { default: false });
	watch(
		() =>
			title.value !== start.title ||
			url.value !== start.url ||
			content.value !== start.content ||
			note.value !== start.note ||
			tagsChanged.value ||
			moved.value,
		(value) => (dirty.value = value)
	);

	// To copy where it cannot be saved any more
	const typed = computed(() =>
		[
			...[title.value, url.value, content.value, note.value],
			tagNames.value.join(', '),
		]
			.filter(Boolean)
			.join('\n\n')
	);

	const invalid = ref('');
	const placeFields = useTemplateRef<{ focusVault: () => void }>(
		'placeFields'
	);
	const failed = shallowRef<unknown>(null);
	// The views block their way out while this is true
	const busy = defineModel<boolean>('busy', { default: false });

	// What was not changed goes back as it came
	function entry(): Bookmark | Note | null {
		const base = {
			id,
			...chosen(),
			tags: props.item?.tags,
			createdAt: props.item?.createdAt ?? Date.now(),
		};
		if (props.type === 'note') {
			const before = known?.type === 'note' ? known : undefined;
			const text =
				before && content.value === start.content
					? before.content
					: content.value.trim();
			const own =
				before && title.value === start.title
					? before.title
					: title.value.trim() || undefined;
			if (!text && !own) {
				invalid.value = 'entry.emptyNote';
				return null;
			}
			return { ...base, type: 'note', title: own, content: text };
		}
		const before = known?.type === 'bookmark' ? known : undefined;
		const href =
			before && url.value === start.url
				? before.url
				: normalizeUrl(url.value);
		if (!href) {
			invalid.value = 'entry.badAddress';
			return null;
		}
		return {
			...base,
			type: 'bookmark',
			title:
				before && title.value === start.title
					? before.title
					: title.value.trim() || shortUrl(href),
			url: href,
			note:
				before && note.value === start.note
					? before.note
					: note.value.trim() || undefined,
		};
	}

	// Only what was changed here: another window may have changed the entry too,
	// or deleted a tag which still shows here
	function tagChanges(vaultId: string) {
		const now = new Map(tags.value.map((tag) => [tag.id, tag.name]));
		const names = new Set(tagNames.value.map(tagKey));
		// It becomes a copy, which has none yet
		const isLost =
			known && !vaults.value.some(({ id }) => id === known?.vaultId);
		const isAdded = (key: string) =>
			isLost || !shownKeys.has(key) || takenAway.has(key);
		return {
			added: withColors(
				tagNames.value.filter((name) => isAdded(tagKey(name))),
				inVault(vaultId),
				colors
			),
			// By the name which they have now
			removed: shownTags
				.filter(({ name }) => !names.has(tagKey(name)))
				.map(({ id, name }) => now.get(id) ?? name),
		};
	}

	async function submit() {
		if (busy.value) return;
		invalid.value = '';
		failed.value = null;
		others.value = {};
		busy.value = true;
		try {
			// The first load has failed or is not done
			if (writable.value.length === 0) {
				await load();
				// The vault field has only just appeared: seen before saving
				if (writable.value.length > 1) {
					await nextTick();
					return placeFields.value?.focusVault();
				}
			}
			const item = entry();
			if (!item) return;
			const { added, removed } = tagChanges(item.vaultId);
			// The list may have shown a move by now, and the form with it
			const before = known && { ...known, ...startPlace.value };
			emit('saved', await save(item, added, removed, before));
		} catch (error) {
			if (error instanceof ChangedError && known) {
				const { theirs } = error;
				Object.assign(start, theirs);
				known = { ...known, ...theirs };
				others.value = theirs;
				return;
			}
			failed.value = await refused(error);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<!-- `autocomplete`: without it the browser keeps a typed note on the disk. For the
		other fields it is a precaution -->
	<form
		class="flex min-h-0 flex-1 flex-col"
		autocomplete="off"
		@submit.prevent="submit"
	>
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
						spellcheck="false"
					/>
				</Field>
				<OtherValue
					v-if="others.title !== undefined"
					:value="others.title"
					@take="((title = start.title), (others.title = undefined))"
				/>
				<Field
					:label="t('entry.address')"
					:error="invalid ? t(invalid) : undefined"
				>
					<Input
						v-model="url"
						autocomplete="off"
						spellcheck="false"
					/>
				</Field>
				<OtherValue
					v-if="others.url !== undefined"
					:value="others.url"
					@take="((url = start.url), (others.url = undefined))"
				/>
			</template>
			<template v-else>
				<Field :label="t('entry.title')">
					<Input
						v-model="title"
						autocomplete="off"
						spellcheck="false"
					/>
				</Field>
				<OtherValue
					v-if="others.title !== undefined"
					:value="others.title"
					@take="((title = start.title), (others.title = undefined))"
				/>
				<Field
					:label="t('entry.note')"
					:error="invalid ? t(invalid) : undefined"
				>
					<Textarea
						v-model="content"
						v-focus="!noFocus"
						data-autofocus
						autocomplete="off"
						spellcheck="false"
						:rows="bare ? 8 : 12"
					/>
				</Field>
				<OtherValue
					v-if="others.content !== undefined"
					:value="others.content"
					@take="
						((content = start.content),
						(others.content = undefined))
					"
				/>
			</template>
			<PlaceFields
				ref="placeFields"
				v-model="target"
				:folder-label="t('entry.folder')"
				:item="item"
			/>
			<TagField v-model="tagNames" :vault-id="target.vaultId" />
			<Field v-if="type === 'bookmark'" :label="t('entry.note')">
				<Textarea
					v-model="note"
					autocomplete="off"
					spellcheck="false"
					:rows="3"
				/>
			</Field>
			<OtherValue
				v-if="others.note !== undefined"
				:value="others.note"
				@take="((note = start.note), (others.note = undefined))"
			/>
			<StorageAlert
				v-if="failed"
				:error="failed"
				:dirty="dirty"
				:vault="vaultName"
				entry
				:entry-id="item?.id"
				:typed="typed"
			/>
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
