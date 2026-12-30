<script lang="ts" setup>
	import { computed, nextTick, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Eye, KeyRound, LifeBuoy, Trash2 } from '@lucide/vue';
	import type { OrgDto } from '@wirelock/client';
	import { Badge, Button, Field, Input } from '@wirecore/wirelayer-vue';
	import ConfirmDialog from './ConfirmDialog.vue';
	import OrgFailure from './OrgFailure.vue';
	import ProvisionerRow from './ProvisionerRow.vue';
	import SettingsRow from '@@/components/page/settings/SettingsRow.vue';
	import { useOrg } from '@@/composables/useOrg';
	import { useSync } from '@@/composables/useSync';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { abandoned } from '@@/utils/orgSettings';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const props = defineProps<{
		org: OrgDto;
		// The name and the end of the organisation come from WireCloud
		cloud: boolean;
	}>();
	// Asked for by the view, which is still there once the organisation is gone
	// `left`: the button with the focus is gone
	const emit = defineEmits<{ delete: []; left: [] }>();

	const { t } = useI18n();
	const { stale } = useSync();
	const {
		warnings,
		rename,
		setSeeAll,
		setRecovery,
		replaceOrgKey,
		replaceTeamKey,
	} = useOrg();

	const name = ref(props.org.name);
	// Somebody else can have renamed it
	watch(
		() => props.org.name,
		(now, before) => {
			if (name.value === before) name.value = now;
		}
	);
	const isRenamed = computed(
		() => !!name.value.trim() && name.value.trim() !== props.org.name
	);
	const busy = ref(false);
	const failure = shallowRef<Failure>();
	async function save() {
		if (busy.value || !isRenamed.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			await rename(props.org.id, name.value.trim());
			notify({ title: t('orgSettings.renamed'), type: 'success' });
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error, 'create');
		} finally {
			busy.value = false;
		}
	}

	const seesAll = computed(() => props.org.adminsSeeAll);
	const lost = computed(() =>
		abandoned(props.org, stale.value, warnings.value)
	);
	const lostTeams = computed(() =>
		(props.org.teams ?? []).filter(({ id }) =>
			lost.value.teams.includes(id)
		)
	);
	interface Asked {
		title: string;
		texts: string[];
		submit: string;
		danger?: boolean;
		task: (accepted?: string[]) => Promise<unknown>;
		done: string;
		// The id of the organisation or team whose key it is
		replaces?: string;
	}
	const asked = shallowRef<Asked>();
	function done() {
		const now = asked.value;
		asked.value = undefined;
		if (!now) return;
		notify({ title: now.done, type: 'success' });
		replaced.value = now.replaces;
	}
	// Its row goes with the next sync, and the button which has the focus with it
	const replaced = ref<string>();
	watch([lost, replaced], async ([{ org, teams }, id]) => {
		if (!id || (id === props.org.id ? org : teams.includes(id))) return;
		replaced.value = undefined;
		await nextTick();
		const at = document.activeElement;
		if (!at || at === document.body || at.closest('[role=alertdialog]'))
			emit('left');
	});
	function askPolicy() {
		const { id, recovery } = props.org;
		const isOn = !seesAll.value;
		asked.value = {
			title: t(isOn ? 'orgSettings.onTitle' : 'orgSettings.offTitle'),
			texts: isOn
				? [t('orgSettings.onText')]
				: [
						t('orgSettings.offText'),
						t('orgSettings.offManager'),
						...(recovery ? [t('orgSettings.offRecovery')] : []),
						t('orgSettings.offProvisioner'),
					],
			submit: t(isOn ? 'orgSettings.on' : 'orgSettings.off'),
			task: (accepted) => setSeeAll(id, isOn, accepted),
			done: t('orgSettings.saved'),
		};
	}
	function askRecovery() {
		const { id, recovery } = props.org;
		asked.value = {
			title: t(
				recovery
					? 'orgSettings.recoveryOffTitle'
					: 'orgSettings.recoveryOnTitle'
			),
			texts: recovery
				? [t('orgSettings.recoveryOffText')]
				: [
						t('orgSettings.recoveryHow'),
						t('orgSettings.recoveryTake'),
						t('orgSettings.recoveryAsks'),
					],
			submit: t(recovery ? 'orgSettings.off' : 'orgSettings.on'),
			task: () => setRecovery(id, !recovery),
			done: t('orgSettings.saved'),
		};
	}
	function askOrgKey() {
		const { id } = props.org;
		asked.value = {
			title: t('orgSettings.orgKeyTitle'),
			texts: [
				t('orgSettings.orgKeyText'),
				t('orgSettings.keyAsks'),
				t('orgSettings.keySure'),
			],
			submit: t('orgSettings.replace'),
			danger: true,
			task: () => replaceOrgKey(id),
			done: t('orgSettings.replaced'),
			replaces: id,
		};
	}
	function askTeamKey(team: string, teamName: string) {
		const { id } = props.org;
		asked.value = {
			title: t('orgSettings.teamKeyTitle', { name: teamName }),
			texts: [t('orgSettings.teamKeyText'), t('orgSettings.keySure')],
			submit: t('orgSettings.replace'),
			danger: true,
			task: () => replaceTeamKey(id, team),
			done: t('orgSettings.replaced'),
			replaces: team,
		};
	}
</script>

<template>
	<div class="flex flex-col gap-5 pt-4">
		<form v-if="!cloud" class="flex flex-col gap-3" @submit.prevent="save">
			<div class="flex flex-wrap items-end gap-3">
				<Field
					class="min-w-0 flex-[0_1_320px]"
					:label="t('orgSettings.name')"
				>
					<Input
						v-model="name"
						autocomplete="off"
						spellcheck="false"
					/>
				</Field>
				<Button type="submit" :loading="busy" :disabled="!isRenamed">
					{{ t('common.save') }}
				</Button>
			</div>
			<OrgFailure v-if="failure" :failure="failure" />
		</form>
		<SettingsRow
			:icon="Eye"
			:title="t('orgSettings.seeAll')"
			:text="
				t(org.orgKey ? 'orgSettings.seeAllText' : 'orgError.noOrgKey')
			"
		>
			<Badge :variant="seesAll ? 'success' : undefined">
				{{ t(seesAll ? 'orgSettings.isOn' : 'orgSettings.isOff') }}
			</Badge>
			<Button
				variant="outline"
				size="sm"
				:disabled="!org.orgKey"
				:aria-label="
					t(seesAll ? 'orgSettings.offLabel' : 'orgSettings.onLabel')
				"
				@click="askPolicy"
			>
				{{ t(seesAll ? 'orgSettings.off' : 'orgSettings.on') }}
			</Button>
		</SettingsRow>
		<SettingsRow
			:icon="LifeBuoy"
			:title="t('orgSettings.recovery')"
			:text="
				t(
					seesAll
						? 'orgSettings.recoveryText'
						: 'orgSettings.recoveryNeeds'
				)
			"
		>
			<Badge :variant="org.recovery ? 'success' : undefined">
				{{ t(org.recovery ? 'orgSettings.isOn' : 'orgSettings.isOff') }}
			</Badge>
			<Button
				variant="outline"
				size="sm"
				:disabled="!org.orgKey || (!seesAll && !org.recovery)"
				:aria-label="
					t(
						org.recovery
							? 'orgSettings.recoveryOffLabel'
							: 'orgSettings.recoveryOnLabel'
					)
				"
				@click="askRecovery"
			>
				{{ t(org.recovery ? 'orgSettings.off' : 'orgSettings.on') }}
			</Button>
		</SettingsRow>
		<ProvisionerRow :org="org" @left="emit('left')" />
		<SettingsRow
			v-if="lost.org"
			:icon="KeyRound"
			:title="t('orgSettings.orgKeyLost')"
			:text="t('orgSettings.keyLostText')"
		>
			<Button variant="outline" size="sm" @click="askOrgKey">
				{{ t('orgSettings.replace') }}
			</Button>
		</SettingsRow>
		<SettingsRow
			v-for="team in lostTeams"
			:key="team.id"
			:icon="KeyRound"
			:title="t('orgSettings.teamKeyLost', { name: team.name })"
			:text="t('orgSettings.keyLostText')"
		>
			<Button
				variant="outline"
				size="sm"
				:aria-label="t('orgSettings.replaceOf', { name: team.name })"
				@click="askTeamKey(team.id, team.name)"
			>
				{{ t('orgSettings.replace') }}
			</Button>
		</SettingsRow>
		<SettingsRow
			v-if="org.role === 'owner' && !cloud"
			:icon="Trash2"
			:title="t('orgSettings.deleteName')"
			:text="t('orgSettings.deleteAbout')"
		>
			<Button
				variant="text"
				size="sm"
				class="text-danger"
				:aria-label="t('orgSettings.deleteName')"
				@click="emit('delete')"
			>
				{{ t('orgSettings.delete') }}
			</Button>
		</SettingsRow>

		<ConfirmDialog
			v-if="asked"
			open
			:title="asked.title"
			:texts="asked.texts"
			:submit="asked.submit"
			:danger="asked.danger"
			:task="asked.task"
			@update:open="!$event && (asked = undefined)"
			@done="done"
		/>
	</div>
</template>
