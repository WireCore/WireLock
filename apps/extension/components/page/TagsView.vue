<script lang="ts" setup>
	import { computed, nextTick, ref, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Pencil, Trash2 } from '@lucide/vue';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		IconButton,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import TagForm from '@@/components/TagForm.vue';
	import { useItems } from '@@/composables/useItems';
	import { readable, tagsOf } from '@@/utils/items';
	import { TAG_COLORS, tagCss } from '@@/utils/tags';
	import type { Item, Tag } from '@@/types/items';

	const { t } = useI18n();
	const { items, trash, tags, vaults, writable, load, removeTag, mayIn } =
		useItems();

	// Where a new one goes; a vault which is gone is the first one
	const chosen = ref('');
	const vaultId = computed({
		get: () =>
			(
				writable.value.find((v) => v.id === chosen.value) ??
				writable.value[0]
			)?.id ?? '',
		set: (id: string) => (chosen.value = id),
	});

	function count(list: Item[]) {
		const all = new Map<string, number>();
		for (const item of readable(list))
			for (const { id } of tagsOf(item, tags.value))
				all.set(id, (all.get(id) ?? 0) + 1);
		return all;
	}
	const counts = computed(() => count(items.value));
	const trashed = computed(() => count(trash.value));
	const groups = computed(() =>
		vaults.value
			.map((vault) => ({
				vault,
				rows: tags.value
					.filter((tag) => tag.vaultId === vault.id)
					.sort((a, b) => a.name.localeCompare(b.name))
					.map((tag) => ({ tag, n: counts.value.get(tag.id) ?? 0 })),
			}))
			.filter(({ rows }) => rows.length > 0)
	);

	const colorName = (color: string) =>
		TAG_COLORS.some(({ name }) => name === color)
			? t(`tagColor.${color}`)
			: t('tags.neutral');

	const editOpen = ref(false);
	const edited = ref<Tag>();
	function edit(tag: Tag) {
		edited.value = tag;
		editOpen.value = true;
	}

	const removeOpen = ref(false);
	const removed = ref<Tag>();
	const failed = ref(false);
	const busy = ref(false);
	function askRemove(tag: Tag) {
		removed.value = tag;
		failed.value = false;
		removeOpen.value = true;
	}
	const root = useTemplateRef<HTMLElement>('root');
	async function submitRemove() {
		if (busy.value || !removed.value) return;
		const { id } = removed.value;
		const buttons = () => [
			...(root.value?.querySelectorAll<HTMLElement>('[data-remove]') ??
				[]),
		];
		const index = buttons().findIndex((b) => b.dataset.remove === id);
		failed.value = false;
		busy.value = true;
		try {
			await removeTag(id);
			removeOpen.value = false;
			// The dialog returns the focus to a row which goes with this
			await load().catch(() => {});
			await nextTick();
			// Gone already in another window
			(
				(index < 0 ? undefined : buttons().at(index)) ??
				root.value?.querySelector<HTMLElement>('h1')
			)?.focus();
		} catch {
			failed.value = true;
		} finally {
			busy.value = false;
		}
	}
	const removing = computed(() => {
		const name = removed.value?.name ?? '';
		const id = removed.value?.id ?? '';
		const inTrash = trashed.value.get(id) ?? 0;
		const n = (counts.value.get(id) ?? 0) + inTrash;
		return {
			title: t('tags.removeTitle', { name }),
			text: [
				t('tags.removeText', { name, n }, n),
				inTrash && t('tags.removeTrash', { n: inTrash }),
				t('delete.final'),
			]
				.filter(Boolean)
				.join(' '),
		};
	});
</script>

<template>
	<section
		ref="root"
		:aria-label="t('tags.title')"
		class="mx-auto flex w-full max-w-[760px] flex-col gap-7 px-8 py-10 max-[760px]:px-4"
	>
		<div class="flex flex-col gap-1.5">
			<h1
				tabindex="-1"
				class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
			>
				{{ t('tags.title') }}
			</h1>
			<p class="text-muted max-w-[620px] text-[15px] text-pretty">
				{{ t('tags.text') }}
			</p>
		</div>

		<div class="border-line flex flex-col gap-4 border-t pt-7">
			<h2 class="text-lg font-semibold tracking-tight">
				{{ t('tags.create') }}
			</h2>
			<TagForm :vault-id="vaultId" layout="row">
				<Field
					v-if="writable.length > 1"
					:label="t('vault.vault')"
					class="w-full max-w-[200px]"
				>
					<NativeSelect
						v-model="vaultId"
						:items="
							writable.map((v) => ({
								value: v.id,
								label: v.name,
							}))
						"
					/>
				</Field>
			</TagForm>
		</div>

		<p
			v-if="groups.length === 0"
			class="text-muted border-line border-t py-12 text-center"
		>
			{{ t('tags.none') }}
		</p>
		<div v-for="{ vault, rows } in groups" :key="vault.id">
			<h2
				v-if="vaults.length > 1"
				class="text-muted pb-2 text-[13px] font-semibold wrap-anywhere"
			>
				{{ vault.name }}
			</h2>
			<ul>
				<li
					v-for="{ tag, n } in rows"
					:key="tag.id"
					class="border-line flex min-h-[52px] items-center gap-3 border-t"
				>
					<span
						v-if="!mayIn(tag.vaultId)"
						class="mx-2 size-4 shrink-0 rounded-full"
						:style="{ background: tagCss(tag.color) }"
						aria-hidden="true"
					/>
					<button
						v-else
						type="button"
						:aria-label="
							t('tags.changeColor', {
								name: tag.name,
								color: colorName(tag.color),
							})
						"
						class="border-line-2 focus-visible:outline-fg flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border focus-visible:outline-2 focus-visible:outline-offset-2"
						@click="edit(tag)"
					>
						<span
							class="size-4 rounded-full"
							:style="{ background: tagCss(tag.color) }"
							aria-hidden="true"
						/>
					</button>
					<span class="min-w-0 flex-1 font-semibold wrap-anywhere">
						{{ tag.name }}
					</span>
					<span class="text-muted shrink-0 text-[13px]">
						{{ t('tags.count', { n }, n) }}
					</span>
					<div class="flex shrink-0">
						<IconButton
							v-if="mayIn(tag.vaultId)"
							:icon="Pencil"
							:label="t('tags.rename', { name: tag.name })"
							variant="text"
							size="sm"
							@click="edit(tag)"
						/>
						<IconButton
							v-if="mayIn(tag.vaultId, 'manage')"
							:icon="Trash2"
							:label="t('tags.remove', { name: tag.name })"
							variant="text"
							size="sm"
							:data-remove="tag.id"
							@click="askRemove(tag)"
						/>
					</div>
				</li>
			</ul>
		</div>

		<Dialog
			v-model:open="editOpen"
			:close-on-escape="!busy"
			:close-on-interact-outside="false"
		>
			<DialogContent
				v-if="edited"
				:title="t('tags.edit', { name: edited.name })"
				:close-label="t('common.close')"
				:closable="!busy"
				size="sm"
				class="wrap-anywhere"
			>
				<TagForm
					v-model:busy="busy"
					:vault-id="edited.vaultId"
					:tag="edited"
					layout="dialog"
					@saved="editOpen = false"
					@cancel="editOpen = false"
				/>
			</DialogContent>
		</Dialog>
		<Dialog
			v-model:open="removeOpen"
			role="alertdialog"
			:close-on-escape="!busy"
			:close-on-interact-outside="false"
		>
			<DialogContent
				:title="removing.title"
				:description="removing.text"
				:close-label="t('common.close')"
				:closable="!busy"
				size="sm"
				class="wrap-anywhere"
			>
				<Alert v-if="failed" status="danger">
					{{ t('delete.failed') }}
				</Alert>
				<template #footer>
					<Button
						variant="text"
						:disabled="busy"
						@click="removeOpen = false"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button
						variant="danger"
						:loading="busy"
						@click="submitRemove"
					>
						{{ t('entry.delete') }}
					</Button>
				</template>
			</DialogContent>
		</Dialog>
	</section>
</template>
