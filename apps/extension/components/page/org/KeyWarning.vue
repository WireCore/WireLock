<script lang="ts" setup>
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import FingerprintLine from './FingerprintLine.vue';
	import OrgFailure from './OrgFailure.vue';
	import { canAccept, useOrg } from '@@/composables/useOrg';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import type { OrgWarning } from '@@/utils/orgKeys';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	// `warning` is what the server names now. What shows is what was there when the user
	// began to compare: only that is accepted.
	const props = defineProps<{
		warning: OrgWarning;
		// Of the member, as the server says it
		name?: string;
		// `@accepted`. The warning is gone by then, and with it what it could emit.
		onAccepted: () => void;
	}>();

	const { t } = useI18n();
	const { accept, keysOf } = useOrg();

	const shown = shallowRef(props.warning);
	const textOf = (warning: OrgWarning) =>
		JSON.stringify([warning.key, warning.vault, warning.reason]);
	const isOutdated = computed(
		() => textOf(shown.value) !== textOf(props.warning)
	);

	const prints = shallowRef<Awaited<ReturnType<typeof keysOf>>>();
	const failure = shallowRef<Failure>();
	watch(
		shown,
		async (now) => {
			prints.value = undefined;
			const found = await keysOf(now).catch((error: unknown) => {
				failure.value = orgFailureOf(error);
				return undefined;
			});
			if (now === shown.value) prints.value = found;
		},
		{ immediate: true }
	);

	const variant = computed(() => {
		const { reason, member, key } = shown.value;
		if (reason === 'changed')
			return member
				? key
					? 'changedMember'
					: 'twoKeys'
				: key
					? 'changedOrg'
					: 'orgGone';
		if (reason === 'confirm')
			return member ? 'confirmMember' : 'confirmOrg';
		return reason === 'own' && !key ? 'ownGone' : reason;
	});
	const who = computed(() => props.name || t('keys.member'));
	const texts = computed(() => ({
		title: t(`warning.${variant.value}.title`, { name: who.value }),
		text: t(`warning.${variant.value}.text`),
		todo: t(`warning.${variant.value}.todo`),
		result: canAccept(shown.value)
			? t(`warning.${variant.value}.result`)
			: '',
	}));
	const isReady = computed(
		() =>
			!isOutdated.value &&
			canAccept(shown.value) &&
			!!prints.value &&
			!shown.value.key === !prints.value.shown
	);
	const action = computed(() =>
		shown.value.vault
			? t('keys.acceptVault')
			: shown.value.key
				? t('keys.accept')
				: t('keys.makeNew')
	);

	const busy = ref(false);
	async function submit() {
		if (busy.value || !isReady.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			await accept(shown.value);
			notify({ title: t('keys.accepted'), type: 'success' });
			props.onAccepted();
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error);
		} finally {
			busy.value = false;
		}
	}
	function showNew() {
		failure.value = undefined;
		shown.value = props.warning;
	}
</script>

<template>
	<Alert status="warn" :title="texts.title" data-warning>
		<div class="flex flex-col gap-3">
			<p class="text-pretty">{{ texts.text }}</p>
			<template v-if="prints">
				<FingerprintLine
					v-if="prints.known"
					:label="t('keys.known')"
					:value="prints.known"
				/>
				<FingerprintLine
					v-for="other in prints.others"
					:key="other"
					:label="t('keys.other')"
					:value="other"
				/>
				<FingerprintLine
					v-if="prints.shown"
					:label="
						t(
							shown.reason === 'confirm'
								? 'keys.only'
								: 'keys.shown'
						)
					"
					:value="prints.shown"
				/>
			</template>
			<p v-if="shown.vault" class="font-mono text-[13px]">
				{{
					t('keys.vault', {
						id: shown.vault.id.slice(0, 8),
						version: shown.vault.version,
					})
				}}
			</p>
			<p v-if="shown.member" class="text-muted text-[13px]">
				{{ t('keys.proof') }}
			</p>
			<p class="text-pretty">{{ texts.todo }}</p>
			<p v-if="texts.result" class="text-pretty">{{ texts.result }}</p>
			<div v-if="isOutdated" role="alert" class="flex flex-col gap-2">
				<p class="font-semibold">{{ t('keys.changed') }}</p>
				<Button
					size="sm"
					variant="soft"
					class="self-start"
					@click="showNew"
				>
					{{ t('keys.showNew') }}
				</Button>
			</div>
			<OrgFailure v-else-if="failure" :failure="failure" />
			<Button
				v-if="isReady"
				size="sm"
				variant="outline"
				class="self-start"
				:loading="busy"
				@click="submit"
			>
				{{ action }}
			</Button>
		</div>
	</Alert>
</template>
