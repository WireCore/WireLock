<script lang="ts" setup>
	import {
		computed,
		inject,
		nextTick,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import LonelyHint from '@@/components/page/org/LonelyHint.vue';
	import { useApp } from '@@/composables/useApp';
	import { useAuth } from '@@/composables/useAuth';
	import {
		LossError,
		knownLosses,
		useServer,
		type Loss,
		type Losses,
	} from '@@/composables/useServer';
	import { useSync } from '@@/composables/useSync';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { report } from '@@/utils/report';

	// `losses`: known before, so this one starts with the second step
	const props = defineProps<{ losses?: Losses }>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ signedOut: [] }>();

	const { t } = useI18n();
	const { signOut, state, status, login } = useServer();
	const { pendingCount } = useSync();
	const { conflicts } = useSyncNotice();
	const { savingMethod } = useApp();
	const { passkeys } = useAuth();
	// Not while setting up, where there is no such view
	const toPage = inject<((view: 'conflicts') => void) | null>('toPage', null);

	// Shown in the second step, and exactly that is given up with it
	const losses = shallowRef(props.losses);
	const failed = ref(false);
	const running = ref<AbortController>();

	// Before the server was asked
	const known = shallowRef<Losses>(new Map());
	watch(
		[pendingCount, status],
		() => {
			knownLosses()
				.then((found) => (known.value = found))
				.catch(report);
		},
		{ immediate: true }
	);
	// The vaults are deleted on the server, so nothing can be sent any more
	const isStopped = computed(() => !!status.value.stopped);
	function textOf(loss: Loss, n: number) {
		if (isStopped.value && loss === 'unsent')
			return {
				title: t('stopped.unsent', { n }, n),
				text: t('stopped.unsentText', n),
			};
		if (isStopped.value && loss === 'unmerged')
			return {
				title: t('signOut.unmerged', { n }, n),
				text: t('stopped.unmergedText'),
			};
		switch (loss) {
			case 'unchecked':
				return {
					title: t('signOut.unchecked'),
					text: t(
						state.value === 'signedOut'
							? 'signOut.cannotTell'
							: 'signOut.uncheckedText'
					),
				};
			case 'otherAccount':
				return {
					title: t('signOut.other'),
					text: t('signOut.otherText'),
				};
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
			case 'unmerged':
				return {
					title: t('signOut.unmerged', { n }, n),
					text: t('signOut.unmergedText', n),
				};
			default:
				return {
					title: t('signOut.older'),
					text: t('signOut.olderText'),
				};
		}
	}
	// With the vaults elsewhere they stay
	const losesPasskeys = computed(
		() =>
			!isStopped.value &&
			savingMethod.value === 'server' &&
			passkeys.value.length > 0
	);
	const warnings = computed(() =>
		[...(losses.value ?? known.value)].map(([loss, keys]) => ({
			loss,
			...textOf(loss, keys.length),
		}))
	);

	const root = useTemplateRef<HTMLElement>('root');
	const focusCancel = async () => {
		await nextTick();
		root.value
			?.querySelector<HTMLElement>('button[data-autofocus]')
			?.focus();
	};

	async function submit() {
		if (running.value) return;
		const controller = new AbortController();
		running.value = controller;
		failed.value = false;
		try {
			await signOut(losses.value, controller.signal);
			open.value = false;
			emit('signedOut');
		} catch (error) {
			if (controller.signal.aborted) return;
			if (error instanceof LossError) losses.value = error.losses;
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
	function choose() {
		cancel();
		toPage?.('conflicts');
	}
</script>

<template>
	<Dialog
		:open="open"
		:close-on-interact-outside="false"
		@update:open="!$event && cancel()"
	>
		<DialogContent
			:title="t(isStopped ? 'stopped.deleteTitle' : 'signOut.title')"
			:close-label="t('common.close')"
			size="md"
		>
			<div ref="root" class="flex flex-col gap-4">
				<Alert
					v-for="{ loss, title, text } in warnings"
					:key="loss"
					status="warn"
					:title="title"
				>
					{{ text }}
					<Button
						v-if="
							loss === 'unmerged' && toPage && conflicts.size > 0
						"
						variant="link"
						@click="choose"
					>
						{{ t('conflict.compare') }}
					</Button>
				</Alert>
				<Alert
					v-if="!losses && state === 'signedOut' && !isStopped"
					status="warn"
				>
					{{ t('signOut.cannotTell') }}
				</Alert>
				<Alert
					v-if="losesPasskeys"
					status="warn"
					:title="t('signOut.passkeys')"
				>
					{{ t('signOut.passkeysText') }}
				</Alert>
				<LonelyHint v-if="!losses && !isStopped" />
				<p v-if="isStopped" class="text-pretty">
					{{ t('stopped.deleteText') }}
				</p>
				<template v-else>
					<p class="text-pretty">{{ t('signOut.copy') }}</p>
					<p class="text-muted text-pretty">
						{{
							t(
								login?.cloud
									? 'signOut.afterCloud'
									: 'signOut.after'
							)
						}}
					</p>
				</template>
				<p
					role="status"
					class="text-muted"
					:class="{ hidden: !running }"
				>
					<!-- Without a login the copy is gone, and the server is told -->
					{{
						running
							? t(login ? 'signOut.busy' : 'signOut.ending')
							: ''
					}}
				</p>
				<Alert v-if="failed" status="danger">
					{{ t('settings.failed') }}
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="text" data-autofocus @click="cancel">
						{{
							t(
								running && !login
									? 'common.close'
									: 'common.cancel'
							)
						}}
					</Button>
					<Button
						:variant="losses ? 'danger' : 'primary'"
						:loading="!!running"
						@click="submit"
					>
						{{
							t(
								isStopped
									? 'stopped.delete'
									: losses
										? 'signOut.anyway'
										: 'signOut.name'
							)
						}}
					</Button>
				</div>
			</div>
		</DialogContent>
	</Dialog>
</template>
