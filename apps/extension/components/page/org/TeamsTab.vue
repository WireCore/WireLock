<script lang="ts" setup>
	import { computed, nextTick, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { MemberDto, OrgDto } from '@wirelock/client';
	import { Badge, Button } from '@wirecore/wirelayer-vue';
	import ConfirmDialog from './ConfirmDialog.vue';
	import ShareDialog from './ShareDialog.vue';
	import TeamDialog from './TeamDialog.vue';
	import VaultsConcerned from './VaultsConcerned.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { useServer } from '@@/composables/useServer';
	import { useSync } from '@@/composables/useSync';
	import { memberName } from '@@/utils/orgs';
	import { abandoned } from '@@/utils/orgSettings';
	import { canRenew } from '@@/utils/orgTeams';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';
	import type { Vault } from '@@/types/items';

	const props = defineProps<{
		org: OrgDto;
		known: Awaited<ReturnType<ReturnType<typeof useOrg>['look']>>;
		// WireCloud decides who is in them
		cloud: boolean;
	}>();
	// The button with the focus is gone
	const emit = defineEmits<{ left: [] }>();

	const { t, locale } = useI18n();
	const { status } = useServer();
	const { stale, warnings } = useSync();
	const { vaults, mayIn } = useItems();
	const own = useOrg();

	type Team = NonNullable<OrgDto['teams']>[number];
	const teams = computed(() =>
		[...(props.org.teams ?? [])].sort((a, b) =>
			a.name.localeCompare(b.name)
		)
	);
	const mayEdit = computed(() => props.org.role !== 'member' && !props.cloud);

	const people = shallowRef<MemberDto[]>();
	watch(
		() => status.value.syncedAt,
		async () => {
			people.value =
				(await own.members(props.org.id).catch(report)) ?? people.value;
		},
		{ immediate: true }
	);
	const SHOWN = 5;
	const byId = computed(
		() => new Map(people.value?.map((one) => [one.id, one]))
	);
	function namesOf({ members }: Team): string {
		if (members.length === 0) return t('team.nobody');
		if (!people.value) return t('member.found', members.length);
		const names = members
			.slice(0, SHOWN)
			.map((id) => memberName(byId.value.get(id)) ?? t('share.unknown'));
		const rest = members.length - SHOWN;
		return new Intl.ListFormat(locale.value).format([
			...names,
			...(rest > 0 ? [t('rights.more', { n: rest })] : []),
		]);
	}
	function stateOf(team: Team) {
		const { key, own, members } = team;
		if (!key) return t('member.none');
		if (key.stale)
			return people.value &&
				!canRenew(props.org, people.value, team, members)
				? t('team.stuck')
				: t('team.renewing');
		return !own && members.includes(props.org.memberId)
			? t('org.waiting')
			: t('orgVault.current');
	}
	const lost = computed(
		() => abandoned(props.org, stale.value, warnings.value).teams
	);

	// `id` missing: a new one
	const editing = shallowRef<{ id?: string }>();
	const sharing = shallowRef<Vault>();

	interface Asked {
		action: 'delete' | 'leave' | 'replace';
		id: string;
		name: string;
		// Only its vaults are named
		ids?: string[];
		isAll?: boolean;
	}
	const asked = shallowRef<Asked>();
	async function ask(action: Asked['action'], { id, name }: Team) {
		editing.value = undefined;
		// The dialog before gives the focus back first
		await nextTick();
		const now: Asked = { action, id, name };
		asked.value = now;
		if (action === 'replace') return;
		const found = await own
			.vaultsWithTeam(props.org.id, id)
			.catch((error: unknown) => {
				report(error);
				return { ids: [], isAll: false };
			});
		if (asked.value === now) asked.value = { ...now, ...found };
	}
	function askAbout(action: 'delete' | 'leave') {
		const team = teams.value.find(({ id }) => id === editing.value?.id);
		if (team) void ask(action, team);
	}
	const texts = computed(() => {
		if (!asked.value) return undefined;
		const { action, name, id } = asked.value;
		const { org } = props;
		const all = {
			delete: {
				title: t('team.deleteTitle', { name }),
				texts: [t('team.deleteText')],
				submit: t('team.delete'),
				task: () => own.removeTeam(id),
				done: t('team.deleted'),
			},
			leave: {
				title: t('team.leaveTitle', { name }),
				texts: [t('team.leaveText')],
				submit: t('team.leave'),
				task: (accepted?: string[]) =>
					own.leaveTeam(org.id, id, accepted),
				done: t('team.left', { name }),
			},
			replace: {
				title: t('orgSettings.teamKeyTitle', { name }),
				texts: [t('orgSettings.teamKeyText'), t('orgSettings.keySure')],
				submit: t('orgSettings.replace'),
				task: () => own.replaceTeamKey(org.id, id),
				done: t('orgSettings.replaced'),
			},
		};
		return new Map(Object.entries(all)).get(action);
	});
	async function done() {
		notify({ title: texts.value!.done, type: 'success' });
		await nextTick();
		emit('left');
	}
	// Where its access can be taken away: as far as this person manages them
	const managed = (ids: string[] = []) =>
		vaults.value.filter(
			({ id }) => ids.includes(id) && mayIn(id, 'manage')
		);
	async function manage(id: string) {
		asked.value = undefined;
		await nextTick();
		editing.value = { id };
	}
	async function share(vault: Vault) {
		asked.value = undefined;
		await nextTick();
		sharing.value = vault;
	}

	const head = 'py-2 pr-4 font-medium';
	const cell = 'py-2.5 pr-4 wrap-anywhere';
</script>

<template>
	<div class="flex flex-col gap-4 pt-4">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<p class="text-muted min-w-0 flex-[1_1_260px] text-pretty">
				{{ t('team.text') }}
			</p>
			<Button v-if="mayEdit" @click="editing = {}">
				{{ t('team.create') }}
			</Button>
		</div>
		<p v-if="teams.length === 0" class="text-muted">
			{{ t('team.none') }}
		</p>
		<div v-else class="relative overflow-x-auto">
			<table class="w-full min-w-[560px] text-left">
				<thead class="text-muted text-[13px]">
					<tr class="border-line border-b">
						<th scope="col" :class="head">
							{{ t('orgInvite.team') }}
						</th>
						<th scope="col" :class="head">{{ t('member.tab') }}</th>
						<th scope="col" :class="head">{{ t('member.key') }}</th>
						<th scope="col" class="py-2">
							<span class="sr-only">
								{{ t('member.actions') }}
							</span>
						</th>
					</tr>
				</thead>
				<tbody>
					<tr
						v-for="team in teams"
						:key="team.id"
						data-team
						class="border-line border-b"
					>
						<td :class="cell" class="font-semibold">
							{{ team.name }}
						</td>
						<td :class="cell">{{ namesOf(team) }}</td>
						<td :class="cell">
							<Badge
								:variant="team.key?.stale ? 'warn' : undefined"
							>
								{{ stateOf(team) }}
							</Badge>
							<Button
								v-if="lost.includes(team.id)"
								variant="link"
								size="sm"
								:aria-label="
									t('orgSettings.replaceOf', {
										name: team.name,
									})
								"
								@click="ask('replace', team)"
							>
								{{ t('orgSettings.replace') }}
							</Button>
						</td>
						<td class="py-1.5 text-right whitespace-nowrap">
							<Button
								variant="text"
								size="sm"
								:aria-label="
									t(
										mayEdit
											? 'team.manageOf'
											: 'team.viewOf',
										{ name: team.name }
									)
								"
								@click="editing = { id: team.id }"
							>
								{{
									t(mayEdit ? 'member.manage' : 'member.view')
								}}
							</Button>
						</td>
					</tr>
				</tbody>
			</table>
		</div>

		<TeamDialog
			v-if="editing"
			open
			:org="org"
			:team="editing.id"
			:known="known"
			:cloud="cloud"
			:lost="!!editing.id && lost.includes(editing.id)"
			@update:open="!$event && (editing = undefined)"
			@delete="askAbout('delete')"
			@leave="askAbout('leave')"
		/>
		<ConfirmDialog
			v-if="asked && texts"
			open
			:title="texts.title"
			:texts="texts.texts"
			:submit="texts.submit"
			danger
			:task="texts.task"
			@update:open="!$event && (asked = undefined)"
			@done="done"
		>
			<template #default="{ failure }">
				<VaultsConcerned
					v-if="asked.action !== 'replace'"
					:ids="asked.ids"
					:is-all="asked.isAll"
				/>
				<!-- Somebody has the key, but no owner or admin -->
				<Button
					v-else-if="
						mayEdit && failure?.text === 'orgError.teamHasHolder'
					"
					type="button"
					variant="outline"
					class="self-start"
					@click="manage(asked.id)"
				>
					{{ t('team.manageOf', { name: asked.name }) }}
				</Button>
				<div
					v-if="asked.action === 'delete'"
					class="flex flex-col items-start gap-1"
				>
					<Button
						v-for="vault in managed([
							...(asked.ids ?? []),
							...(failure?.vaults ?? []),
						])"
						:key="vault.id"
						variant="link"
						type="button"
						@click="share(vault)"
					>
						{{ t('team.shareOf', { name: vault.name }) }}
					</Button>
				</div>
			</template>
		</ConfirmDialog>
		<ShareDialog
			v-if="sharing"
			open
			:vault="sharing"
			@update:open="!$event && (sharing = undefined)"
		/>
	</div>
</template>
