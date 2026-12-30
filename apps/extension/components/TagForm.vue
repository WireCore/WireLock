<script lang="ts" setup>
	import { computed, nextTick, ref, shallowRef, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		ColorSwatchPicker,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import OtherValue from '@@/components/OtherValue.vue';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import TagChip from '@@/components/TagChip.vue';
	import { useItems } from '@@/composables/useItems';
	import { vFocus } from '@@/utils/focus';
	import { ChangedError } from '@@/utils/changes';
	import { StorageError } from '@@/utils/records';
	import {
		MAX_TAG_NAME,
		TAG_COLORS,
		rarestColor,
		tagCss,
	} from '@@/utils/tags';
	import type { NewTag, Tag } from '@@/types/items';

	const props = defineProps<{
		vaultId: string;
		// The one to change, else a new one
		tag?: Tag;
		// The name to start with
		name?: string;
		// In the popup with its bars, in a dialog, or in a row to add several
		layout: 'popup' | 'dialog' | 'row';
	}>();
	const emit = defineEmits<{ saved: [tag: Tag]; cancel: [] }>();
	const busy = defineModel<boolean>('busy', { default: false });

	const { t } = useI18n();
	const { tags, load, saveTag } = useItems();

	// What is not changed here follows what another window saves
	const typed = ref<string>();
	const picked = ref<string>();
	const stored = computed(
		() => tags.value.find((tag) => tag.id === props.tag?.id) ?? props.tag
	);
	// What was stored when a field was first changed here, and what it has
	// become elsewhere since
	const start: Partial<NewTag> = {};
	const others = ref<Partial<NewTag>>({});
	const name = computed({
		get: () => typed.value ?? stored.value?.name ?? props.name ?? '',
		set: (value: string) => {
			start.name ??= stored.value?.name;
			typed.value = value;
			exists.value = false;
		},
	});
	const color = computed(
		() =>
			picked.value ??
			stored.value?.color ??
			rarestColor(
				tags.value.filter((tag) => tag.vaultId === props.vaultId)
			)
	);
	const swatches = computed(() =>
		TAG_COLORS.map(({ name }) => ({
			value: tagCss(name),
			label: t(`tagColor.${name}`),
		}))
	);
	function pick(css: string | null) {
		start.color ??= stored.value?.color;
		picked.value = TAG_COLORS.find(
			({ name }) => tagCss(name) === css
		)?.name;
	}

	const exists = ref(false);
	const failed = shallowRef<unknown>(null);
	const form = useTemplateRef<HTMLFormElement>('form');

	async function submit() {
		if (busy.value || !name.value.trim()) return;
		exists.value = false;
		failed.value = null;
		others.value = {};
		busy.value = true;
		try {
			const tag = await saveTag(
				{
					id: props.tag?.id,
					vaultId: props.vaultId,
					name: name.value,
					color: color.value,
				},
				stored.value && {
					name: start.name ?? stored.value.name,
					color: start.color ?? stored.value.color,
				}
			);
			if (props.layout === 'row') {
				typed.value = picked.value = undefined;
				await nextTick();
				form.value?.querySelector('input')?.focus();
			}
			emit('saved', tag);
		} catch (error) {
			if (error instanceof StorageError && error.code === 'tagExists')
				exists.value = true;
			else if (error instanceof ChangedError) {
				Object.assign(start, error.theirs);
				others.value = error.theirs;
			} else {
				failed.value = error;
				// This page may not know yet that the vault is gone
				if (error instanceof StorageError && error.code === 'noVault')
					await load().catch(() => {});
			}
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<form
		ref="form"
		:class="
			layout === 'row'
				? 'flex flex-wrap items-end gap-x-6 gap-y-5'
				: 'flex min-h-0 flex-1 flex-col'
		"
		@submit.prevent="submit"
	>
		<div
			:class="
				layout === 'row'
					? 'contents'
					: [
							'flex min-h-0 flex-1 flex-col gap-4',
							layout === 'popup' && 'overflow-y-auto p-3.5',
						]
			"
		>
			<Field
				:label="t('folder.name')"
				:error="exists ? t('tags.exists') : undefined"
				:class="{
					'max-w-[280px] min-w-[180px] flex-1': layout === 'row',
				}"
			>
				<Input
					v-model="name"
					v-focus="layout === 'popup'"
					data-autofocus
					autocomplete="off"
					spellcheck="false"
					:maxlength="MAX_TAG_NAME"
				/>
			</Field>
			<OtherValue
				v-if="others.name !== undefined"
				:value="others.name"
				@take="((typed = others.name), (others.name = undefined))"
			/>
			<slot />
			<ColorSwatchPicker
				:items="swatches"
				:model-value="tagCss(color)"
				:label="t('tags.color')"
				:classes="{ items: 'grid w-fit grid-cols-5 gap-3 p-1' }"
				@update:model-value="pick"
			/>
			<OtherValue
				v-if="others.color !== undefined"
				:value="others.color"
				@take="((picked = others.color), (others.color = undefined))"
			>
				<TagChip :name="name.trim()" :color="others.color" />
			</OtherValue>
			<div class="flex min-w-0 flex-col items-start gap-1.5">
				<span class="text-[13px] font-medium">
					{{ t('tags.preview') }}
				</span>
				<TagChip :name="name.trim() || t('tags.new')" :color="color" />
			</div>
			<p v-if="layout === 'popup'" class="text-muted text-[13px]">
				{{ t('tags.private') }}
			</p>
			<StorageAlert
				v-if="failed"
				class="w-full"
				:error="failed"
				:dirty="true"
				tag
			/>
		</div>
		<div
			class="flex shrink-0 gap-2"
			:class="{
				'border-line border-t p-2.5': layout === 'popup',
				'mt-4 flex-row-reverse': layout === 'dialog',
			}"
		>
			<Button
				type="submit"
				:class="{ 'flex-1': layout === 'popup' }"
				:loading="busy"
				:disabled="!name.trim()"
			>
				{{ t(tag ? 'common.save' : 'tags.create') }}
			</Button>
			<Button
				v-if="layout !== 'row'"
				variant="text"
				:disabled="busy"
				@click="emit('cancel')"
			>
				{{ t('common.cancel') }}
			</Button>
		</div>
	</form>
</template>
