<script lang="ts" setup>
	// The move to the server, from the login to its end. It runs as long as this
	// is shown: the keys leave with the page. Later it goes on from the settings.
	import { computed, onUnmounted, ref, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check } from '@lucide/vue';
	import { Alert, Button, Progress } from '@wirecore/wirelayer-vue';
	import FreshFields from '@@/components/FreshFields.vue';
	import ConflictView from '../ConflictView.vue';
	import ServerLogin from './ServerLogin.vue';
	import { needsLogin, useFresh } from '@@/composables/useFresh';
	import { useItems } from '@@/composables/useItems';
	import { useServer } from '@@/composables/useServer';
	import { useStorageMove } from '@@/composables/useStorageMove';
	import { vFocus } from '@@/utils/focus';
	import { moveFailureOf, type MovePhase } from '@@/utils/moveFailures';
	import { report } from '@@/utils/report';
	import { hostOf } from '@@/utils/server';
	import { OTHER_WAY, type Failure } from '@@/utils/serverErrors';
	import {
		MoveError,
		readProgress,
		type MoveProgress,
		type Source,
		ownerName,
	} from '@@/utils/serverMove';
	import { notify } from '@@/utils/toast';

	// `resume`: one was interrupted. `other`: not with the login which is there.
	const props = defineProps<{
		from: Source;
		resume?: boolean;
		other?: boolean;
		hosted?: boolean;
	}>();
	const phase = defineModel<MovePhase>('phase', { required: true });
	const emit = defineEmits<{
		close: [];
		// Cancelled, but not everything could be removed there
		undo: [];
	}>();

	const { t } = useI18n();
	const { login } = useServer();
	const { items, trash, tags, vaults } = useItems();
	const { openMove, toServer, cancel } = useStorageMove();
	const fresh = useFresh('serverMove.isMaster');

	// The data of an earlier move away is another matter
	const isOpen = computed(
		() => !!openMove.value && openMove.value.step !== 'erase'
	);

	const progress = ref<MoveProgress>({ step: 'connect', done: 0, total: 0 });
	const failure = shallowRef<Failure>();
	const affected = ref<string[]>([]);
	const conflict = shallowRef<MoveError>();

	const STEPS = ['connect', 'send', 'check', 'finish'] as const;
	const current = computed(() => STEPS.indexOf(progress.value.step));
	const count = computed(() =>
		t('serverMove.count', {
			done: progress.value.done,
			total: progress.value.total,
		})
	);
	const list = computed(() => {
		const now = progress.value.step;
		return [
			{
				title: t(
					now === 'connect'
						? 'serverMove.connect'
						: 'serverMove.connected'
				),
				text: hostOf(login.value?.origin ?? ''),
			},
			{
				title: t('serverMove.send'),
				text: now === 'send' ? count.value : '',
			},
			{
				title: t('serverMove.check'),
				text: now === 'check' ? count.value : t('serverMove.checkText'),
			},
			{ title: t('serverMove.finish'), text: t('serverMove.finishText') },
		];
	});
	const percent = computed(() => {
		const { step, done, total } = progress.value;
		if (step === 'connect') return 0;
		return step === 'send' && total > 0 ? (done / total) * 100 : 100;
	});
	// Read out: each step, and of the long one every quarter
	const announced = computed(() => {
		if (phase.value !== 'running') return '';
		const step = list.value[current.value].title;
		const quarter = Math.floor(percent.value / 25) * 25;
		return progress.value.step === 'send' && quarter > 0
			? t('serverMove.percent', { step, n: quarter })
			: step;
	});

	const SHOWN = 5;
	function namesOf(keys: string[]): string[] {
		const known = new Map<string, string | undefined>([
			...vaults.value.map((v) => [v.id, v.name] as const),
			...tags.value.map((tag) => [tag.id, tag.name] as const),
			...[...items.value, ...trash.value].map(
				(i) =>
					[
						i.id,
						'name' in i ? i.name : 'title' in i ? i.title : '',
					] as const
			),
		]);
		return keys.map(
			(key) => known.get(key.split(':').at(-1)!) || t('unreadable.title')
		);
	}

	async function stopWith(error: unknown) {
		const move = openMove.value;
		if (move?.step === 'send')
			Object.assign(
				progress.value,
				await readProgress(move).catch(() => ({}))
			);
		if (needsLogin(error)) {
			if (!login.value?.email) return void (phase.value = 'login');
			fresh.ask();
		}
		// Of strays nobody knows the name
		affected.value =
			error instanceof MoveError && error.code !== 'strays'
				? namesOf(error.keys)
				: [];
		failure.value = needsLogin(error) ? undefined : moveFailureOf(error);
		phase.value = 'stopped';
	}

	// Also if the user has cancelled too late: then `run` and `leave` both come here
	let isOver = false;
	function end() {
		if (isOver) return;
		isOver = true;
		notify({ title: t('serverMove.done'), type: 'success' });
		emit('close');
	}

	let stop = new AbortController();
	async function run() {
		stop = new AbortController();
		const { signal } = stop;
		progress.value = { step: 'connect', done: 0, total: 0 };
		phase.value = 'running';
		try {
			await toServer(signal, (now) => (progress.value = { ...now }));
			end();
		} catch (error) {
			// `leave` goes on, or nobody sees this any more
			if (signal.aborted) return;
			if (error instanceof MoveError && error.code === 'conflicts') {
				conflict.value = error;
				phase.value = 'conflicts';
				return;
			}
			if (!(error instanceof MoveError)) report(error);
			await stopWith(error);
		}
	}
	onUnmounted(() => stop.abort());

	async function leave() {
		stop.abort();
		phase.value = 'cancelling';
		try {
			const result = await cancel();
			if (result === 'done') return end();
			notify({
				title: t('serverMove.cancelled'),
				description: t(
					result === 'removed'
						? 'serverMove.removed'
						: 'serverMove.kept'
				),
				type: result === 'removed' ? 'success' : 'info',
			});
			emit('close');
		} catch (error) {
			report(error);
			emit('undo');
		}
	}

	const busy = ref(false);
	async function goOn() {
		if (busy.value) return;
		busy.value = true;
		try {
			if (fresh.asks.value && !(await fresh.confirm())) return;
		} finally {
			busy.value = false;
		}
		await run();
	}

	if (props.resume) {
		phase.value = 'stopped';
		const move = openMove.value;
		if (move?.step === 'send')
			readProgress(move)
				.then((now) => Object.assign(progress.value, now))
				.catch((error: unknown) => stopWith(error));
	} else if (login.value?.token && !props.other) void run();
	else phase.value = 'login';
</script>

<template>
	<ServerLogin
		v-if="phase === 'login'"
		again
		not-master
		:hosted="hosted"
		@signed-in="run"
		@leave="emit('close')"
	/>
	<div v-else class="flex flex-col gap-5">
		<p role="status" class="sr-only">{{ announced }}</p>
		<template v-if="phase === 'running'">
			<Progress
				:value="percent"
				:label="t('serverMove.progress')"
				hide-label
				:show-value="false"
			/>
			<ol class="flex flex-col gap-4">
				<li
					v-for="({ title, text }, index) in list"
					:key="index"
					class="flex items-start gap-3"
					:aria-current="index === current ? 'step' : undefined"
				>
					<span
						class="flex size-6 shrink-0 items-center justify-center rounded-full"
						:class="
							index < current
								? 'bg-primary text-on-primary'
								: index === current
									? 'border-primary border-2'
									: 'border-line-strong border'
						"
						aria-hidden="true"
					>
						<Check v-if="index < current" class="size-[13px]" />
					</span>
					<span class="flex min-w-0 flex-col gap-0.5">
						<span class="font-semibold">{{ title }}</span>
						<span class="text-muted text-[13px] wrap-anywhere">
							{{ text }}
						</span>
					</span>
				</li>
			</ol>
			<p class="text-muted text-[13px]">
				{{ t('serverMove.cancelText') }}
			</p>
			<div class="flex justify-end">
				<Button v-focus variant="text" @click="leave">
					{{ t('serverMove.cancel') }}
				</Button>
			</div>
		</template>

		<p v-else-if="phase === 'cancelling'" role="status">
			{{ t('serverMove.cancelling') }}
		</p>

		<!-- Without anything to show, trying again would only come back here -->
		<ConflictView
			v-else-if="phase === 'conflicts'"
			moving
			:mine="t('conflict.mine')"
			:theirs="t('conflict.theirs')"
			@settled="$event ? run() : stopWith(conflict)"
		>
			<template #actions="{ busy: isChoosing }">
				<Button variant="text" :disabled="isChoosing" @click="leave">
					{{ t('serverMove.cancel') }}
				</Button>
				<Button
					variant="text"
					:disabled="isChoosing"
					@click="emit('close')"
				>
					{{ t('serverMove.later') }}
				</Button>
			</template>
		</ConflictView>

		<form v-else class="flex flex-col gap-5" @submit.prevent="goOn">
			<Alert
				v-focus="!fresh.asks.value"
				:status="failure ? 'danger' : 'info'"
				tabindex="-1"
				:title="failure?.title && t(failure.title)"
			>
				<div class="flex flex-col gap-2">
					<p v-if="failure">
						{{ t(failure.text, { n: failure.n }, failure.n ?? 1) }}
					</p>
					<p v-if="affected.length > 0" class="wrap-anywhere">
						{{ t('serverMove.affected') }}
						{{ affected.slice(0, SHOWN).join(', ') }}
						<template v-if="affected.length > SHOWN">
							{{
								t(
									'serverMove.more',
									{ n: affected.length - SHOWN },
									affected.length - SHOWN
								)
							}}
						</template>
					</p>
					<p
						v-if="
							failure?.text === 'serverMove.otherLoginText' &&
							openMove
						"
						class="wrap-anywhere"
					>
						{{
							t('serverMove.startedWith', {
								login: ownerName(openMove),
							})
						}}
					</p>
					<p v-if="isOpen || !failure">
						<template v-if="progress.total > 0">
							{{
								t('serverMove.arrived', {
									done: progress.done,
									total: progress.total,
								})
							}}
						</template>
						{{
							t(
								from === 'local'
									? 'serverMove.inBrowser'
									: 'serverMove.inCloud'
							)
						}}
					</p>
				</div>
			</Alert>
			<p v-if="isOpen" class="text-muted">
				{{ t('serverMove.onlyMissing') }}
				{{ t('serverMove.cancelText') }}
			</p>
			<FreshFields :fresh="fresh" />
			<div class="flex flex-wrap justify-end gap-2">
				<Button
					v-if="isOpen"
					variant="text"
					:disabled="busy"
					@click="leave"
				>
					{{ t('serverMove.cancel') }}
				</Button>
				<Button variant="text" :disabled="busy" @click="emit('close')">
					{{ t(isOpen ? 'serverMove.later' : 'common.close') }}
				</Button>
				<Button
					v-if="
						failure?.text === 'serverMove.otherLoginText' ||
						failure?.text === 'serverMove.otherVaultText' ||
						fresh.failure.value === OTHER_WAY
					"
					@click="phase = 'login'"
				>
					{{ t('server.otherLogin') }}
				</Button>
				<Button
					v-else
					type="submit"
					:loading="busy"
					:disabled="!fresh.isFilled()"
				>
					{{ t(isOpen ? 'serverMove.goOn' : 'server.retry') }}
				</Button>
			</div>
		</form>
	</div>
</template>
