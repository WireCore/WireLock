<script lang="ts" setup>
	import {
		computed,
		inject,
		nextTick,
		ref,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Plus } from '@lucide/vue';
	import { Button, Field, TagsInput } from '@wirecore/wirelayer-vue';
	import { useItems } from '@@/composables/useItems';
	import { MAX_TAG_NAME, uniqueNames } from '@@/utils/tags';
	import type { Tag } from '@@/types/items';

	const props = defineProps<{ vaultId: string }>();
	// All names, also one which is typed but not confirmed
	const names = defineModel<string[]>({ required: true });

	const { t } = useI18n();
	const { tags } = useItems();
	const known = computed(() =>
		tags.value.filter((tag) => tag.vaultId === props.vaultId)
	);
	const suggestions = computed(() =>
		uniqueNames(
			known.value.map(({ name }) => name),
			known.value
		).sort((a, b) => a.localeCompare(b))
	);

	const chips = ref(uniqueNames(names.value, known.value));
	const typed = ref('');
	const root = useTemplateRef<HTMLElement>('root');
	watch(
		[chips, typed],
		() =>
			(names.value = uniqueNames(
				[...chips.value, typed.value],
				known.value
			))
	);
	const setChips = (value: string[]) =>
		(chips.value = uniqueNames(value, known.value));

	// The list can be longer than what the form shows of it
	async function revealOption() {
		await nextTick();
		root.value
			?.querySelector('[role="option"][data-highlighted]')
			?.scrollIntoView({ block: 'nearest' });
	}

	// The popup has a view of its own for a new tag with a colour
	const createTag = inject<
		((vaultId: string, name: string) => Promise<Tag | undefined>) | null
	>('createTag', null);
	const create = useTemplateRef<{ $el: HTMLElement }>('create');
	// TagsInput can be emptied only by a new one
	const inputKey = ref(0);
	async function openCreate() {
		const tag = await createTag?.(props.vaultId, typed.value.trim());
		if (tag) {
			setChips([...chips.value, tag.name]);
			typed.value = '';
			inputKey.value++;
		}
		await nextTick();
		create.value?.$el.focus();
	}
</script>

<template>
	<div
		ref="root"
		class="flex flex-col items-start gap-1"
		@keydown="revealOption"
	>
		<Field :label="t('tags.title')" class="w-full">
			<TagsInput
				:key="inputKey"
				spellcheck="false"
				:model-value="chips"
				:suggestions="suggestions"
				:trigger="suggestions.length > 0"
				:maxlength="MAX_TAG_NAME"
				:classes="{
					control: 'relative pe-10',
					// Long names wrap, and the button keeps its corner
					preview: 'h-auto min-h-7',
					trigger: 'absolute end-1.5 bottom-1.5',
				}"
				@update:model-value="setChips"
				@filter-change="typed = $event"
			/>
		</Field>
		<Button
			v-if="createTag"
			ref="create"
			variant="text"
			size="sm"
			:leading-icon="Plus"
			@click="openCreate"
		>
			{{ t('tags.create') }}
		</Button>
	</div>
</template>
