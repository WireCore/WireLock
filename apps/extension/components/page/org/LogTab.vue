<script lang="ts" setup>
	import {
		computed,
		nextTick,
		onMounted,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { MemberDto, OrgDto } from '@wirelock/client';
	import { Button, Field, NativeSelect } from '@wirecore/wirelayer-vue';
	import OrgFailure from './OrgFailure.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { GROUPS, LOGGED, wordsOf, type Words } from '@@/utils/orgLog';
	import { memberName, type LogEvent } from '@@/utils/orgs';
	import { readLog } from '@@/utils/orgSettings';
	import { isOnlyService } from '@@/utils/provisioner';
	import { report } from '@@/utils/report';

	const props = defineProps<{ org: OrgDto }>();

	const { t, locale } = useI18n();
	const { vaults } = useItems();
	const { audit, everyone } = useOrg();

	const people = shallowRef<MemberDto[]>([]);
	const isNamed = ref(false);
	onMounted(async () => {
		people.value = (await everyone(props.org.id).catch(report)) ?? [];
		isNamed.value = true;
	});

	const ALL = '';
	const SERVER = 'server';
	const nameOf = (person?: MemberDto) =>
		person && isOnlyService(props.org, person)
			? t('provisioner.name')
			: memberName(person);
	const who = ref(ALL);
	const group = ref(ALL);
	const days = ref('90');
	const persons = computed(() => [
		{ value: ALL, label: t('audit.everyone') },
		...people.value.map((person) => ({
			value: person.userId,
			label: nameOf(person) ?? '',
		})),
		{ value: SERVER, label: t('audit.server') },
	]);
	const groups = computed(() => [
		{ value: ALL, label: t('audit.everything') },
		...GROUPS.map((value) => ({ value, label: t(`logGroup.${value}`) })),
	]);
	const times = computed(() =>
		[1, 7, 30, 90].map((n) => ({
			value: String(n),
			label: t('audit.days', { n }, n),
		}))
	);

	const events = shallowRef<LogEvent[]>();
	const next = ref<number>();
	const busy = ref(false);
	const failure = shallowRef<Failure>();
	const DAY = 24 * 60 * 60_000;
	let reading = 0;
	async function read(before?: number) {
		const mine = ++reading;
		const [person, one] = [who.value, group.value];
		busy.value = true;
		failure.value = undefined;
		try {
			const actor = person === SERVER ? undefined : person || undefined;
			const found = await readLog(
				(from) => audit(props.org.id, { before: from, actor }),
				{
					matches: ({ actorId, action }) =>
						(person !== SERVER || actorId === null) &&
						(!one || LOGGED.get(action) === one),
					from: Date.now() - Number(days.value) * DAY,
					before,
				}
			);
			if (mine !== reading) return;
			const shown = before === undefined ? [] : (events.value ?? []);
			events.value = [...shown, ...found.events];
			next.value = found.next;
		} catch (error) {
			report(error);
			if (mine === reading) failure.value = orgFailureOf(error);
		} finally {
			if (mine === reading) busy.value = false;
		}
	}
	watch(
		[who, group, days],
		() => {
			events.value = undefined;
			next.value = undefined;
			void read();
		},
		{ immediate: true }
	);

	const list = useTemplateRef<HTMLElement>('list');
	// The button may be gone with the last step: on to the first new event
	async function more() {
		const shown = events.value?.length ?? 0;
		await read(next.value);
		await nextTick();
		const rows = list.value?.querySelectorAll<HTMLElement>('li');
		(rows?.item(shown) ?? rows?.item(shown - 1))?.focus();
	}

	const vaultNames = computed(
		() => new Map(vaults.value.map(({ id, name }) => [id, name]))
	);
	const words = computed((): Words => {
		const names = new Map(
			people.value.map((person) => [person.id, nameOf(person)])
		);
		const teams = new Map(
			(props.org.teams ?? []).map(({ id, name }) => [id, name])
		);
		return {
			member: (id) => names.get(id) ?? t('audit.former'),
			team: (id) => teams.get(id) ?? t('audit.unknownTeam'),
			vault: (id) =>
				vaultNames.value.has(id)
					? t('audit.vault', { name: vaultNames.value.get(id) })
					: t('audit.unknownVault'),
			role: (role) =>
				role === 'owner' || role === 'admin' || role === 'member'
					? t(`org.${role}`)
					: t('audit.unknownValue'),
			right: (right) =>
				right === 'read' || right === 'write' || right === 'manage'
					? t(`right.${right}`)
					: t('audit.unknownValue'),
			admins: t('share.admins'),
			switched: (rule, isOn) =>
				rule === 'recovery'
					? t(isOn ? 'audit.recoveryOn' : 'audit.recoveryOff')
					: t(isOn ? 'audit.seeAllOn' : 'audit.seeAllOff'),
		};
	});
	const textOf = (event: LogEvent) =>
		LOGGED.has(event.action)
			? t(`log.${event.action}`, wordsOf(event, words.value))
			: t('audit.unknown');
	const actorOf = ({ actorId, action }: LogEvent) =>
		actorId === null
			? t('audit.server')
			: (nameOf(people.value.find(({ userId }) => userId === actorId)) ??
				t(
					action === 'provisioner.setup'
						? 'provisioner.name'
						: 'audit.former'
				));
	const format = computed(
		() =>
			new Intl.DateTimeFormat(locale.value, {
				dateStyle: 'medium',
				timeStyle: 'short',
			})
	);
	function timeOf({ at }: LogEvent) {
		const date = new Date(at);
		return Number.isNaN(date.getTime())
			? t('audit.unknownTime')
			: format.value.format(date);
	}
</script>

<template>
	<div class="flex flex-col gap-4 pt-4">
		<p class="text-muted max-w-[620px] text-pretty">
			{{ t('audit.text') }}
		</p>
		<div class="flex flex-wrap gap-3">
			<Field class="flex-[1_1_180px]" :label="t('member.person')">
				<NativeSelect v-model="who" :items="persons" />
			</Field>
			<Field class="flex-[1_1_160px]" :label="t('audit.event')">
				<NativeSelect v-model="group" :items="groups" />
			</Field>
			<Field class="flex-[1_1_160px]" :label="t('audit.time')">
				<NativeSelect v-model="days" :items="times" />
			</Field>
		</div>
		<OrgFailure v-if="failure" :failure="failure" />
		<p
			v-if="!isNamed || (!events && !failure)"
			role="status"
			class="text-muted"
		>
			{{ t('loading') }}
		</p>
		<template v-else-if="events">
			<p v-if="events.length === 0" role="status" class="text-muted">
				{{ t(next === undefined ? 'audit.none' : 'audit.notYet') }}
			</p>
			<ul v-else ref="list" class="flex flex-col">
				<li
					v-for="event in events"
					:key="event.id"
					tabindex="-1"
					data-event
					class="border-line flex flex-wrap gap-x-4 gap-y-0.5 border-b py-2.5 wrap-anywhere"
				>
					<span class="text-muted w-[150px] shrink-0 text-[13px]">
						{{ timeOf(event) }}
					</span>
					<span class="min-w-0 flex-[1_1_260px]">
						<span class="font-semibold">{{ actorOf(event) }}</span>
						<span class="block">{{ textOf(event) }}</span>
					</span>
				</li>
			</ul>
			<Button
				v-if="next !== undefined"
				variant="outline"
				size="sm"
				class="self-start"
				:loading="busy"
				@click="more"
			>
				{{ t('audit.more') }}
			</Button>
		</template>
	</div>
</template>
