<script lang="ts" setup>
	// app.html#conflicts: what a sync has left for the user to choose
	import { inject, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button } from '@wirecore/wirelayer-vue';
	import ConflictView from './ConflictView.vue';
	import { useSync } from '@@/composables/useSync';
	import { vFocus } from '@@/utils/focus';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const emit = defineEmits<{ leave: [] }>();

	const { t } = useI18n();
	const { start, syncNow, finish, conflicts } = useSync();
	const toPage = inject<((view: 'transfer') => void) | null>('toPage', null);

	// Merges first what needs no question
	const isReady = ref(false);
	onMounted(async () => {
		await start().then(finish).catch(report);
		isReady.value = true;
	});

	const isSyncing = ref(false);
	type Waiting = { key: string; vaults: string[] }[];
	// Those which a finished sync has left as they were
	const stuck = ref<string[]>([]);
	async function sync(waiting: Waiting, refresh: () => Promise<void>) {
		if (isSyncing.value) return;
		isSyncing.value = true;
		try {
			// Why it fails is in the notice above
			if (!(await syncNow())) return;
			await finish();
			await refresh();
			stuck.value = waiting.map(({ key }) => key);
		} catch (error) {
			report(error);
		} finally {
			isSyncing.value = false;
		}
	}

	// Only if a sync helps none of them. A vault waits with the sign of a conflict
	// only if its key does not open.
	const isStuck = (waiting: Waiting) =>
		waiting.every(
			({ key, vaults }) =>
				stuck.value.includes(key) ||
				vaults.some((vault) => conflicts.value.includes(vault))
		);

	// One in a vault which is gone is not settled: the notice above says so
	function leave(some: boolean, lost: boolean) {
		if (some && !lost)
			notify({ title: t('conflict.allDone'), type: 'success' });
		emit('leave');
	}
</script>

<template>
	<section
		:aria-label="t('conflict.heading')"
		class="mx-auto w-full max-w-[944px] px-8 py-10 max-[760px]:px-4"
	>
		<ConflictView
			v-if="isReady"
			:mine="t('conflict.mine')"
			:theirs="t('conflict.theirs')"
			@settled="leave"
		>
			<template #waiting="{ waiting, refresh }">
				<div class="flex flex-col items-start gap-4">
					<h1
						v-focus
						tabindex="-1"
						class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
					>
						{{
							t(
								isStuck(waiting)
									? 'conflict.stuck'
									: 'conflict.waiting'
							)
						}}
					</h1>
					<p
						role="status"
						class="text-muted max-w-[620px] text-[15px] text-pretty"
					>
						{{
							t(
								isStuck(waiting)
									? 'conflict.stuckText'
									: 'conflict.waitingText'
							)
						}}
					</p>
					<div class="flex flex-wrap gap-2">
						<Button
							v-if="isStuck(waiting)"
							@click="toPage?.('transfer')"
						>
							{{ t('transfer.title') }}
						</Button>
						<Button
							:variant="isStuck(waiting) ? 'text' : undefined"
							:loading="isSyncing"
							@click="sync(waiting, refresh)"
						>
							{{ t('conflict.sync') }}
						</Button>
					</div>
				</div>
			</template>
		</ConflictView>
	</section>
</template>
