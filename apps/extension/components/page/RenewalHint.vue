<script lang="ts" setup>
	import { computed, inject, nextTick, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button, Progress } from '@wirecore/wirelayer-vue';
	import WithdrawnTeams from './org/WithdrawnTeams.vue';
	import { useItems } from '@@/composables/useItems';
	import { useSync } from '@@/composables/useSync';
	import { hintOf } from '@@/utils/renew';
	import { report } from '@@/utils/report';
	import { failureOf } from '@@/utils/serverErrors';
	import { readOrgs } from '@@/utils/sharedKeys';
	import type { Vault } from '@@/types/items';

	// A vault whose key gets a successor: it goes by itself, so this only shows how far
	// it is, and what keeps it from going on
	const props = defineProps<{ vault: Vault }>();
	// The button is gone, and the focus with it
	const emit = defineEmits<{ left: []; share: [] }>();

	const { t, locale } = useI18n();
	const { stale, renewing, renewNow, warnings } = useSync();
	const toPage = inject<((view: 'keys') => void) | null>('toPage', null);

	const running = computed(() =>
		renewing.value?.vault === props.vault.id ? renewing.value : undefined
	);
	const hint = computed(() => hintOf(stale.value, props.vault.id));
	// Another try changes nothing about the others
	const canRetry = computed(
		() =>
			!!hint.value &&
			![
				...['right', 'confirm', 'changed'],
				...['unusable', 'stranger', 'unproven', 'withdrawn'],
			].includes(hint.value.reason)
	);

	// What it waits for, if this person can settle that
	const canCheck = computed(
		() =>
			['confirm', 'changed', 'unusable', 'stranger'].includes(
				hint.value?.reason ?? ''
			) && warnings.value.some(({ org }) => org === hint.value!.org)
	);

	const { mayIn } = useItems();
	const isForeign = computed(
		() =>
			hint.value?.kind === 'team' &&
			hint.value.reason === 'withdrawn' &&
			!mayIn(props.vault.id, 'manage')
	);

	// Settled where the vault is shared
	const isAtGrants = computed(() =>
		['unproven', 'withdrawn'].includes(hint.value?.reason ?? '')
	);

	// Those to which it cannot be verified that the vault is shared
	const teams = shallowRef<string[]>([]);
	watch(
		hint,
		async (now) => {
			const { orgs } = await readOrgs();
			const org = orgs.find(({ id }) => id === now?.org);
			if (now !== hint.value) return;
			teams.value = (org?.teams ?? [])
				.filter(({ id }) =>
					now?.kind === 'team'
						? id === now.id
						: now?.ids?.includes(id)
				)
				.map(({ name }) => name);
		},
		{ immediate: true }
	);
	const text = computed(() => {
		const { kind, reason, ids = [] } = hint.value!;
		if (kind === 'team' && reason === 'withdrawn')
			return t('renewal.withdrawnTeam', {
				team: teams.value[0] ?? t('share.unknownTeam'),
				vault: props.vault.name,
			});
		if (reason !== 'unproven' || teams.value.length === 0)
			return t(`renewal.${reason}`, { n: ids.length }, ids.length);
		const names = new Intl.ListFormat(locale.value).format(teams.value);
		return t('renewal.unprovenTeams', { names }, teams.value.length);
	});

	watch([running, hint], async () => {
		const hadFocus = !!document.activeElement?.closest('[data-renewal]');
		await nextTick();
		if (hadFocus && document.activeElement === document.body) emit('left');
	});

	const busy = ref(false);
	const failed = ref('');
	async function retry(org: string) {
		busy.value = true;
		failed.value = '';
		try {
			await renewNow(org);
		} catch (error) {
			report(error);
			const { text, n = 0 } = failureOf(error);
			failed.value = t(text, { n }, n);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Alert v-if="running" status="info" class="mx-6 mb-3">
		<Progress
			:value="running.done"
			:max="running.all || 1"
			:label="t('renewal.running', { name: vault.name })"
			:value-text="
				() =>
					t('renewal.progress', {
						done: running!.done,
						all: running!.all,
					})
			"
		/>
		<p class="mt-2">{{ t('renewal.runningText') }}</p>
	</Alert>
	<div v-else-if="hint && isForeign" class="mx-6 mb-3">
		<WithdrawnTeams :org="hint.org" :vault="vault.id" />
	</div>
	<Alert
		v-else-if="hint"
		status="warn"
		:title="t('renewal.open', { name: vault.name })"
		class="mx-6 mb-3"
	>
		<p>{{ text }}</p>
		<p v-if="failed" role="alert" class="mt-1">{{ failed }}</p>
		<Button
			v-if="canRetry"
			data-renewal
			size="sm"
			variant="soft"
			class="mt-2"
			:loading="busy"
			@click="retry(hint.org)"
		>
			{{ t('renewal.retry') }}
		</Button>
		<Button
			v-if="canCheck && toPage"
			size="sm"
			variant="soft"
			class="mt-2"
			@click="toPage('keys')"
		>
			{{ t('keys.check') }}
		</Button>
		<Button
			v-if="isAtGrants"
			size="sm"
			variant="soft"
			class="mt-2"
			@click="emit('share')"
		>
			{{ t('orgVault.look') }}
		</Button>
	</Alert>
</template>
