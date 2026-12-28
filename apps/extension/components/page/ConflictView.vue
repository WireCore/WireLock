<script lang="ts" setup>
	// Two versions of an entry or a vault: the user chooses, one after the other.
	// The same view after a sync, during a move to the server, and between this
	// browser and its cloud.
	import {
		computed,
		nextTick,
		onMounted,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { Side } from '@wirelock/client';
	import {
		Alert,
		Button,
		RadioGroup,
		RadioGroupItem,
	} from '@wirecore/wirelayer-vue';
	import {
		fieldsOf,
		keptChoices,
		nameOf,
		savedAt,
		useConflicts,
		type Choices,
		type ConflictField,
		type ConflictSource,
		type FieldName,
	} from '@@/composables/useConflicts';
	import { useSync } from '@@/composables/useSync';
	import type { OpenMerge } from '@@/utils/afterSync';
	import { titleOf } from '@@/utils/items';
	import { StorageError } from '@@/utils/records';
	import { report } from '@@/utils/report';
	import { TAG_COLORS } from '@@/utils/tags';
	import { isTrashed } from '@@/utils/trash';
	import type { ReadableItem } from '@@/types/items';

	// `moving`: in the dialog of a move, which goes on afterwards. `mine` and
	// `theirs`: what the two places are called.
	const props = defineProps<{
		source?: ConflictSource;
		moving?: boolean;
		mine: string;
		theirs: string;
	}>();
	const emit = defineEmits<{
		// Nothing is left to choose. `some`: there was something. `lost`: one of
		// them lies in a vault which the server has no more.
		settled: [some: boolean, lost: boolean];
	}>();

	const { t, locale } = useI18n();
	const {
		merges,
		waiting,
		names,
		refresh,
		canKeepBoth,
		lostVault,
		settle,
		keepBoth,
	} = useConflicts(props.source);

	const { warnings } = useSync();

	const merge = shallowRef<OpenMerge>();
	const choices = ref<Choices>({});
	// The version of the server, or of the other window, has changed meanwhile
	const isNewer = ref(false);
	// Pressed before every field was chosen
	const isIncomplete = ref(false);
	const failure = ref('');
	const said = ref('');
	const busy = ref<'choice' | 'both'>();

	const fields = computed(() => (merge.value ? fieldsOf(merge.value) : []));
	const lost = computed(
		() => merge.value && lostVault(merge.value, choices.value)
	);
	const others = computed(() =>
		(merges.value ?? []).filter(({ key }) => key !== merge.value?.key)
	);
	const isMissing = ({ name }: ConflictField) =>
		isIncomplete.value && !Reflect.get(choices.value, name);

	const titled = (item: OpenMerge) => nameOf(item) || t('unreadable.title');

	const when = (time: number) =>
		new Date(time).toLocaleString(locale.value, {
			dateStyle: 'medium',
			timeStyle: 'short',
		});
	const sides = computed(() => {
		const now = merge.value;
		return (['mine', 'theirs'] as const).map((side) => {
			// eslint-disable-next-line security/detect-object-injection -- one of two names
			const entry = now?.kind === 'item' ? now[side] : null;
			const since = side === 'theirs' && now ? savedAt(now) : undefined;
			return {
				side,
				// eslint-disable-next-line security/detect-object-injection -- one of two names
				title: props[side],
				text: [
					isTrashed(entry?.t) &&
						t('conflict.trashed', { date: when(entry.t) }),
					since && t('conflict.since', { date: when(since) }),
				]
					.filter(Boolean)
					.join(', '),
			};
		});
	});
	// Without the right to write only the version of the server can stay
	const isDenied = (now?: OpenMerge) => !!now?.denied;
	const intro = computed(() => {
		const now = merge.value;
		if (!now) return '';
		if (isDenied(now)) return t('conflict.denied');
		if (now.mine === null && now.theirs === null)
			return t(
				warnings.value.some(({ reason }) => reason !== 'closedVault')
					? 'conflict.bothClosedKeys'
					: 'conflict.bothClosed'
			);
		if (now.mine === null || now.theirs === null)
			return t('conflict.oneClosed');
		if (now.kind === 'vault') return t('conflict.vault');
		if (props.moving) return t('conflict.moving');
		switch (now.mine.content.type) {
			case 'folder':
				return t('conflict.folder');
			case 'tag':
				return t('conflict.tag');
			default:
				return t('conflict.text');
		}
	});
	// Changing beats deleting: one which is in the trash on one side comes back
	const comesBack = computed(() => {
		const now = merge.value;
		return (
			now?.kind === 'item' &&
			!!now.merged &&
			!now.conflicts?.includes('trash') &&
			!isTrashed(now.merged.t) &&
			[now.mine, now.theirs].some((entry) => isTrashed(entry?.t))
		);
	});

	const LABELS: Record<FieldName, string> = {
		title: 'entry.title',
		name: 'folder.name',
		url: 'entry.address',
		note: 'entry.note',
		content: 'entry.note',
		color: 'tags.color',
		parentId: 'entry.folder',
		vault: 'vault.vault',
		tags: 'tags.title',
		trash: 'trash.title',
		other: 'conflict.other',
		whole: 'conflict.version',
	};
	const known = (id: string) => names.value.get(id) ?? t('conflict.gone');
	const folderOf = (id: unknown) =>
		id ? known(id as string) : t('entry.noFolder');
	const tagsOf = (ids: unknown) =>
		((ids ?? []) as string[]).map(known).join(', ');
	function valueOf({ name, ...values }: ConflictField, side: Side): string {
		// eslint-disable-next-line security/detect-object-injection -- one of two names
		const value = values[side];
		const text = () => {
			switch (name) {
				case 'parentId':
					return folderOf(value);
				case 'tags':
					return tagsOf(value);
				case 'color': {
					const color = TAG_COLORS.find((c) => c.name === value);
					return color
						? t(`tagColor.${color.name}`)
						: t('conflict.unknownColor');
				}
				case 'vault': {
					const { vault, parentId, tags } = value as {
						vault: string;
						parentId: string | null;
						tags?: string[];
					};
					const place = [known(vault), folderOf(parentId)];
					return [place.join(' / '), tagsOf(tags)]
						.filter(Boolean)
						.join('\n');
				}
				case 'trash':
					return t(
						isTrashed(value)
							? 'conflict.inTrash'
							: 'conflict.inList'
					);
				case 'other':
					return t('conflict.otherText', {
						// eslint-disable-next-line security/detect-object-injection -- one of two names
						place: props[side],
					});
				case 'whole':
					return wholeOf(side);
				default:
					return typeof value === 'string' ? value : '';
			}
		};
		return text() || t('conflict.empty');
	}
	function wholeOf(side: Side): string {
		const now = merge.value!;
		// eslint-disable-next-line security/detect-object-injection -- one of two names
		if (now.kind === 'vault') return now[side] ?? t('conflict.closed');
		// eslint-disable-next-line security/detect-object-injection -- one of two names
		const content = now[side]?.content;
		if (!content) return t('conflict.closed');
		if ('name' in content) return content.name;
		return [
			titleOf(content as ReadableItem),
			'url' in content ? content.url : '',
			'content' in content ? content.content : (content.note ?? ''),
		]
			.filter(Boolean)
			.join('\n');
	}

	const root = useTemplateRef<HTMLElement>('root');
	async function focus(selector: string) {
		await nextTick();
		root.value?.querySelector<HTMLElement>(selector)?.focus();
	}
	function show(next: OpenMerge | undefined) {
		merge.value = next;
		choices.value = isDenied(next) ? { whole: 'theirs' } : {};
		isNewer.value = isIncomplete.value = false;
		failure.value = '';
	}
	async function pick(next: OpenMerge) {
		if (busy.value) return;
		said.value = '';
		show(next);
		await focus('[data-heading]');
	}

	// After every change of the list, also from elsewhere. `isDone`: by this view.
	async function follow(isDone = false) {
		const list = merges.value ?? [];
		const now = merge.value;
		if (!now) {
			if (list.length === 0) return end(false);
			show(list[0]);
			return focus('[data-heading]');
		}
		const same = list.find(({ key }) => key === now.key);
		if (same && !isDone) {
			// The marks tell; reading alone opens everything anew
			const isSeen =
				JSON.stringify(same.seen) === JSON.stringify(now.seen);
			if (isSeen && isDenied(same) === isDenied(now)) return;
			const kept = keptChoices(now, same, choices.value);
			show(same);
			Object.assign(choices.value, kept);
			isNewer.value = !isSeen;
			return;
		}
		if (list.length === 0) return end(true);
		said.value = t(
			isDone ? 'conflict.done' : 'conflict.elsewhere',
			{ n: list.length },
			list.length
		);
		show(list[Math.min(at.value, list.length - 1)]);
		await focus('[data-heading]');
	}
	// Where the open one was in the list
	const at = ref(0);
	let hasSome = false;
	let hasLost = false;
	function end(some: boolean) {
		merge.value = undefined;
		hasSome ||= some;
		// What waits is not settled. A move looks for itself.
		if (props.moving || waiting.value.length === 0)
			emit('settled', hasSome, hasLost);
	}
	// At once: `close` looks for itself, and is done by the next tick
	watch(
		merges,
		() => {
			// Not within the change itself: `nextTick` would come too early
			if (!busy.value) void nextTick().then(() => follow());
		},
		{ flush: 'sync' }
	);
	watch(
		merge,
		(now) => {
			at.value = Math.max(
				0,
				(merges.value ?? []).findIndex(({ key }) => key === now?.key)
			);
		},
		{ flush: 'sync' }
	);

	const isFailed = ref(false);
	async function start() {
		isFailed.value = false;
		try {
			await refresh();
		} catch (error) {
			report(error);
			isFailed.value = true;
		}
	}
	onMounted(start);

	async function close(
		kind: 'choice' | 'both',
		task: (now: OpenMerge) => Promise<boolean>
	) {
		const now = merge.value;
		if (!now || busy.value) return;
		busy.value = kind;
		failure.value = said.value = '';
		let isDone = false;
		let code = '';
		try {
			isDone = await task(now);
			await refresh();
		} catch (error) {
			code = error instanceof StorageError ? error.code : '';
			failure.value =
				code === 'deviceFull'
					? 'storage.deviceFull'
					: code === 'tooLarge'
						? 'storage.tooLarge'
						: 'storage.failed';
			if (!code) report(error);
			// Gone since the versions were read: they show with what is left to choose
			if (code === 'right') await refresh().catch(report);
			else if (!isDone) return;
		} finally {
			busy.value = undefined;
		}
		await follow(isDone);
		if (code === 'right') failure.value = 'storage.right';
	}
	async function apply() {
		const missing = fields.value.find(
			({ name }) => !Reflect.get(choices.value, name)
		);
		if (missing) {
			isIncomplete.value = true;
			await focus(`[data-field="${missing.name}"] input`);
			return;
		}
		const isLost = !!lost.value;
		await close('choice', async (now) => {
			const isDone = await settle(now, choices.value);
			hasLost ||= isDone && isLost;
			return isDone;
		});
	}
	const both = () => close('both', keepBoth);
	const choose = (name: FieldName, side: unknown) =>
		Reflect.set(choices.value, name, side);
</script>

<template>
	<div ref="root" class="flex flex-col gap-7">
		<!-- Stays: what was settled, before the focus reads the next title -->
		<p role="status" class="sr-only">{{ said }}</p>
		<Alert v-if="isFailed" status="danger">
			<div class="flex flex-col items-start gap-2">
				{{ t('conflict.failed') }}
				<Button variant="link" @click="start">
					{{ t('server.retry') }}
				</Button>
			</div>
		</Alert>
		<slot
			v-else-if="!merge && merges && waiting.length > 0"
			name="waiting"
			:waiting="waiting"
			:refresh="refresh"
		/>
		<form
			v-else-if="merge"
			:key="merge.key"
			class="flex flex-col"
			:class="moving ? 'gap-5' : 'gap-7'"
			novalidate
			@submit.prevent="apply"
		>
			<div class="flex flex-col gap-1.5">
				<p v-if="others.length > 0" class="text-muted text-[13px]">
					{{ t('conflict.left', { n: others.length + 1 }) }}
				</p>
				<component
					:is="moving ? 'h3' : 'h1'"
					tabindex="-1"
					data-heading
					class="line-clamp-3 font-semibold tracking-tight text-balance wrap-anywhere focus:outline-none"
					:class="moving ? 'text-lg' : 'text-[26px] leading-tight'"
				>
					{{ t('conflict.title', { name: titled(merge) }) }}
				</component>
				<p class="text-muted max-w-[620px] text-[15px] text-pretty">
					{{ intro }}
				</p>
			</div>
			<Alert v-if="isNewer" status="warn">
				{{ t('conflict.newer') }}
			</Alert>
			<div class="grid gap-x-3 max-sm:hidden sm:grid-cols-2">
				<div
					v-for="{ side, title, text } in sides"
					:key="side"
					class="flex min-w-0 flex-col"
				>
					<span class="font-semibold">{{ title }}</span>
					<span class="text-muted text-[13px]">{{ text }}</span>
				</div>
			</div>
			<div
				v-for="field in fields"
				:key="field.name"
				:data-field="field.name"
				class="flex flex-col gap-2"
			>
				<component
					:is="moving ? 'h4' : 'h2'"
					class="text-muted text-[13px] font-medium"
				>
					{{ t(LABELS[field.name]) }}
				</component>
				<RadioGroup
					:model-value="choices[field.name] ?? null"
					:aria-label="t(LABELS[field.name])"
					:columns="2"
					:disabled="!!busy"
					:invalid="isMissing(field)"
					required
					@update:model-value="choose(field.name, $event)"
				>
					<RadioGroupItem
						v-for="{ side, title, text } in sides"
						:key="side"
						:value="side"
						:disabled="side === 'mine' && isDenied(merge)"
						class="items-start gap-3 rounded-xl border px-4 py-3.5"
						:class="
							choices[field.name] === side
								? 'border-primary bg-bg-2'
								: isMissing(field)
									? 'border-danger'
									: 'border-line-2'
						"
					>
						<span
							class="flex min-w-0 flex-col font-normal wrap-anywhere"
						>
							<!-- The columns say it, where there is room for them -->
							<span class="text-muted text-[13px] sm:sr-only">
								{{ title }}
								<span v-if="text" class="sm:hidden">
									({{ text }})
								</span>
							</span>
							<span
								class="max-h-64 overflow-y-auto whitespace-pre-wrap"
							>
								{{ valueOf(field, side) }}
							</span>
						</span>
					</RadioGroupItem>
				</RadioGroup>
				<p v-if="isMissing(field)" class="text-danger text-[13px]">
					{{ t('conflict.missing') }}
				</p>
			</div>
			<p
				v-if="
					comesBack ||
					(merge.kind === 'item' && merge.merged && !source?.isCopy)
				"
				class="text-muted text-[13px] text-pretty"
			>
				<template v-if="comesBack">
					{{ t('conflict.comesBack') }}
				</template>
				{{ source?.isCopy ? '' : t('conflict.rest') }}
			</p>
			<Alert v-if="lost" status="warn">
				{{ t('conflict.lostVault', { name: known(lost) }) }}
			</Alert>
			<Alert v-if="failure" status="danger">{{ t(failure) }}</Alert>
			<div class="flex flex-wrap gap-2">
				<Button
					type="submit"
					:loading="busy === 'choice'"
					:disabled="!!busy"
				>
					{{ t('conflict.apply') }}
				</Button>
				<Button
					v-if="canKeepBoth(merge)"
					variant="text"
					:loading="busy === 'both'"
					:disabled="!!busy"
					@click="both"
				>
					{{ t('conflict.keepBoth') }}
				</Button>
				<slot name="actions" :busy="!!busy" />
			</div>
			<section
				v-if="others.length > 0"
				class="border-line flex flex-col items-start gap-2 border-t pt-5"
			>
				<component
					:is="moving ? 'h4' : 'h2'"
					class="text-muted text-[13px] font-medium"
				>
					{{ t('conflict.others') }}
				</component>
				<ul class="flex max-w-full flex-col items-start gap-1">
					<li
						v-for="other in others.slice(0, 20)"
						:key="other.key"
						class="max-w-full"
					>
						<Button
							variant="link"
							class="max-w-full"
							:disabled="!!busy"
							@click="pick(other)"
						>
							<span class="truncate">{{ titled(other) }}</span>
						</Button>
					</li>
				</ul>
				<p v-if="others.length > 20" class="text-muted text-[13px]">
					{{
						t(
							'serverMove.more',
							{ n: others.length - 20 },
							others.length - 20
						)
					}}
				</p>
			</section>
		</form>
	</div>
</template>
