<script lang="ts" setup>
	import {
		computed,
		inject,
		nextTick,
		onMounted,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { MemberDto, OrgDto } from '@wirelock/client';
	import {
		Alert,
		Badge,
		Button,
		Checkbox,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import OrgFailure from './OrgFailure.vue';
	import TeamPicker from './TeamPicker.vue';
	import VaultsConcerned from './VaultsConcerned.vue';
	import { useOrg } from '@@/composables/useOrg';
	import { useRowLimit } from '@@/composables/useRowLimit';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { memberName } from '@@/utils/orgs';
	import { canRenew, type TeamDone } from '@@/utils/orgTeams';
	import { ORG } from '@@/utils/pins';
	import { report } from '@@/utils/report';
	import type { PublicKey } from '@@/utils/sharedKeys';
	import { notify } from '@@/utils/toast';

	// One team: all of its members, and for owners and admins its name and who is in it.
	// Without `team` a new one.
	const open = defineModel<boolean>('open', { required: true });
	const props = defineProps<{
		org: OrgDto;
		team?: string;
		known: Awaited<ReturnType<ReturnType<typeof useOrg>['look']>>;
		// WireCloud decides who is in it
		cloud: boolean;
		// Its key is gone: see `abandoned`
		lost: boolean;
	}>();
	const emit = defineEmits<{ delete: []; leave: [] }>();

	const { t, locale } = useI18n();
	const { members, saveTeam, vaultsWithTeam, waitingFor, warnings } =
		useOrg();
	const toPage = inject<((view: 'keys') => void) | null>('toPage', null);

	const mayEdit = computed(() => props.org.role !== 'member' && !props.cloud);
	const teamId = ref(props.team);
	// As the server has it now
	const team = computed(() =>
		props.org.teams?.find(({ id }) => id === teamId.value)
	);

	const people = shallowRef<MemberDto[]>();
	const waiting = shallowRef<string[]>([]);
	const loadFailure = shallowRef<Failure>();
	async function read() {
		try {
			people.value = await members(props.org.id);
			loadFailure.value = undefined;
		} catch (error) {
			report(error);
			if (!people.value) loadFailure.value = orgFailureOf(error);
			return;
		}
		await readWaiting();
	}
	// Only the holders of its key are told
	async function readWaiting() {
		const { id, requests } = props.org;
		const found =
			teamId.value && requests
				? await waitingFor(id, teamId.value).catch(report)
				: [];
		waiting.value = found ?? [];
	}
	// Somebody can get the key at any time
	watch(() => props.org, readWaiting);
	onMounted(async () => {
		await read();
		// It was not there when the dialog opened
		if (!props.team) void focusOn('[data-autofocus]');
	});

	// Asked for once somebody is to come or go
	const vaults = shallowRef<{ ids: string[]; isAll: boolean }>();
	let asked = false;
	async function askVaults() {
		if (asked || !teamId.value) return;
		asked = true;
		vaults.value = await vaultsWithTeam(props.org.id, teamId.value).catch(
			(error: unknown) => {
				report(error);
				return { ids: [], isAll: false };
			}
		);
	}

	const name = ref(team.value?.name ?? '');
	const isIn = ref(true);
	// With the key which was shown
	const added = shallowRef<{ id: string; key?: PublicKey }[]>([]);
	const removed = shallowRef<string[]>([]);
	watch([added, removed], () => void askVaults());

	const personOf = (id: string) => people.value?.find((one) => one.id === id);
	const nameOf = (id: string) =>
		memberName(personOf(id)) ?? t('share.unknown');
	interface Row {
		id: string;
		name: string;
		email?: string;
		badge?: string;
		mark?: 'isNew' | 'isLeaving';
	}
	const rows = computed((): Row[] => {
		const row = (id: string, isNew = false): Row => {
			const { name, email, key } = personOf(id) ?? {};
			const isMe = id === props.org.memberId;
			const waits =
				waiting.value.includes(id) ||
				(isMe && !!team.value?.key && !team.value.own);
			const mark = isNew
				? 'isNew'
				: removed.value.includes(id)
					? 'isLeaving'
					: undefined;
			return {
				...{ id, name: nameOf(id), email: name && email, mark },
				badge: mark
					? t(mark === 'isNew' ? 'team.isNew' : 'team.isLeaving')
					: !key
						? t('member.none')
						: waits
							? t('org.waiting')
							: isMe
								? t('member.you')
								: undefined,
			};
		};
		const { memberId } = props.org;
		return [
			// After a lost answer somebody can be in it already
			...added.value
				.filter(({ id }) => !team.value?.members.includes(id))
				.map(({ id }) => row(id, true)),
			...(!teamId.value && isIn.value ? [row(memberId, true)] : []),
			...(team.value?.members ?? [])
				.map((id) => row(id))
				.sort((a, b) => a.name.localeCompare(b.name)),
		];
	});
	const { limit, more } = useRowLimit([]);
	// They have a key of their own, but not yet the one of the team
	const isWaitingForKeys = computed(
		() =>
			added.value.some(({ key }) => key) ||
			waiting.value.length > 0 ||
			(!!team.value?.key &&
				!team.value.own &&
				team.value.members.includes(props.org.memberId))
	);
	const isWithoutKey = computed(() =>
		rows.value.some(({ id, mark }) => {
			const person = personOf(id);
			return mark !== 'isLeaving' && !!person && !person.key;
		})
	);

	const root = useTemplateRef<HTMLElement>('root');
	async function focusOn(selector: string) {
		await nextTick();
		root.value?.querySelector<HTMLElement>(selector)?.focus();
	}
	function add(person: { id: string; key?: PublicKey }) {
		added.value = [person, ...added.value];
		void focusOn('[data-who] input');
	}
	// Whom one can add
	const free = computed(() =>
		(people.value ?? []).filter(
			({ id, ending }) =>
				!ending &&
				!rows.value.some((row) => row.id === id) &&
				// In a new team this is the checkbox
				(!!teamId.value || id !== props.org.memberId)
		)
	);

	// Whether the team as it shows here gets its new key by itself
	const renews = computed(() =>
		canRenew(
			...([props.org, people.value ?? [], team.value] as const),
			rows.value.flatMap(({ id, mark }) =>
				mark === 'isLeaving' ? [] : [id]
			)
		)
	);
	const isStuck = computed(
		() =>
			!renews.value &&
			(!!team.value?.key?.stale || removed.value.length > 0)
	);
	// Shown with the button: no pin is needed for oneself
	const me = computed(() => {
		const { id, key } =
			free.value.find((one) => one.id === props.org.memberId) ?? {};
		return id && key ? { id, key } : undefined;
	});
	async function addMe({ id, key }: { id: string; key: PublicKey }) {
		const { keyId, publicKey } = key;
		added.value = [{ id, key: { keyId, publicKey } }, ...added.value];
		await focusOn('[type=submit]');
	}
	function toggle({ id, mark }: Row) {
		if (mark === 'isNew') {
			if (id === props.org.memberId && !teamId.value) isIn.value = false;
			added.value = added.value.filter((one) => one.id !== id);
			void focusOn('[data-who] input');
		} else
			removed.value =
				mark === 'isLeaving'
					? removed.value.filter((one) => one !== id)
					: [...removed.value, id];
	}

	// Else nobody would hold the key: the organisation gets it only with a key which
	// this person has compared
	const needsMe = computed(() => {
		const { adminsSeeAll, orgKey } = props.org;
		return !(
			adminsSeeAll &&
			orgKey &&
			!orgKey.stale &&
			props.known?.stateOf(ORG, orgKey) === 'compared'
		);
	});
	const toCompare = computed(() =>
		warnings.value.some((w) => w.org === props.org.id && !w.member && w.key)
	);
	const isRenamed = computed(
		() => name.value.trim() !== (team.value?.name ?? '')
	);
	const valid = computed(
		() =>
			!!name.value.trim() &&
			(teamId.value
				? isRenamed.value ||
					added.value.length + removed.value.length > 0
				: isIn.value || !needsMe.value)
	);

	const busy = ref(false);
	const failure = shallowRef<Failure>();
	// After a failure: what the server has taken, and what is left
	const steps = shallowRef<{ done: string[]; open: string[] }>();
	const listed = (names: string[]) =>
		new Intl.ListFormat(locale.value).format(names);
	// One for the whole dialog: a second try makes no second team
	let save: ReturnType<typeof saveTeam> | undefined;
	function stepsOf(done: TeamDone, isMade: boolean) {
		const named = (ids: string[], text: string) =>
			ids.map((id) => t(text, { name: nameOf(id) }));
		const isLeft = (list: string[]) => (id: string) => !list.includes(id);
		const all = added.value.map(({ id }) => id);
		return {
			done: [
				...(isMade ? [t('team.stepMade')] : []),
				...(done.isRenamed ? [t('team.stepName')] : []),
				...named(done.removed, 'team.stepRemove'),
				...named(done.added, 'team.stepAdd'),
			],
			open: [
				...(teamId.value && isRenamed.value && !done.isRenamed
					? [t('team.stepName')]
					: []),
				...named(
					removed.value.filter(isLeft(done.removed)),
					'team.stepRemove'
				),
				...named(all.filter(isLeft(done.added)), 'team.stepAdd'),
			],
		};
	}
	async function submit() {
		if (busy.value || !valid.value) return;
		busy.value = true;
		const accepted = failure.value?.unsent;
		failure.value = steps.value = undefined;
		const isNew = !teamId.value;
		const typed = name.value.trim();
		try {
			save ??= saveTeam(props.org.id, teamId.value);
			const change = {
				...(isNew || isRenamed.value ? { name: typed } : {}),
				isIn: isIn.value,
				...{ added: added.value, removed: removed.value },
			};
			const { id, done, error } = await save(change, accepted);
			if (!error) {
				notify({
					title: t(isNew ? 'team.created' : 'team.saved'),
					type: 'success',
				});
				open.value = false;
				return;
			}
			report(error);
			failure.value = orgFailureOf(error, id ? 'team' : 'newTeam');
			const now = stepsOf(done, isNew && !!id);
			if (now.done.length > 0) steps.value = now;
			teamId.value = id;
			added.value = added.value.filter(
				(one) => !done.added.includes(one.id)
			);
			removed.value = removed.value.filter(
				(one) => !done.removed.includes(one)
			);
			await read();
			// Another key than the one which was shown: it has to be looked at first
			added.value = added.value.filter(
				({ id, key }) => personOf(id)?.key?.publicKey === key?.publicKey
			);
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error, 'team');
		} finally {
			busy.value = false;
		}
	}
	function compare() {
		open.value = false;
		toPage?.('keys');
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="
				team
					? t('rights.team', { name: team.name })
					: t('team.newTitle', { org: org.name })
			"
			:close-label="t('common.close')"
			:closable="!busy"
			size="lg"
			title-position="header"
			class="wrap-anywhere"
		>
			<form
				ref="root"
				class="flex flex-col gap-5"
				@submit.prevent="submit"
			>
				<OrgFailure v-if="loadFailure" :failure="loadFailure" />
				<p v-else-if="!people" role="status" class="text-muted">
					{{ t('loading') }}
				</p>
				<template v-else>
					<Field v-if="mayEdit" :label="t('org.name')">
						<Input
							v-model="name"
							:data-autofocus="team ? undefined : ''"
							autocomplete="off"
							:maxlength="255"
							:disabled="busy"
						/>
					</Field>
					<Alert
						v-if="team && !team.key"
						:status="lost ? 'warn' : 'info'"
						role="status"
					>
						{{
							t(
								lost
									? 'team.lostKey'
									: org.adminsSeeAll
										? 'team.firstKey'
										: 'team.firstKeyIn'
							)
						}}
					</Alert>
					<Alert v-if="team?.key?.stale" status="info" role="status">
						{{ t('team.renewingText') }}
						{{ renews ? t('team.renewsItself') : '' }}
					</Alert>
					<template v-if="mayEdit">
						<div v-if="!teamId" class="flex flex-col gap-2">
							<Checkbox v-model:checked="isIn" :disabled="busy">
								{{ t('team.selfIn') }}
							</Checkbox>
							<Alert
								v-if="needsMe && !isIn"
								status="warn"
								role="status"
							>
								{{ t('team.needsYou') }}
								<template v-if="toCompare && toPage" #actions>
									<Button
										size="sm"
										variant="soft"
										type="button"
										@click="compare"
									>
										{{ t('orgVault.compare') }}
									</Button>
								</template>
							</Alert>
						</div>
						<TeamPicker
							:org="org"
							:known="known"
							:people="free"
							:disabled="busy"
							@add="add"
							@compare="toPage?.('keys')"
						/>
					</template>

					<section class="flex flex-col gap-1">
						<h3 class="font-semibold">{{ t('member.tab') }}</h3>
						<p v-if="rows.length === 0" class="text-muted">
							{{ t('team.nobody') }}
						</p>
						<ul
							v-else
							class="flex max-h-[34vh] flex-col overflow-y-auto"
						>
							<li
								v-for="row in rows.slice(0, limit)"
								:key="row.id"
								data-person
								class="border-line flex flex-wrap items-center gap-3 border-b py-2"
							>
								<div class="min-w-0 flex-[1_1_180px]">
									<div class="font-semibold">
										{{ row.name }}
									</div>
									<div
										v-if="row.email"
										class="text-muted text-[13px]"
									>
										{{ row.email }}
									</div>
								</div>
								<Badge
									v-if="row.badge"
									:variant="
										row.mark === 'isLeaving'
											? 'warn'
											: undefined
									"
								>
									{{ row.badge }}
								</Badge>
								<Button
									v-if="mayEdit"
									type="button"
									variant="text"
									size="sm"
									:disabled="busy"
									:aria-label="
										t(
											row.mark === 'isLeaving'
												? 'team.keepOf'
												: 'team.removeOf',
											{ name: row.name }
										)
									"
									@click="toggle(row)"
								>
									{{
										t(
											row.mark === 'isLeaving'
												? 'team.keep'
												: 'leaving.remove'
										)
									}}
								</Button>
							</li>
						</ul>
						<Button
							v-if="rows.length > limit"
							type="button"
							variant="outline"
							size="sm"
							class="self-start"
							@click="more"
						>
							{{ t('member.more') }}
						</Button>
						<p
							v-if="isWaitingForKeys"
							class="text-muted pt-1 text-[13px] text-pretty"
						>
							{{ t('team.keyFollows') }}
						</p>
						<p
							v-if="isWithoutKey"
							class="text-muted pt-1 text-[13px] text-pretty"
						>
							{{ t('team.noKeyYet') }}
						</p>
					</section>

					<div
						v-if="added.length + removed.length > 0"
						class="flex flex-col gap-3 text-pretty"
						data-follows
					>
						<p v-if="added.length > 0">{{ t('team.addedText') }}</p>
						<template v-if="removed.length > 0">
							<p>{{ t('share.renewedTeam') }}</p>
							<p>{{ t('share.staysKnown') }}</p>
							<p>
								{{ t('team.removedText') }}
								{{ renews ? t('team.renewsItself') : '' }}
							</p>
							<p v-if="removed.includes(org.memberId)">
								{{ t('team.leaveText') }}
							</p>
						</template>
						<VaultsConcerned
							v-if="teamId"
							:ids="vaults?.ids"
							:is-all="vaults?.isAll"
						/>
					</div>

					<Alert v-if="isStuck" status="warn" role="status">
						{{ t('team.needsManager') }}
						<template v-if="mayEdit && me" #actions>
							<Button
								size="sm"
								variant="soft"
								type="button"
								:disabled="busy"
								@click="addMe(me)"
							>
								{{ t('team.addMe') }}
							</Button>
						</template>
					</Alert>
					<Alert v-if="steps" status="warn" role="status">
						<p>
							{{
								t('team.stepsDone', {
									steps: listed(steps.done),
								})
							}}
						</p>
						<p v-if="steps.open.length > 0">
							{{
								t('team.stepsOpen', {
									steps: listed(steps.open),
								})
							}}
						</p>
					</Alert>
					<OrgFailure v-if="failure" :failure="failure" />

					<div class="flex flex-wrap items-center gap-2">
						<Button
							v-if="mayEdit && team"
							type="button"
							variant="text"
							class="text-danger"
							:disabled="busy"
							@click="emit('delete')"
						>
							{{ t('team.delete') }}
						</Button>
						<Button
							v-if="
								!mayEdit &&
								!cloud &&
								team?.members.includes(org.memberId)
							"
							type="button"
							variant="text"
							class="text-danger"
							@click="emit('leave')"
						>
							{{ t('team.leave') }}
						</Button>
						<span class="flex-1" />
						<Button
							type="button"
							variant="text"
							:disabled="busy"
							@click="open = false"
						>
							{{ t(mayEdit ? 'common.cancel' : 'common.close') }}
						</Button>
						<Button
							v-if="mayEdit"
							type="submit"
							:loading="busy"
							:disabled="!valid"
						>
							{{ t(teamId ? 'common.save' : 'org.make') }}
						</Button>
					</div>
				</template>
			</form>
		</DialogContent>
	</Dialog>
</template>
