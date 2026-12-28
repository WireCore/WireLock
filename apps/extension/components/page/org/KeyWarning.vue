<script lang="ts" setup>
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import FingerprintLine from './FingerprintLine.vue';
	import LostKeyActions from './LostKeyActions.vue';
	import OrgFailure from './OrgFailure.vue';
	import { canAccept, useOrg } from '@@/composables/useOrg';
	import { useSync } from '@@/composables/useSync';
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
		// It is the provisioner, as the server says too
		service?: boolean;
		// `@accepted`. The warning is gone by then, and with it what it could emit.
		onAccepted: () => void;
	}>();

	const { t } = useI18n();
	const { orgs, accept, keysOf, vaultOf } = useOrg();
	const { pendingCount } = useSync();

	const shown = shallowRef(props.warning);
	const textOf = (warning: OrgWarning) =>
		JSON.stringify([
			...[warning.key, warning.vault, warning.reason],
			...[warning.team, warning.sent],
		]);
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

	const vault = shallowRef<Awaited<ReturnType<typeof vaultOf>>>();
	watch(
		[shown, pendingCount],
		async ([now]) => {
			// Without the name, its id shows
			const found = await vaultOf(now).catch((error: unknown) => {
				report(error);
				return { name: undefined, called: undefined, waiting: 0 };
			});
			if (now === shown.value) vault.value = found;
		},
		{ immediate: true }
	);

	// Unlike that of a person, its key never changes: there is nothing to accept
	const isForged = computed(
		() =>
			shown.value.reason === 'forged' ||
			(!!props.service && shown.value.reason === 'changed')
	);
	const mayAccept = computed(() => !isForged.value && canAccept(shown.value));
	const variant = computed(() => {
		const { reason, member, key } = shown.value;
		if (isForged.value) return 'forged';
		if (reason === 'changed')
			return member
				? key
					? 'changedMember'
					: 'twoKeys'
				: key
					? 'changedOrg'
					: 'orgGone';
		if (reason === 'confirm')
			return props.service
				? 'confirmService'
				: member
					? 'confirmMember'
					: 'confirmOrg';
		if (reason === 'unusable')
			return props.service
				? 'unusableService'
				: member
					? 'unusableMember'
					: 'unusableOrg';
		if (reason === 'stranger')
			return shown.value.team ? 'strangerTeam' : 'strangerVault';
		return reason === 'own' && !key ? 'ownGone' : reason;
	});
	const team = computed(() => {
		const { team, org: id } = shown.value;
		const { teams } = orgs.value.find((one) => one.id === id) ?? {};
		return (
			team &&
			(teams?.find((one) => one.id === team.id)?.name ??
				team.id.slice(0, 8))
		);
	});
	const who = computed(
		() =>
			team.value ??
			(props.service
				? t('provisioner.name')
				: props.name || t('keys.member'))
	);
	const texts = computed(() => ({
		title: t(`warning.${variant.value}.title`, { name: who.value }),
		text: t(`warning.${variant.value}.text`),
		todo: t(`warning.${variant.value}.todo`),
		result: mayAccept.value ? t(`warning.${variant.value}.result`) : '',
	}));
	const isReady = computed(
		() =>
			!isOutdated.value &&
			mayAccept.value &&
			!!prints.value &&
			(!shown.value.vault || !!vault.value) &&
			!shown.value.key === !prints.value.shown
	);
	const action = computed(() =>
		shown.value.reason === 'stranger'
			? t('keys.acceptStranger')
			: shown.value.vault
				? t('keys.acceptVault')
				: shown.value.key
					? t('keys.accept')
					: t('keys.makeNew')
	);

	// The own key does not open, and an admin can still give it back: only after a recovery
	const lostIn = computed(() => {
		const { reason, org: id } = props.warning;
		const org = orgs.value.find((one) => one.id === id);
		const isLost =
			reason === 'sealed' ||
			reason === 'released' ||
			(reason === 'closed' && org?.key?.from !== undefined);
		return isLost ? org : undefined;
	});

	// Several can have the same button
	const whose = computed(() => {
		const { reason, member, vault: about, org } = shown.value;
		const key = about
			? (vault.value?.name ?? about.id.slice(0, 8))
			: member || team.value
				? who.value
				: t(['own', 'pins'].includes(reason) ? 'keys.own' : 'keys.org');
		const name = orgs.value.find(({ id }) => id === org)?.name ?? '';
		return `${key}, ${name}`;
	});

	const busy = ref(false);
	// It waits for a pass over the keys, which can take minutes
	const isSlow = ref(false);
	async function submit() {
		if (busy.value || !isReady.value) return;
		busy.value = true;
		const timer = setTimeout(() => (isSlow.value = true), 1500);
		failure.value = undefined;
		try {
			await accept(shown.value);
			notify({ title: t('keys.accepted'), type: 'success' });
			props.onAccepted();
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error);
		} finally {
			clearTimeout(timer);
			isSlow.value = false;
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
			<template v-if="shown.vault && vault">
				<p class="wrap-anywhere">
					{{
						vault.name
							? t('keys.vaultLast', { name: vault.name })
							: t('keys.vaultUnknown', {
									id: shown.vault.id.slice(0, 8),
								})
					}}
				</p>
				<p v-if="vault.called" class="wrap-anywhere">
					{{ t('keys.vaultCalled', { name: vault.called }) }}
				</p>
				<p v-if="vault.waiting > 0">
					{{
						t(
							'keys.vaultWaiting',
							{ n: vault.waiting },
							vault.waiting
						)
					}}
				</p>
			</template>
			<p v-if="shown.member && !service" class="text-muted text-[13px]">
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
				:aria-label="t('keys.actionOf', { action, whose })"
				@click="submit"
			>
				{{ action }}
			</Button>
			<LostKeyActions v-if="lostIn" :org="lostIn" :on-gone="onAccepted" />
			<p v-if="isSlow" role="status">{{ t('keys.slow') }}</p>
		</div>
	</Alert>
</template>
