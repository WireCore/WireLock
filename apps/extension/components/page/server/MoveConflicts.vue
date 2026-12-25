<script lang="ts" setup>
	// What the server has in another version than this device: the user decides,
	// one after the other, before the move goes on
	import { computed, nextTick, ref, shallowRef, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { useItems } from '@@/composables/useItems';
	import { useStorageMove } from '@@/composables/useStorageMove';
	import type { OpenMerge } from '@@/utils/afterSync';
	import { vFocus } from '@@/utils/focus';
	import { report } from '@@/utils/report';

	const props = defineProps<{ merges: OpenMerge[] }>();
	const emit = defineEmits<{ settled: []; cancel: []; later: [] }>();

	const { t } = useI18n();
	const { items, vaults } = useItems();
	const { settle, conflicts } = useStorageMove();

	const left = shallowRef(props.merges);
	const merge = computed(() => left.value.at(0));
	const failed = ref(false);
	const busy = ref(false);

	const FIELDS: Record<string, string> = {
		title: 'entry.title',
		name: 'entry.title',
		url: 'entry.address',
		note: 'entry.note',
		content: 'entry.note',
		color: 'tags.color',
		parentId: 'entry.folder',
		vault: 'vault.vault',
	};
	const valueOf = (name: string, value: unknown): string => {
		if (name === 'vault')
			return vaults.value.find(({ id }) => id === value)?.name ?? '';
		if (name !== 'parentId') return typeof value === 'string' ? value : '';
		const folder = items.value.find(({ id }) => id === value);
		return folder && 'name' in folder ? folder.name : t('entry.noFolder');
	};
	// The name first, then what is different
	const sides = computed(() => {
		const now = merge.value;
		if (!now) return [];
		return (['mine', 'theirs'] as const).map((side) => {
			const title = t(
				side === 'mine' ? 'serverMove.mine' : 'serverMove.theirs'
			);
			if (now.kind === 'vault') {
				// eslint-disable-next-line security/detect-object-injection -- one of two names
				const name = now[side];
				return {
					side,
					title,
					fields: [{ label: 'vault.vault', value: name ?? '' }],
					isClosed: name === null,
				};
			}
			// eslint-disable-next-line security/detect-object-injection -- one of two names
			const entry = now[side];
			const content = new Map<string, unknown>(
				Object.entries(entry?.content ?? {})
			);
			content.set('vault', entry?.v);
			const names = new Set([
				content.has('name') ? 'name' : 'title',
				...(now.conflicts ?? []),
			]);
			return {
				side,
				title,
				fields: [...names]
					.filter((name) => name in FIELDS)
					.map((name) => ({
						// eslint-disable-next-line security/detect-object-injection -- filtered above
						label: FIELDS[name],
						value: valueOf(name, content.get(name)),
					})),
				isClosed: !entry,
			};
		});
	});

	const root = useTemplateRef<HTMLElement>('root');
	async function choose(side: 'mine' | 'theirs') {
		if (!merge.value || busy.value) return;
		busy.value = true;
		failed.value = false;
		try {
			if (await settle(merge.value, side))
				left.value = left.value.slice(1);
			else {
				left.value = await conflicts();
				failed.value = true;
			}
		} catch (error) {
			report(error);
			failed.value = true;
		} finally {
			busy.value = false;
		}
		if (left.value.length === 0) return emit('settled');
		await nextTick();
		root.value?.querySelector<HTMLElement>('[data-first]')?.focus();
	}
</script>

<template>
	<div ref="root" class="flex flex-col gap-5">
		<p v-focus tabindex="-1" role="status" data-first>
			{{ t('serverMove.conflictsText', { n: left.length }, left.length) }}
		</p>
		<Alert v-if="failed" status="warn">
			{{ t('serverMove.chooseError') }}
		</Alert>
		<section
			v-for="{ side, title, fields, isClosed } in sides"
			:key="side"
			class="border-line-2 flex flex-col gap-3 rounded-xl border p-4"
			:aria-label="title"
		>
			<h3 class="font-semibold">{{ title }}</h3>
			<p v-if="isClosed" class="text-muted">
				{{ t('serverMove.closed') }}
			</p>
			<dl v-else class="flex flex-col gap-2">
				<div v-for="{ label, value } in fields" :key="label">
					<dt class="text-muted text-[13px]">{{ t(label) }}</dt>
					<dd class="line-clamp-4 whitespace-pre-line wrap-anywhere">
						{{ value || t('serverMove.empty') }}
					</dd>
				</div>
			</dl>
			<Button
				variant="outline"
				size="sm"
				class="self-start"
				:disabled="busy"
				@click="choose(side)"
			>
				{{
					t(
						side === 'mine'
							? 'serverMove.keepMine'
							: 'serverMove.keepTheirs'
					)
				}}
			</Button>
		</section>
		<div class="flex flex-wrap justify-end gap-2">
			<Button variant="text" :disabled="busy" @click="emit('cancel')">
				{{ t('serverMove.cancel') }}
			</Button>
			<Button variant="text" :disabled="busy" @click="emit('later')">
				{{ t('serverMove.later') }}
			</Button>
		</div>
	</div>
</template>
