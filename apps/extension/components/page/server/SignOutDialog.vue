<script lang="ts" setup>
	import { computed, nextTick, ref, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import { lossIn, useServer, type Loss } from '@@/composables/useServer';
	import { useSync } from '@@/composables/useSync';
	import { report } from '@@/utils/report';

	// `loss`: `signOut` has refused already, so this one starts with the second
	// step
	const props = defineProps<{ loss?: Loss }>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ signedOut: [] }>();

	const { t } = useI18n();
	const { signOut, state, status } = useServer();
	const { pendingCount, syncNow } = useSync();

	const loss = ref(props.loss);
	const failed = ref(false);
	const running = ref<AbortController>();

	// Known before the server was asked
	const shown = computed<Loss | undefined>(() => {
		if (loss.value) return loss.value;
		if (status.value.keys === 'missing') return 'keysMissing';
		if (pendingCount.value > 0) return 'unsent';
		return status.value.keys === 'older' ? 'keysOlder' : undefined;
	});
	const warning = computed(() => {
		const n = pendingCount.value;
		switch (shown.value) {
			case 'keysMissing':
				return {
					title: t('signOut.missing'),
					text: t('signOut.missingText'),
				};
			case 'unsent':
				return {
					title: t('signOut.unsent', { n }, n),
					text: t('signOut.unsentText', n),
				};
			case 'keysOlder':
				return {
					title: t('signOut.older'),
					text: t('signOut.olderText'),
				};
			default:
				return undefined;
		}
	});

	const root = useTemplateRef<HTMLElement>('root');
	const focusCancel = async () => {
		await nextTick();
		root.value
			?.querySelector<HTMLElement>('button[data-autofocus]')
			?.focus();
	};

	async function run(signal: AbortSignal) {
		const accepted = loss.value;
		if (!accepted && state.value !== 'signedOut') {
			const stopped = new Promise<void>((done) =>
				signal.addEventListener('abort', () => done())
			);
			// What it could not send, `signOut` finds
			await Promise.race([syncNow().catch(report), stopped]);
		}
		signal.throwIfAborted();
		await signOut(accepted, signal);
	}

	async function submit() {
		if (running.value) return;
		const controller = new AbortController();
		running.value = controller;
		failed.value = false;
		try {
			await run(controller.signal);
			open.value = false;
			emit('signedOut');
		} catch (error) {
			if (controller.signal.aborted) return;
			const found = lossIn(error);
			if (found) loss.value = found;
			else {
				report(error);
				failed.value = true;
			}
			await focusCancel();
		} finally {
			running.value = undefined;
		}
	}

	function cancel() {
		running.value?.abort();
		open.value = false;
	}
</script>

<template>
	<Dialog
		:open="open"
		:close-on-interact-outside="false"
		@update:open="!$event && cancel()"
	>
		<DialogContent
			:title="t('signOut.title')"
			:close-label="t('common.close')"
			size="md"
		>
			<div ref="root" class="flex flex-col gap-4">
				<Alert v-if="warning" status="warn" :title="warning.title">
					{{ warning.text }}
				</Alert>
				<Alert v-if="state === 'signedOut'" status="warn">
					{{ t('signOut.cannotTell') }}
				</Alert>
				<p class="text-pretty">{{ t('signOut.copy') }}</p>
				<p class="text-muted text-pretty">{{ t('signOut.after') }}</p>
				<p
					role="status"
					class="text-muted"
					:class="{ hidden: !running }"
				>
					{{ running ? t('signOut.busy') : '' }}
				</p>
				<Alert v-if="failed" status="danger">
					{{ t('settings.failed') }}
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="text" data-autofocus @click="cancel">
						{{ t('common.cancel') }}
					</Button>
					<Button
						:variant="loss ? 'danger' : 'primary'"
						:loading="!!running"
						@click="submit"
					>
						{{ t(loss ? 'signOut.anyway' : 'signOut.name') }}
					</Button>
				</div>
			</div>
		</DialogContent>
	</Dialog>
</template>
