<script lang="ts" setup>
	import {
		computed,
		nextTick,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ApiError, type MemberDto, type OrgDto } from '@wirelock/client';
	import { Badge, Button, SearchField } from '@wirecore/wirelayer-vue';
	import MemberDialog from './MemberDialog.vue';
	import OrgFailure from './OrgFailure.vue';
	import { useOrg } from '@@/composables/useOrg';
	import { useRowLimit } from '@@/composables/useRowLimit';
	import { useServer } from '@@/composables/useServer';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { memberName, type OrgInvite } from '@@/utils/orgs';
	import { report } from '@@/utils/report';
	import { vNoSpellcheck } from '@@/utils/spellcheck';
	import { notify } from '@@/utils/toast';

	const props = defineProps<{
		org: OrgDto;
		known: Awaited<ReturnType<ReturnType<typeof useOrg>['look']>>;
		// WireCloud decides who is in it
		cloud: boolean;
	}>();
	// The button with the focus is gone
	const emit = defineEmits<{ left: [] }>();

	const { t, locale } = useI18n();
	const { status } = useServer();
	const { members, invites, withdraw } = useOrg();

	const isManager = computed(() => props.org.role !== 'member');
	const people = shallowRef<MemberDto[]>();
	const open = shallowRef<OrgInvite[]>();
	const failure = shallowRef<Failure>();
	const mayInvite = computed(() => isManager.value && !props.cloud);

	async function readInvites() {
		if (!mayInvite.value) return;
		const isOver = ({ usedAt, expiresAt }: OrgInvite) =>
			!!usedAt || new Date(expiresAt).getTime() <= Date.now();
		const found = await invites(props.org.id);
		open.value = found.filter((one) => !isOver(one));
	}
	async function read() {
		try {
			people.value = await members(props.org.id);
			await readInvites();
			failure.value = undefined;
		} catch (error) {
			// The list which is there stays: a sync comes every few minutes
			if (!people.value) failure.value = orgFailureOf(error);
			report(error);
		}
	}
	// Somebody can come or go with each sync. Never two at once.
	let running: Promise<void> | undefined;
	watch(
		() => status.value.syncedAt,
		() => (running ??= read().finally(() => (running = undefined))),
		{ immediate: true }
	);

	const query = ref('');
	const found = computed(() => {
		const words = query.value.trim().toLocaleLowerCase();
		return (people.value ?? []).filter(({ name, email }) =>
			`${name}\n${email}`.toLocaleLowerCase().includes(words)
		);
	});
	const { limit, more } = useRowLimit([query]);
	const root = useTemplateRef<HTMLElement>('root');
	// The button may be gone with the last step: on to the first new row
	async function showMore() {
		const first = root.value?.querySelectorAll('[data-member]').length;
		more();
		await nextTick();
		root.value
			?.querySelectorAll('[data-member]')
			.item(first ?? 0)
			?.querySelector('button')
			?.focus();
	}

	const hasTeams = computed(() => (props.org.teams ?? []).length > 0);
	const teamsOf = (id: string) =>
		(props.org.teams ?? [])
			.filter((team) => team.members.includes(id))
			.map(({ name }) => name)
			.join(', ');
	function stateOf({ id, key }: MemberDto) {
		if (!key) return { text: t('member.none') };
		if (id === props.org.memberId) return { text: t('member.you') };
		switch (props.known?.stateOf(id, key)) {
			case 'compared':
				return { text: t('member.compared') };
			case 'seen':
				return { text: t('member.seen') };
			case 'changed':
				return { text: t('member.changed'), variant: 'warn' as const };
			default:
				return { text: t('member.new') };
		}
	}

	const chosen = shallowRef<MemberDto>();
	const isOpen = computed({
		get: () => !!chosen.value,
		set: (value) => {
			if (!value) chosen.value = undefined;
		},
	});
	// What the list says by now
	const member = computed(
		() =>
			people.value?.find(({ id }) => id === chosen.value?.id) ??
			chosen.value
	);
	async function changed(isGone: boolean) {
		await read();
		if (!isGone) return;
		await nextTick();
		emit('left');
	}

	const busy = ref<string>();
	async function take({ id }: OrgInvite) {
		if (busy.value) return;
		busy.value = id;
		failure.value = undefined;
		try {
			await withdraw(props.org.id, id).catch((error: unknown) => {
				// Used or withdrawn meanwhile: the list says so
				if (!(error instanceof ApiError && error.code === 'NF'))
					throw error;
			});
			open.value = open.value?.filter((one) => one.id !== id);
			notify({ title: t('orgInvite.withdrawn'), type: 'success' });
			await nextTick();
			emit('left');
		} catch (error) {
			failure.value = orgFailureOf(error);
		} finally {
			busy.value = undefined;
		}
	}
	const day = (date: string) =>
		new Date(date).toLocaleDateString(locale.value, { dateStyle: 'long' });

	defineExpose({ readInvites: () => readInvites().catch(report) });

	const head = 'py-2 pr-4 font-medium';
	const cell = 'py-2.5 pr-4 wrap-anywhere';
</script>

<template>
	<div ref="root" class="flex flex-col gap-7 pt-4">
		<OrgFailure v-if="failure" :failure="failure" />
		<p v-if="!people && !failure" role="status" class="text-muted">
			{{ t('loading') }}
		</p>
		<div v-if="people" class="flex flex-col gap-3">
			<div class="flex flex-wrap items-center gap-x-4 gap-y-2">
				<SearchField
					v-model="query"
					v-no-spellcheck
					autocomplete="off"
					class="min-w-0 flex-[0_1_320px]"
					:label="t('member.search')"
					:placeholder="t('member.search')"
					:clear-label="t('search.empty')"
				/>
				<p role="status" class="text-muted text-[13px]">
					{{ t('member.found', { n: found.length }, found.length) }}
				</p>
			</div>
			<div class="relative overflow-x-auto">
				<table class="w-full min-w-[560px] text-left">
					<thead class="text-muted text-[13px]">
						<tr class="border-line border-b">
							<th scope="col" :class="head">
								{{ t('member.person') }}
							</th>
							<th scope="col" :class="head">
								{{ t('member.role') }}
							</th>
							<th v-if="hasTeams" scope="col" :class="head">
								{{ t('member.teams') }}
							</th>
							<th scope="col" :class="head">
								{{ t('member.key') }}
							</th>
							<th scope="col" class="py-2">
								<span class="sr-only">
									{{ t('member.actions') }}
								</span>
							</th>
						</tr>
					</thead>
					<tbody>
						<tr
							v-for="person in found.slice(0, limit)"
							:key="person.id"
							data-member
							class="border-line border-b"
						>
							<td :class="cell">
								<div class="font-semibold">
									{{ memberName(person) }}
								</div>
								<div
									v-if="person.name"
									class="text-muted text-[13px]"
								>
									{{ person.email }}
								</div>
							</td>
							<td :class="cell">
								<span
									class="flex flex-wrap items-center gap-1.5"
								>
									{{ t(`org.${person.role}`) }}
									<Badge v-if="person.ending" variant="warn">
										{{ t('member.ending') }}
									</Badge>
									<Badge v-else-if="person.resting">
										{{ t('member.resting') }}
									</Badge>
								</span>
							</td>
							<td v-if="hasTeams" :class="cell">
								{{ teamsOf(person.id) }}
							</td>
							<td :class="cell">
								<Badge :variant="stateOf(person).variant">
									{{ stateOf(person).text }}
								</Badge>
							</td>
							<td class="py-1.5 text-right whitespace-nowrap">
								<Button
									v-if="person.id !== org.memberId"
									variant="text"
									size="sm"
									:aria-label="
										t(
											isManager && !cloud
												? 'member.manageOf'
												: 'member.viewOf',
											{ name: memberName(person) }
										)
									"
									@click="chosen = person"
								>
									{{
										t(
											isManager && !cloud
												? 'member.manage'
												: 'member.view'
										)
									}}
								</Button>
							</td>
						</tr>
					</tbody>
				</table>
			</div>
			<Button
				v-if="found.length > limit"
				variant="outline"
				size="sm"
				class="self-start"
				@click="showMore"
			>
				{{ t('member.more') }}
			</Button>
		</div>

		<div v-if="open" class="flex flex-col gap-3">
			<h2 class="text-lg font-semibold tracking-tight">
				{{ t('orgInvite.open') }}
			</h2>
			<p v-if="open.length === 0" class="text-muted">
				{{ t('orgInvite.none') }}
			</p>
			<div v-else class="relative overflow-x-auto">
				<table class="w-full min-w-[560px] text-left">
					<thead class="text-muted text-[13px]">
						<tr class="border-line border-b">
							<th scope="col" :class="head">
								{{ t('orgInvite.email') }}
							</th>
							<th scope="col" :class="head">
								{{ t('member.role') }}
							</th>
							<th scope="col" :class="head">
								{{ t('orgInvite.until') }}
							</th>
							<th scope="col" class="py-2">
								<span class="sr-only">
									{{ t('member.actions') }}
								</span>
							</th>
						</tr>
					</thead>
					<tbody>
						<!-- Not the code: that is shown once -->
						<tr
							v-for="one in open"
							:key="one.id"
							class="border-line border-b"
						>
							<td :class="cell">{{ one.email }}</td>
							<td :class="cell">
								{{ t(`org.${one.role}`) }}
							</td>
							<td :class="cell">{{ day(one.expiresAt) }}</td>
							<td class="py-1.5 text-right whitespace-nowrap">
								<Button
									variant="text"
									size="sm"
									class="text-danger"
									:loading="busy === one.id"
									:aria-label="
										t('orgInvite.withdrawOf', {
											email: one.email,
										})
									"
									@click="take(one)"
								>
									{{ t('orgInvite.withdraw') }}
								</Button>
							</td>
						</tr>
					</tbody>
				</table>
			</div>
		</div>

		<MemberDialog
			v-if="member"
			:key="member.id"
			v-model:open="isOpen"
			:org="org"
			:member="member"
			:known="known"
			:cloud="cloud"
			@changed="changed"
		/>
	</div>
</template>
