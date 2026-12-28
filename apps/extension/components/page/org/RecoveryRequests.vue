<script lang="ts" setup>
	// Members who have lost their access, for the holders of the org key
	import { computed, nextTick, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { MemberDto, OrgDto } from '@wirelock/client';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import ConfirmDialog from './ConfirmDialog.vue';
	import OrgFailure from './OrgFailure.vue';
	import RecoveryDialog from './RecoveryDialog.vue';
	import { useOrg } from '@@/composables/useOrg';
	import { useServer } from '@@/composables/useServer';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { memberName, type RecoveryRequest } from '@@/utils/orgs';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const props = defineProps<{ org: OrgDto }>();
	// The button with the focus is gone
	const emit = defineEmits<{ left: [] }>();

	const { t, locale } = useI18n();
	const { status } = useServer();
	const { recoveries, members, deny } = useOrg();

	const requests = shallowRef<RecoveryRequest[]>([]);
	const people = shallowRef<MemberDto[]>([]);
	const failure = shallowRef<Failure>();
	async function read() {
		try {
			// One after the other: the first may need a new proof
			requests.value = await recoveries(props.org.id);
			// Remembers the key of whoever is new, without which nothing is released
			if (requests.value.length > 0)
				people.value = await members(props.org.id);
			failure.value = undefined;
		} catch (error) {
			report(error);
			if (requests.value.length === 0)
				failure.value = orgFailureOf(error);
		}
	}
	// Never two at once
	let running: Promise<void> | undefined;
	watch(
		[() => status.value.syncedAt, () => props.org.recoveryRequests ?? 0],
		([, n]) => {
			if (n === 0) requests.value = [];
			else running ??= read().finally(() => (running = undefined));
		},
		{ immediate: true }
	);

	const rows = computed(() =>
		requests.value.map((request) => {
			const person = people.value.find(
				({ id }) => id === request.memberId
			);
			return {
				request,
				email: person?.name ? person.email : undefined,
				name: memberName(person) || request.memberId.slice(0, 8),
			};
		})
	);
	const day = (at: number) =>
		new Date(at).toLocaleString(locale.value, {
			dateStyle: 'long',
			timeStyle: 'short',
		});

	const opened = shallowRef<{ id: string; name: string }>();
	const denied = shallowRef<{ id: string; name: string }>();
	async function gone() {
		await read();
		await nextTick();
		emit('left');
	}
	async function hasDenied() {
		notify({ title: t('recovery.denied'), type: 'success' });
		await gone();
	}
</script>

<template>
	<OrgFailure v-if="failure" :failure="failure" />
	<Alert
		v-if="rows.length > 0"
		status="warn"
		:title="t('recovery.count', { n: rows.length }, rows.length)"
		data-recoveries
	>
		<ul class="flex flex-col gap-3">
			<li
				v-for="{ request, name, email } in rows"
				:key="request.id"
				class="flex flex-wrap items-center justify-between gap-2"
			>
				<div class="min-w-0 flex-[1_1_240px] wrap-anywhere">
					<p class="font-semibold">
						{{ t('recovery.wants', { name }) }}
					</p>
					<p class="text-muted text-[13px]">
						<template v-if="email">{{ email }} · </template>
						{{ t('recovery.since', { date: day(request.since) }) }}
					</p>
				</div>
				<div class="flex gap-2">
					<Button
						size="sm"
						variant="soft"
						:aria-label="t('recovery.checkOf', { name })"
						@click="opened = { id: request.id, name }"
					>
						{{ t('recovery.check') }}
					</Button>
					<Button
						size="sm"
						variant="text"
						:aria-label="t('recovery.denyOf', { name })"
						@click="denied = { id: request.id, name }"
					>
						{{ t('recovery.deny') }}
					</Button>
				</div>
			</li>
		</ul>
	</Alert>
	<RecoveryDialog
		v-if="opened"
		open
		:org="org"
		:name="opened.name"
		:request="requests.find(({ id }) => id === opened!.id)"
		:refresh="read"
		@update:open="!$event && (opened = undefined)"
		@deny="
			denied = opened;
			opened = undefined;
		"
		@released="gone"
	/>
	<ConfirmDialog
		v-if="denied"
		open
		:title="t('recovery.denyTitle', { name: denied.name })"
		:texts="[t('recovery.denyText')]"
		:submit="t('recovery.deny')"
		danger
		:task="() => deny(denied!.id)"
		@update:open="!$event && (denied = undefined)"
		@done="hasDenied"
	/>
</template>
