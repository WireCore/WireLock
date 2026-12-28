<script lang="ts" setup>
	// Gives a member the access back. Only the comparison tells whether the key which the
	// server names is that of the person: what was compared is sent, and nothing else.
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { OrgDto } from '@wirelock/client';
	import { fingerprint } from '@wirelock/core';
	import {
		Alert,
		Button,
		Checkbox,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import FingerprintLine from './FingerprintLine.vue';
	import OrgFailure from './OrgFailure.vue';
	import { useOrg } from '@@/composables/useOrg';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import type { RecoveryRequest } from '@@/utils/orgs';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const props = defineProps<{
		org: OrgDto;
		// As the server says it
		name: string;
		// As the list has it now. Missing: it is over.
		request?: RecoveryRequest;
		refresh: () => Promise<void>;
	}>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ released: []; deny: [] }>();

	const { t, locale } = useI18n();
	const { warnings, release } = useOrg();

	// What shows, until the user has seen that it is another one by now
	const shown = shallowRef(props.request);
	const print = ref<string>();
	const isCompared = ref(false);
	const isChanged = ref(false);
	const isGone = ref(false);
	const textOf = (request?: RecoveryRequest) => JSON.stringify(request);
	watch(
		() => props.request,
		(now) => {
			if (textOf(now) === textOf(shown.value)) return;
			// The old one was compared, and this one was not
			isCompared.value = false;
			if (!now) isGone.value = true;
			else {
				isGone.value = false;
				isChanged.value = true;
				shown.value = now;
			}
		}
	);
	watch(
		shown,
		async (now) => {
			print.value = undefined;
			const made = now && (await fingerprint(now.publicKey));
			if (now === shown.value) print.value = made;
		},
		{ immediate: true }
	);
	const isWarned = computed(() =>
		warnings.value.some(
			({ org, member, reason }) =>
				org === props.org.id &&
				member === shown.value?.memberId &&
				reason === 'changed'
		)
	);
	const since = computed(() =>
		new Date(shown.value?.since ?? 0).toLocaleString(locale.value, {
			dateStyle: 'long',
			timeStyle: 'short',
		})
	);

	const busy = ref(false);
	const failure = shallowRef<Failure>();
	const isReady = computed(
		() =>
			isCompared.value &&
			!!print.value &&
			!isWarned.value &&
			!isGone.value
	);
	async function submit() {
		const request = shown.value;
		if (busy.value || !isReady.value || !request) return;
		busy.value = true;
		failure.value = undefined;
		isChanged.value = false;
		try {
			await release(props.org.id, request);
			notify({ title: t('recovery.released'), type: 'success' });
			emit('released');
			open.value = false;
		} catch (error) {
			report(error);
			isCompared.value = false;
			failure.value = orgFailureOf(error, 'release');
			// What it is by now
			await props.refresh();
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="t('recovery.title', { name })"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
			class="wrap-anywhere"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<Alert v-if="isGone" status="warn">
					{{ t('recovery.gone') }}
				</Alert>
				<template v-else>
					<p class="text-muted text-[13px]">
						{{ t('recovery.since', { date: since }) }}
					</p>
					<p class="text-pretty">{{ t('recovery.call') }}</p>
					<FingerprintLine
						v-if="print"
						:label="t('recovery.print')"
						:value="print"
					/>
					<p class="text-pretty">{{ t('recovery.why') }}</p>
					<Alert v-if="isChanged" status="warn">
						{{ t('access.changed') }}
					</Alert>
					<Alert v-if="isWarned" status="warn">
						{{ t('recovery.warned') }}
					</Alert>
					<Checkbox
						v-model:checked="isCompared"
						:disabled="busy || isWarned"
					>
						{{ t('recovery.compared') }}
					</Checkbox>
					<p class="text-muted text-[13px] text-pretty">
						{{ t('recovery.result') }}
					</p>
				</template>
				<OrgFailure
					v-if="failure && !isGone && !isChanged"
					:failure="failure"
				/>
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						data-autofocus
						:disabled="busy"
						@click="open = false"
					>
						{{ t(isGone ? 'common.close' : 'common.cancel') }}
					</Button>
					<template v-if="!isGone">
						<Button
							variant="outline"
							:disabled="busy"
							@click="emit('deny')"
						>
							{{ t('recovery.deny') }}
						</Button>
						<Button
							type="submit"
							:loading="busy"
							:disabled="!isReady"
						>
							{{ t('recovery.release') }}
						</Button>
					</template>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
