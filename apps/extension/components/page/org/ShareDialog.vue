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
	import type { Right } from '@wirelock/client';
	import { fingerprint } from '@wirelock/core';
	import {
		Alert,
		Badge,
		Button,
		Checkbox,
		Combobox,
		Dialog,
		DialogContent,
		Field,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import FingerprintLine from './FingerprintLine.vue';
	import OrgFailure from './OrgFailure.vue';
	import DiscardDialog from '@@/components/page/DiscardDialog.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg, type SharedWith } from '@@/composables/useOrg';
	import { useSync } from '@@/composables/useSync';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { memberName } from '@@/utils/orgs';
	import { granteeName, wayOf, type Grantee } from '@@/utils/orgVaults';
	import { report } from '@@/utils/report';
	import type { PublicKey } from '@@/utils/sharedKeys';
	import { notify } from '@@/utils/toast';
	import type { Vault } from '@@/types/items';

	const open = defineModel<boolean>('open', { required: true });
	const props = defineProps<{ vault: Vault }>();

	const { t, locale } = useI18n();
	const { vaults, mayIn } = useItems();
	const { stale } = useSync();
	const { warnings, look, openTeams, withdrawnFrom, ...own } = useOrg();
	const toPage = inject<((view: 'keys') => void) | null>('toPage', null);

	const name = computed(
		() =>
			vaults.value.find(({ id }) => id === props.vault.id)?.name ??
			props.vault.name
	);
	const mayManage = computed(() => mayIn(props.vault.id, 'manage'));

	const shared = shallowRef<SharedWith>();
	const known = shallowRef<Awaited<ReturnType<typeof look>>>();
	// Teams whose key opens here, and from whom this device has taken the vault away
	const opened = shallowRef<string[]>([]);
	const withdrawn = shallowRef<string[]>([]);
	const loadFailure = shallowRef<Failure>();
	async function read() {
		try {
			const found = await own.sharedWith(props.vault.id);
			const { id } = found.org;
			known.value = await look(id);
			opened.value = await openTeams(id).catch(() => []);
			withdrawn.value = await withdrawnFrom(props.vault.id);
			shared.value = found;
			loadFailure.value = undefined;
		} catch (error) {
			report(error);
			loadFailure.value = orgFailureOf(error);
		}
	}
	void read();

	interface Row extends Grantee {
		value: string;
		name: string;
		about?: string;
		right: Right;
		isMe: boolean;
		// Why it holds up the next key
		flag?: 'unproven' | 'withdrawn';
	}
	const unproven = computed(() => {
		const { id } = props.vault;
		return stale.value.flatMap((one) =>
			one.reason !== 'unproven'
				? []
				: one.kind === 'vault' && one.id === id
					? (one.ids ?? [])
					: one.kind === 'team' && one.ids?.includes(id)
						? [one.id]
						: []
		);
	});
	const personOf = (id: string) =>
		shared.value?.people.find((one) => one.id === id);
	const teamOf = (id: string) =>
		shared.value?.org.teams?.find((one) => one.id === id);
	const teamSize = (id: string) => teamOf(id)?.members.length ?? 0;
	const titleOf = ({ type, id }: Grantee) =>
		type === 'team'
			? (teamOf(id)?.name ?? t('share.unknownTeam'))
			: (memberName(personOf(id)) ?? t('share.unknown'));
	const rows = computed((): Row[] =>
		(shared.value?.grants ?? [])
			.flatMap(({ granteeType: type, granteeId: id, right }): Row[] => {
				if (type === 'org') return [];
				const value = granteeName({ type, id });
				const flag = withdrawn.value.includes(value)
					? ('withdrawn' as const)
					: type === 'team' && unproven.value.includes(id)
						? ('unproven' as const)
						: undefined;
				return [
					{
						...{ type, id, value, right, flag },
						name: titleOf({ type, id }),
						about:
							type === 'team'
								? t(
										'share.teamOf',
										{ n: teamSize(id) },
										teamSize(id)
									)
								: personOf(id)?.name && personOf(id)?.email,
						isMe: id === shared.value?.org.memberId,
					},
				];
			})
			.sort(
				(a, b) =>
					Number(b.isMe) - Number(a.isMe) ||
					a.name.localeCompare(b.name)
			)
	);
	const forAdmins = computed(() =>
		shared.value?.grants.some(({ granteeType }) => granteeType === 'org')
	);
	const managers = computed(() =>
		new Intl.ListFormat(locale.value).format([
			...rows.value
				.filter(({ right }) => right === 'manage')
				.map((row) => row.name),
			...(forAdmins.value ? [t('share.admins')] : []),
		])
	);

	const rights = computed(() =>
		(['read', 'write', 'manage'] as const).map((value) => ({
			value,
			label: t(`right.${value}`),
		}))
	);

	// Somebody new, or anew whoever has it already
	const choice = ref<string | null>(null);
	const choices = computed(() => {
		if (!shared.value) return [];
		const { org, people } = shared.value;
		const isFree = ({ value }: { value: string }) =>
			value === choice.value ||
			!rows.value.some((row) => row.value === value);
		return [
			...people
				.filter(({ id, ending }) => id !== org.memberId && !ending)
				.map((person) => ({
					value: granteeName({ type: 'member', id: person.id }),
					label: person.key
						? memberName(person)!
						: t('share.waits', { name: memberName(person) }),
					keywords: person.email,
					group: t('share.people'),
					disabled: !person.key,
				})),
			...(org.teams ?? []).map(({ id, name, key }) => ({
				value: granteeName({ type: 'team', id }),
				label: key ? name : t('share.waits', { name }),
				keywords: '',
				group: t('member.teams'),
				disabled: !key,
			})),
		].filter(isFree);
	});
	const target = computed((): Grantee | undefined => {
		const [type, ...rest] = choice.value?.split(':') ?? [];
		return type
			? { type: type as Grantee['type'], id: rest.join(':') }
			: undefined;
	});
	const right = ref<Right>('read');
	const isCompared = ref(false);
	// What is shown, and nothing else is what a click means
	const shown = shallowRef<{
		value: string;
		key: PublicKey;
		print: string;
	}>();
	watch(
		[choice, shared],
		async ([value]) => {
			const { type, id } = target.value ?? {};
			const key =
				type === 'team' ? teamOf(id!)?.key : personOf(id ?? '')?.key;
			if (shown.value?.value !== value) shown.value = undefined;
			isCompared.value = false;
			if (!value || !key) return;
			const { keyId, publicKey } = key;
			const print = await fingerprint(publicKey);
			if (choice.value === value)
				shown.value = { value, key: { keyId, publicKey }, print };
		},
		{ flush: 'sync' }
	);
	const state = computed(() => {
		if (!shown.value || !target.value) return undefined;
		const { type, id } = target.value;
		if (type === 'team')
			return opened.value.includes(id) ? 'team' : 'teamClosed';
		const isAsked = warnings.value.some(
			(w) =>
				w.org === shared.value?.org.id &&
				w.member === id &&
				w.reason === 'changed'
		);
		return isAsked
			? 'changed'
			: (known.value?.stateOf(id, shown.value.key) ?? 'closed');
	});
	const isReady = computed(
		() =>
			!!state.value &&
			!['changed', 'closed', 'teamClosed'].includes(state.value)
	);

	const root = useTemplateRef<HTMLElement>('root');
	async function focusOn(selector: string) {
		await nextTick();
		root.value?.querySelector<HTMLElement>(selector)?.focus();
	}
	const busy = ref<string>();
	const failure = shallowRef<Failure>();
	let refused: string | undefined;
	// `about`: which button works. `accepted`: see `OrgFailure`
	async function run(
		about: string,
		task: (accepted?: string[]) => Promise<unknown>
	) {
		if (busy.value) return false;
		busy.value = about;
		// Only for the same button once more
		const accepted = refused === about ? failure.value?.unsent : undefined;
		refused = about;
		failure.value = undefined;
		try {
			await task(accepted);
			return true;
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error, 'share');
			return false;
		} finally {
			// Also what somebody else has changed
			await read();
			busy.value = undefined;
		}
	}
	async function add() {
		const to = target.value;
		if (!to || !shown.value || !isReady.value) return;
		const { key } = shown.value;
		const compared = isCompared.value;
		const isDone = await run(`add ${choice.value}`, (accepted) =>
			own.share(props.vault.id, to, right.value, key, {
				isCompared: compared,
				accepted,
			})
		);
		if (!isDone) return;
		notify({ title: t('share.done'), type: 'success' });
		choice.value = null;
		await focusOn('[data-who] input');
	}
	function again(row: Row) {
		choice.value = row.value;
		({ right: right.value } = row);
		void focusOn('[data-right] select');
	}

	const edited = ref<Record<string, Right>>({});
	const rightOf = (row: Row) =>
		new Map(Object.entries(edited.value)).get(row.value) ?? row.right;
	const edit = (row: Row, to: Right) =>
		(edited.value = { ...edited.value, [row.value]: to });
	async function save(row: Row) {
		const to = rightOf(row);
		const isDone = await run(row.value, (accepted) =>
			own.changeRight(props.vault.id, row, to, accepted)
		);
		if (!isDone) return;
		edited.value = {};
		notify({ title: t('share.changed'), type: 'success' });
		await focusOn(`[data-row="${CSS.escape(row.value)}"] select`);
	}

	const taking = shallowRef<Row>();
	// The other ways of a member to the vault
	const left = computed(() => {
		const row = taking.value;
		const person = row?.type === 'member' && personOf(row.id);
		if (!shared.value || !person) return '';
		const { org, grants } = shared.value;
		const isWay = wayOf(org, person);
		return new Intl.ListFormat(locale.value).format(
			grants
				.filter(
					(grant) => grant.granteeType !== 'member' && isWay(grant)
				)
				.map(({ granteeType, granteeId }) =>
					granteeType === 'org'
						? t('share.asAdmin')
						: t('share.overTeam', { team: teamOf(granteeId)?.name })
				)
		);
	});
	async function takeAway() {
		const row = taking.value;
		if (!row) return;
		let isRemembered = true;
		const isDone = await run('take', async (accepted) => {
			isRemembered = await own.takeAway(props.vault.id, row, accepted);
		});
		if (!isDone) return;
		notify(
			isRemembered
				? { title: t('share.taken'), type: 'success' }
				: {
						title: t('share.taken'),
						description: t('share.notRemembered'),
						type: 'warning',
					}
		);
		await leaveTaking();
	}
	async function askTaking(row: Row) {
		failure.value = undefined;
		taking.value = row;
		await focusOn('[data-cancel]');
	}
	async function leaveTaking() {
		taking.value = undefined;
		await focusOn('[data-who] input');
	}
	// Chosen, but neither saved nor shared
	const isUnsaved = computed(
		() =>
			!!choice.value ||
			rows.value.some((row) => rightOf(row) !== row.right)
	);
	const asking = ref(false);
	function close() {
		if (busy.value) return;
		if (taking.value) void leaveTaking();
		else if (isUnsaved.value) asking.value = true;
		else open.value = false;
	}
</script>

<template>
	<Dialog
		:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
		@update:open="!$event && close()"
	>
		<DialogContent
			:title="
				taking
					? t('share.takeTitle', { name: taking.name })
					: t('share.title', { name })
			"
			:close-label="t('common.close')"
			:closable="!busy"
			size="lg"
			title-position="header"
			class="wrap-anywhere"
		>
			<div ref="root" class="flex flex-col gap-5">
				<template v-if="taking">
					<p class="text-pretty">
						{{
							t(
								taking.type === 'team'
									? 'share.takeTeam'
									: 'share.takeMember',
								{ name: taking.name, vault: name }
							)
						}}
					</p>
					<Alert v-if="left" status="warn">
						{{ t('share.stillReaches', { ways: left }) }}
					</Alert>
					<template v-else>
						<p class="text-pretty">
							{{
								t(
									taking.type === 'team'
										? 'share.renewedTeam'
										: 'share.renewed'
								)
							}}
						</p>
						<p class="text-pretty">{{ t('share.staysKnown') }}</p>
					</template>
					<OrgFailure v-if="failure" :failure="failure" />
					<div class="flex flex-wrap justify-end gap-2">
						<Button variant="text" data-cancel @click="close">
							{{ t('common.cancel') }}
						</Button>
						<Button
							variant="danger"
							:loading="busy === 'take'"
							@click="takeAway"
						>
							{{ t('share.take') }}
						</Button>
					</div>
				</template>
				<OrgFailure
					v-else-if="loadFailure && !shared"
					:failure="loadFailure"
				/>
				<p v-else-if="!shared" role="status" class="text-muted">
					{{ t('loading') }}
				</p>
				<template v-else>
					<form
						v-if="mayManage"
						class="flex flex-col gap-4"
						@submit.prevent="add"
					>
						<p class="text-pretty">{{ t('share.text') }}</p>
						<div class="flex flex-wrap items-end gap-3">
							<Field
								data-who
								class="min-w-0 flex-[1_1_240px]"
								:label="t('share.who')"
							>
								<Combobox
									v-model="choice"
									spellcheck="false"
									:items="choices"
									:empty-text="t('share.nobody')"
									:disabled="!!busy"
								/>
							</Field>
							<Field
								data-right
								class="flex-[0_1_160px]"
								:label="t('share.right')"
							>
								<NativeSelect
									v-model="right"
									:items="rights"
									:disabled="!!busy"
								/>
							</Field>
							<Button
								type="submit"
								:loading="busy?.startsWith('add ')"
								:disabled="!isReady"
							>
								{{ t('share.add') }}
							</Button>
						</div>
						<p class="text-muted text-[13px] text-pretty">
							{{ t(`share.${right}`) }}
						</p>
						<div
							v-if="shown && target?.type === 'member'"
							class="flex flex-col gap-2"
							data-shown
						>
							<FingerprintLine
								:label="t('keys.only')"
								:value="shown.print"
							/>
							<Alert
								v-if="state === 'changed'"
								status="warn"
								role="status"
							>
								{{ t('member.stateChanged') }}
								<template v-if="toPage" #actions>
									<Button
										size="sm"
										variant="soft"
										type="button"
										@click="toPage('keys')"
									>
										{{ t('keys.check') }}
									</Button>
								</template>
							</Alert>
							<p
								v-else
								role="status"
								class="text-muted text-[13px] text-pretty"
							>
								{{
									t(
										state === 'compared'
											? 'member.stateCompared'
											: state === 'closed'
												? 'orgError.closed'
												: 'share.notCompared'
									)
								}}
								{{ t('keys.proof') }}
							</p>
							<Checkbox
								v-if="state === 'seen' || state === 'new'"
								v-model:checked="isCompared"
							>
								{{ t('share.compared') }}
							</Checkbox>
						</div>
						<p
							v-else-if="shown"
							role="status"
							class="text-muted text-[13px] text-pretty"
						>
							{{
								t(
									state === 'team'
										? 'share.teamText'
										: 'share.teamClosed'
								)
							}}
						</p>
					</form>
					<p v-else class="text-pretty">
						{{ t('share.byOthers', { names: managers }) }}
					</p>
					<OrgFailure v-if="failure" :failure="failure" />

					<section class="flex flex-col gap-1">
						<h3 class="font-semibold">{{ t('share.list') }}</h3>
						<ul class="flex flex-col">
							<li
								v-for="row in rows"
								:key="row.value"
								:data-row="row.value"
								class="border-line flex flex-col gap-2 border-b py-2.5"
							>
								<div class="flex flex-wrap items-center gap-3">
									<div class="min-w-0 flex-[1_1_180px]">
										<div class="font-semibold">
											{{ row.name }}
											<Badge v-if="row.isMe">
												{{ t('member.you') }}
											</Badge>
										</div>
										<div
											v-if="row.about"
											class="text-muted text-[13px]"
										>
											{{ row.about }}
										</div>
									</div>
									<span v-if="!mayManage || row.isMe">
										{{ t(`right.${row.right}`) }}
									</span>
									<template v-else>
										<NativeSelect
											class="w-auto"
											:aria-label="
												t('share.rightOf', {
													name: row.name,
												})
											"
											:items="rights"
											:model-value="rightOf(row)"
											:disabled="!!busy"
											@update:model-value="
												edit(row, $event as Right)
											"
										/>
										<Button
											v-if="rightOf(row) !== row.right"
											size="sm"
											:loading="busy === row.value"
											:aria-label="
												t('share.saveOf', {
													name: row.name,
												})
											"
											@click="save(row)"
										>
											{{ t('common.save') }}
										</Button>
										<Button
											variant="text"
											size="sm"
											class="text-danger"
											:disabled="!!busy"
											:aria-label="
												t('share.takeOf', {
													name: row.name,
												})
											"
											@click="askTaking(row)"
										>
											{{ t('share.take') }}
										</Button>
									</template>
								</div>
								<p
									v-if="rightOf(row) !== row.right"
									class="text-muted text-[13px] text-pretty"
								>
									{{ t('share.changeText') }}
								</p>
								<Alert v-if="row.flag" status="warn">
									{{
										t(
											row.flag === 'withdrawn'
												? 'share.named'
												: 'share.unproven'
										)
									}}
									<template v-if="mayManage" #actions>
										<Button
											size="sm"
											variant="soft"
											:disabled="!!busy"
											@click="again(row)"
										>
											{{ t('share.again') }}
										</Button>
									</template>
								</Alert>
							</li>
							<li
								v-if="forAdmins"
								class="border-line flex flex-wrap items-center gap-3 border-b py-2.5"
							>
								<div class="min-w-0 flex-[1_1_180px]">
									<div class="font-semibold">
										{{ t('share.admins') }}
									</div>
									<div class="text-muted text-[13px]">
										{{ t('share.adminsText') }}
									</div>
								</div>
								<span>{{ t('right.manage') }}</span>
							</li>
						</ul>
					</section>
					<Button class="self-end" variant="outline" @click="close">
						{{ t('common.close') }}
					</Button>
				</template>
			</div>
		</DialogContent>
	</Dialog>
	<DiscardDialog v-model:open="asking" @discard="open = false" />
</template>
