<script lang="ts" setup>
	import { computed, nextTick, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import ConfirmDialog from './ConfirmDialog.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { useSync } from '@@/composables/useSync';
	import { may } from '@@/utils/rights';
	import { notify } from '@@/utils/toast';

	// Teams whose key waits because this person has taken a vault from them, and the
	// server names it again. Only the vaults which they cannot share here: for the others
	// that is the way. `vault`: only this one.
	const props = defineProps<{ org: string; vault?: string }>();
	// The button is gone, and the focus with it
	const emit = defineEmits<{ left: [] }>();

	const { t } = useI18n();
	const { stale } = useSync();
	const { vaults } = useItems();
	const { orgs, allowTeam } = useOrg();

	interface Waiting {
		id: string;
		team: string;
		names: { team: string; vault: string };
	}
	const waiting = computed(() => {
		const teams = orgs.value.find(({ id }) => id === props.org)?.teams;
		return stale.value.flatMap((one): Waiting[] =>
			one.org !== props.org ||
			one.kind !== 'team' ||
			one.reason !== 'withdrawn'
				? []
				: (one.ids ?? []).flatMap((id) => {
						if (props.vault && id !== props.vault) return [];
						const here = vaults.value.find((v) => v.id === id);
						if (here && may(here, 'manage')) return [];
						const team =
							teams?.find((other) => other.id === one.id)?.name ??
							t('share.unknownTeam');
						const vault = here
							? t('renewal.named', { name: here.name })
							: t('renewal.byId', { id: id.slice(0, 8) });
						return [{ id, team: one.id, names: { team, vault } }];
					})
		);
	});
	watch(waiting, async () => {
		const hadFocus = !!document.activeElement?.closest('[data-renewal]');
		await nextTick();
		if (hadFocus && document.activeElement === document.body) emit('left');
	});

	const asked = shallowRef<Waiting>();
	function done() {
		notify({ title: t('renewal.allowed'), type: 'success' });
	}
</script>

<template>
	<Alert
		v-for="one in waiting"
		:key="`${one.team} ${one.id}`"
		status="warn"
		:title="t('renewal.teamOpen', { name: one.names.team })"
	>
		<p>{{ t('renewal.withdrawnMayNot', one.names) }}</p>
		<Button
			data-renewal
			size="sm"
			variant="soft"
			class="mt-2"
			@click="asked = one"
		>
			{{ t('renewal.allow') }}
		</Button>
	</Alert>
	<ConfirmDialog
		v-if="asked"
		open
		:title="t('renewal.allowTitle', asked.names)"
		:texts="[t('renewal.allowWhy'), t('renewal.allowText')]"
		:submit="t('renewal.allow')"
		:task="() => allowTeam(org, asked!.id, asked!.team)"
		@update:open="!$event && (asked = undefined)"
		@done="done"
	/>
</template>
