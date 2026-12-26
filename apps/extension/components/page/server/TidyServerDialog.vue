<script lang="ts" setup>
	// Deletes on the server what a cancelled move has brought there, or what a
	// move away has left
	import { computed, ref, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import FreshFields from '@@/components/FreshFields.vue';
	import ServerFailure from './ServerFailure.vue';
	import ServerLogin from './ServerLogin.vue';
	import { useFresh } from '@@/composables/useFresh';
	import { useServer } from '@@/composables/useServer';
	import { useStorageMove } from '@@/composables/useStorageMove';
	import { moveFailureOf } from '@@/utils/moveFailures';
	import { report } from '@@/utils/report';
	import { hostOf } from '@@/utils/server';
	import type { Failure } from '@@/utils/serverErrors';
	import { ownerName } from '@@/utils/serverMove';
	import { ownerOf } from '@@/utils/syncRunner';
	import { notify } from '@@/utils/toast';

	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { login } = useServer();
	const { openMove, cancel, erase, leaveThere } = useStorageMove();
	const fresh = useFresh('serverMove.isMaster');

	const failure = shallowRef<Failure>();
	const busy = ref(false);
	const host = computed(() => hostOf(openMove.value?.origin ?? ''));
	const isErase = computed(() => openMove.value?.step === 'erase');
	const isOwn = computed(
		() =>
			!!login.value?.email &&
			ownerOf(login.value) === openMove.value?.owner
	);

	async function run(task: () => Promise<void>) {
		if (busy.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			await task();
		} catch (error) {
			report(error);
			failure.value = moveFailureOf(error);
		} finally {
			busy.value = false;
		}
	}
	const remove = () =>
		run(async () => {
			let result = 'removed' as Awaited<ReturnType<typeof cancel>>;
			const isDone = await fresh.run(async () => {
				if (isErase.value) await erase();
				else result = await cancel();
			});
			if (!isDone) return;
			open.value = false;
			notify(
				result === 'done'
					? { title: t('serverMove.done'), type: 'success' }
					: result === 'kept'
						? {
								title: t('serverMove.cancelled'),
								description: t('serverMove.kept'),
								type: 'info',
							}
						: { title: t('serverMove.erasedNow'), type: 'success' }
			);
		});
	const leave = () =>
		run(async () => {
			await leaveThere();
			open.value = false;
		});
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="t('serverMove.tidyTitle')"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
		>
			<form class="flex flex-col gap-4" @submit.prevent="remove">
				<p class="text-pretty wrap-anywhere">
					{{
						t(
							isErase
								? 'serverMove.eraseText'
								: 'serverMove.undoText',
							{ host }
						)
					}}
				</p>
				<p class="text-muted text-pretty">
					{{ t('serverMove.leaveText') }}
				</p>
				<Alert
					v-if="!isOwn"
					status="info"
					:title="t('serverMove.otherLogin')"
				>
					{{ t('serverMove.otherLoginText') }}
					<span class="wrap-anywhere">
						{{
							t('serverMove.startedWith', {
								login: openMove ? ownerName(openMove) : '',
							})
						}}
					</span>
				</Alert>
				<FreshFields :fresh="fresh" />
				<ServerFailure v-if="failure" :failure="failure" />
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="text" :disabled="busy" @click="leave">
						{{ t('serverMove.leave') }}
					</Button>
					<!-- What has changed there stays changed -->
					<Button
						v-if="
							isOwn && failure?.text !== 'serverMove.changedText'
						"
						type="submit"
						variant="danger"
						:loading="busy"
						:disabled="!fresh.isFilled()"
					>
						{{ t('serverMove.erase') }}
					</Button>
				</div>
			</form>
			<!-- With its own forms -->
			<ServerLogin v-if="!isOwn" again not-master class="mt-6" />
		</DialogContent>
	</Dialog>
</template>
