<script lang="ts" setup>
	// app.html#links: bookmarks whose page does not answer any more
	import {
		computed,
		nextTick,
		onMounted,
		ref,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Globe } from '@lucide/vue';
	import {
		Alert,
		Badge,
		Button,
		Progress,
		Switch,
	} from '@wirecore/wirelayer-vue';
	import EntryTile from '@@/components/EntryTile.vue';
	import SettingsRow from '@@/components/page/settings/SettingsRow.vue';
	import { useItems } from '@@/composables/useItems';
	import { useLinkCheck } from '@@/composables/useLinkCheck';
	import { useRowLimit } from '@@/composables/useRowLimit';
	import { useServer } from '@@/composables/useServer';
	import { shortUrl } from '@@/utils/items';
	import { report } from '@@/utils/report';
	import type { Bookmark } from '@@/types/items';

	const emit = defineEmits<{
		edit: [item: Bookmark];
		delete: [item: Bookmark];
	}>();

	const { t, locale } = useI18n();
	const { mayIn } = useItems();
	const {
		start,
		isOn,
		progress,
		outcome,
		results,
		checkedAt,
		oldestAt,
		skipped,
		unchecked,
		turnOn,
		turnOff,
		run,
		stop,
	} = useLinkCheck();
	const { isServerCut, allowServer } = useServer();

	const isReady = ref(false);
	onMounted(async () => {
		await start().catch(report);
		isReady.value = true;
	});

	const failure = ref<'links.refused' | 'settings.failed'>();
	// The browser asks only in the click itself: nothing is awaited before
	async function toggle(on: boolean) {
		failure.value = undefined;
		await (on ? turnOn() : turnOff()).catch(report);
		if (isOn.value !== on)
			failure.value = on ? 'links.refused' : 'settings.failed';
	}

	async function allow() {
		await allowServer().catch(report);
		await nextTick();
		// The button has gone with the message
		if (!isServerCut.value) root.value?.querySelector('h1')?.focus();
	}

	const dead = computed(() => results.value.filter((i) => i.state !== 'ok'));
	// While results arrive, rows keep their place, also one which answers again, and new
	// ones come at the end: nothing moves under the pointer. The usual order returns with
	// the next visit or run.
	const places = ref<string[]>([]);
	const deadIds = () => dead.value.map(({ item }) => item.id);
	watch(
		dead,
		() => {
			const ids = new Set(results.value.map(({ item }) => item.id));
			const kept = places.value.filter((id) => ids.has(id));
			places.value = [...new Set([...kept, ...deadIds()])];
		},
		{ immediate: true }
	);
	watch(
		() => !!progress.value,
		(isRunning) => isRunning && (places.value = deadIds())
	);
	const rows = computed(() => {
		const byId = new Map(results.value.map((i) => [i.item.id, i]));
		return places.value.flatMap((id) => byId.get(id) ?? []);
	});
	const BADGES = {
		ok: { variant: 'success', text: 'links.ok' },
		gone: { variant: 'danger', text: 'links.gone' },
		silent: { variant: 'warn', text: 'links.silent' },
	} as const;
	const { limit, more } = useRowLimit([]);
	const root = useTemplateRef<HTMLElement>('root');
	async function showMore() {
		const first = limit.value;
		more();
		await nextTick();
		const titles =
			root.value?.querySelectorAll<HTMLElement>('[data-title]') ?? [];
		[...titles].at(first)?.focus();
	}

	const canRun = computed(() => results.value.length + unchecked.value > 0);
	const heading = computed(() =>
		dead.value.length > 0
			? t(
					'links.dead',
					{ n: dead.value.length, m: results.value.length },
					dead.value.length
				)
			: t(
					'links.alive',
					{ n: results.value.length },
					results.value.length
				)
	);
	const dateOf = (at: number, timeStyle?: 'short') =>
		new Intl.DateTimeFormat(locale.value, {
			dateStyle: 'long',
			timeStyle,
		}).format(at);
	const checked = computed(() => {
		const time = dateOf(checkedAt.value, 'short');
		const oldest = dateOf(oldestAt.value);
		return oldest === dateOf(checkedAt.value)
			? t('links.checkedAt', { time })
			: t('links.checkedSince', { time, oldest });
	});

	// Not at each address: at the start, and after each quarter
	const announced = computed(() => {
		if (!isOn.value) return '';
		if (progress.value) {
			const { done, total } = progress.value;
			const n = Math.floor((done / (total || 1)) * 4) * 25;
			return t('links.running', { n });
		}
		if (outcome.value === 'done') return heading.value;
		return '';
	});
	const MESSAGES = {
		offline: 'links.offline',
		unanswered: 'links.unanswered',
		lost: 'links.lost',
		stopped: 'links.stopped',
		elsewhere: 'links.elsewhere',
		failed: 'links.failed',
	};
	const message = computed(() =>
		outcome.value && outcome.value !== 'done'
			? t(MESSAGES[outcome.value])
			: ''
	);

	// The one button goes when the other one comes
	const action = useTemplateRef<HTMLElement>('action');
	watch(
		() => !!progress.value,
		async () => {
			const hadFocus = action.value?.contains(document.activeElement);
			await nextTick();
			if (hadFocus) action.value?.querySelector('button')?.focus();
		}
	);
</script>

<template>
	<section
		ref="root"
		:aria-label="t('links.title')"
		class="mx-auto flex w-full max-w-[864px] flex-col gap-7 px-8 py-10 max-[760px]:px-4"
	>
		<div class="flex flex-col gap-1.5">
			<h1
				tabindex="-1"
				class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
			>
				{{ t('links.title') }}
			</h1>
			<p class="text-muted text-[15px] text-pretty">
				{{ t('links.text') }}
			</p>
		</div>

		<div class="flex flex-col gap-4">
			<SettingsRow
				:icon="Globe"
				:title="t('links.asks')"
				:text="t('links.asksText')"
				beside
			>
				<!-- On its own it would take a whole row -->
				<div class="shrink-0">
					<Switch
						:checked="isOn"
						:disabled="!isReady"
						:aria-label="t('links.allow')"
						@update:checked="toggle"
					/>
				</div>
			</SettingsRow>
			<Alert v-if="failure" status="danger">{{ t(failure) }}</Alert>
			<Alert v-if="isServerCut" status="warn">
				{{ t('links.serverCut') }}
				<template #actions>
					<Button size="sm" variant="soft" @click="allow">
						{{ t('links.allowServer') }}
					</Button>
				</template>
			</Alert>
		</div>

		<!-- Always there: a new live region is not announced -->
		<p role="status" class="sr-only">{{ announced }}</p>

		<p v-if="isReady && !isOn" class="text-muted">{{ t('links.off') }}</p>
		<section
			v-if="isOn"
			:aria-label="t('links.result')"
			class="border-line flex flex-col gap-4 border-t pt-7"
		>
			<!-- As high as the heading with its date, so that the rows stay when a run ends -->
			<div class="flex min-h-12.5 flex-wrap items-center gap-x-4 gap-y-3">
				<Progress
					v-if="progress"
					class="min-w-48 flex-1"
					:value="progress.done"
					:max="progress.total || 1"
					:label="t('links.progress')"
					:value-text="() => t('links.of', progress!)"
				/>
				<div v-else class="flex min-w-48 flex-1 flex-col gap-0.5">
					<h2 class="text-lg font-semibold tracking-tight">
						{{
							checkedAt
								? heading
								: t(canRun ? 'links.never' : 'links.none')
						}}
					</h2>
					<p v-if="checkedAt" class="text-muted text-[13px]">
						{{ checked }}
					</p>
				</div>
				<div ref="action" class="shrink-0">
					<Button
						v-if="progress"
						variant="outline"
						size="sm"
						@click="stop"
					>
						{{ t('links.stop') }}
					</Button>
					<Button
						v-else-if="canRun"
						variant="outline"
						size="sm"
						@click="run"
					>
						{{ t(checkedAt ? 'links.again' : 'links.run') }}
					</Button>
				</div>
			</div>
			<p role="status" class="empty:sr-only">{{ message }}</p>
			<ul v-if="rows.length > 0">
				<li
					v-for="{ item, state, status } in rows.slice(0, limit)"
					:key="item.id"
					class="border-line flex flex-wrap items-center gap-x-3 gap-y-1 border-b py-2"
				>
					<div class="flex min-w-48 flex-1 items-center gap-2.5">
						<EntryTile :item="item" />
						<span class="flex min-w-0 flex-1 flex-col">
							<span
								data-title
								tabindex="-1"
								class="truncate font-semibold focus:outline-none"
							>
								{{ item.title }}
							</span>
							<span class="text-muted truncate text-xs">
								{{ shortUrl(item.url) }}
							</span>
						</span>
					</div>
					<Badge :variant="BADGES[state].variant">
						{{ t(BADGES[state].text, { status }) }}
					</Badge>
					<div
						v-if="mayIn(item.vaultId)"
						class="ml-auto flex flex-wrap justify-end gap-1"
					>
						<Button
							variant="soft"
							size="sm"
							:aria-label="`${t('links.edit')}: ${item.title}`"
							@click="emit('edit', item)"
						>
							{{ t('links.edit') }}
						</Button>
						<Button
							variant="text"
							color="danger"
							size="sm"
							:aria-label="`${t('entry.delete')}: ${item.title}`"
							@click="emit('delete', item)"
						>
							{{ t('entry.delete') }}
						</Button>
					</div>
				</li>
			</ul>
			<Button
				v-if="rows.length > limit"
				variant="soft"
				size="sm"
				class="self-start"
				@click="showMore"
			>
				{{ t('search.more', { n: rows.length - limit }) }}
			</Button>
			<div
				class="text-muted flex flex-col gap-1.5 text-[13px] text-pretty"
			>
				<p v-if="dead.length > 0">
					<template v-if="results.length > dead.length">
						{{
							t(
								'links.others',
								{ n: results.length - dead.length },
								results.length - dead.length
							)
						}}
						{{ ' ' }}
					</template>
					{{ t('links.nothingDeleted') }}
				</p>
				<p v-if="checkedAt > 0 && unchecked > 0">
					{{ t('links.unchecked', { n: unchecked }, unchecked) }}
				</p>
				<p v-if="skipped > 0">
					{{ t('links.skipped', { n: skipped }, skipped) }}
				</p>
			</div>
		</section>
	</section>
</template>
