<script lang="ts" setup>
	import { computed, nextTick, ref, useId, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button, Checkbox } from '@wirecore/wirelayer-vue';
	import EntryTile from '@@/components/EntryTile.vue';
	import {
		useExposed,
		type ExposedEntry,
		type ExposedVault,
	} from '@@/composables/useExposed';
	import { useRowLimit } from '@@/composables/useRowLimit';
	import { longDate, shortUrl, titleOf } from '@@/utils/items';
	import { report } from '@@/utils/report';

	// The entries of one vault. Whoever is gone is not named: only the log would know it,
	// and that is what the server says.
	const props = defineProps<{ vault: ExposedVault }>();
	const emit = defineEmits<{
		show: [item: ExposedEntry['item']];
		clear: [];
	}>();

	const { t, locale } = useI18n();
	const { tick } = useExposed();
	const id = useId();
	const { limit, more } = useRowLimit([]);
	const list = useTemplateRef<HTMLElement>('list');
	async function showMore() {
		const first = limit.value;
		more();
		await nextTick();
		list.value?.children.item(first)?.querySelector('button')?.focus();
	}

	const rows = computed(() =>
		props.vault.entries
			.slice(0, limit.value)
			.map(({ item, isTrashed, state, editedAt }) => ({
				...{ item, state, isTrashed, title: titleOf(item) },
				about: [
					item.type === 'bookmark' && shortUrl(item.url),
					editedAt !== undefined &&
						t('exit.edited', {
							date: longDate(editedAt, locale.value),
						}),
					isTrashed && t('exit.trashed'),
				]
					.filter(Boolean)
					.join(', '),
			}))
	);

	const failed = ref(false);
	async function mark(entry: string, isDone: boolean) {
		failed.value = false;
		try {
			await tick(props.vault.id, entry, isDone);
		} catch (error) {
			report(error);
			failed.value = true;
		}
	}
</script>

<template>
	<section :aria-labelledby="id" class="flex flex-col gap-3">
		<div class="flex flex-wrap items-start gap-3">
			<div class="flex min-w-60 flex-1 flex-col gap-1">
				<h2
					:id="id"
					class="text-lg font-semibold tracking-tight wrap-anywhere"
				>
					{{ vault.name }}
				</h2>
				<p class="text-muted text-[13px]">
					{{
						vault.at === undefined
							? t('exit.lost')
							: t('exit.lostOn', {
									date: longDate(vault.at, locale),
								})
					}}
				</p>
				<p role="status" class="text-[13px] font-semibold">
					{{ t('exit.open', { n: vault.open }, vault.open) }}
				</p>
			</div>
			<Button variant="outline" size="sm" @click="emit('clear')">
				{{ t('exit.clear') }}
			</Button>
		</div>
		<Alert v-if="failed" status="danger">
			{{ t('settings.failed') }}
		</Alert>
		<Alert v-if="vault.closed > 0" status="warn">
			{{ t('exit.closed', { n: vault.closed }, vault.closed) }}
		</Alert>
		<ul v-if="rows.length > 0" ref="list">
			<li
				v-for="{ item, title, about, state, isTrashed } in rows"
				:key="item.id"
				class="border-line flex flex-wrap items-center gap-x-3 gap-y-1 border-b py-2"
			>
				<div class="flex min-w-48 flex-1 items-center gap-2.5">
					<EntryTile :item="item" />
					<span class="flex min-w-0 flex-1 flex-col">
						<span class="truncate font-semibold">{{ title }}</span>
						<span class="text-muted text-xs wrap-anywhere">
							{{ about }}
						</span>
					</span>
				</div>
				<div class="ml-auto flex flex-wrap items-center gap-3">
					<Button
						v-if="!isTrashed"
						variant="text"
						size="sm"
						:aria-label="t('exit.showOf', { title })"
						@click="emit('show', item)"
					>
						{{ t('exit.show') }}
					</Button>
					<span
						v-if="state === 'here'"
						class="text-muted text-[13px]"
					>
						{{ t('exit.here') }}
					</span>
					<Checkbox
						v-else
						:checked="state === 'done'"
						@update:checked="mark(item.id, $event === true)"
					>
						{{ t('exit.done') }}
						<span class="sr-only">: {{ title }}</span>
					</Checkbox>
				</div>
			</li>
		</ul>
		<Button
			v-if="vault.entries.length > limit"
			variant="soft"
			size="sm"
			class="self-start"
			@click="showMore"
		>
			{{ t('search.more', { n: vault.entries.length - limit }) }}
		</Button>
	</section>
</template>
