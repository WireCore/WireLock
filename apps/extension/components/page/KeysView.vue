<script lang="ts" setup>
	// app.html#keys: everything about keys of organisations which only the user can
	// settle, also if nothing else of them opens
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
	import { Alert } from '@wirecore/wirelayer-vue';
	import type { MemberDto } from '@wirelock/client';
	import OldAccess from './OldAccess.vue';
	import RecoveryAlarm from './RecoveryAlarm.vue';
	import KeyWarning from './org/KeyWarning.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { useRecovery } from '@@/composables/useRecovery';
	import { useServer } from '@@/composables/useServer';
	import { memberName, waitsForOrgKey } from '@@/utils/orgs';
	import { isOnlyService } from '@@/utils/provisioner';
	import { report } from '@@/utils/report';

	const { t } = useI18n();
	const { status } = useServer();
	const { start, orgs, warnings, waitingOrgs, everyone } = useOrg();
	const { alarm } = useRecovery();
	const { lockedVaults } = useItems();
	const isQuiet = computed(
		() => !alarm.value && lockedVaults.value.length === 0
	);

	const isReady = ref(false);
	onMounted(async () => {
		await start().catch(report);
		isReady.value = true;
	});

	// The same one keeps its view while the server names another key for it
	const groups = computed(() =>
		orgs.value.flatMap((org) => {
			const { id, name } = org;
			const seen = new Map<string, number>();
			const list = warnings.value
				.filter(({ org }) => org === id)
				.map((warning) => {
					const { member, reason, vault, team, key } = warning;
					const about = [
						...[member, reason, vault?.id, team?.id, !!key],
					].join();
					const n = seen.get(about) ?? 0;
					seen.set(about, n + 1);
					return { id: `${about} ${n}`, warning };
				});
			const waits = waitingOrgs.value.includes(id)
				? waitsForOrgKey(org)
					? 'keys.waitingAdmin'
					: 'keys.waiting'
				: undefined;
			return list.length > 0 || waits ? [{ id, name, list, waits }] : [];
		})
	);

	// By organisation, only for the names
	const people = shallowRef(new Map<string, MemberDto[]>());
	const nameless = computed(() =>
		groups.value
			.filter(({ id, list }) =>
				list.some(
					({ warning: { member } }) =>
						member &&
						!people.value.get(id)?.some((one) => one.id === member)
				)
			)
			.map(({ id }) => id)
	);
	// Again after each sync, as long as somebody is not in it
	watch(
		[() => nameless.value.join('\n'), () => status.value.syncedAt],
		async () => {
			for (const id of nameless.value) {
				const list = await everyone(id).catch(report);
				if (list) people.value = new Map(people.value).set(id, list);
			}
		},
		{ immediate: true }
	);
	const personIn = (org: string, member?: string) =>
		people.value.get(org)?.find(({ id }) => id === member);

	function isService(org: string, member?: string) {
		const person = personIn(org, member);
		const own = orgs.value.find(({ id }) => id === org);
		return !!person && isOnlyService(own, person);
	}

	// The view with the button is gone
	const heading = useTemplateRef<HTMLElement>('heading');
	async function keepFocus() {
		await nextTick();
		heading.value?.focus();
	}
</script>

<template>
	<section
		:aria-label="t('keys.title')"
		class="mx-auto flex w-full max-w-[760px] flex-col gap-7 px-8 py-10 max-[760px]:px-4"
	>
		<div class="flex flex-col gap-1.5">
			<h1
				ref="heading"
				tabindex="-1"
				class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
			>
				{{ t('keys.title') }}
			</h1>
			<p class="text-muted text-[15px] text-pretty">
				{{ t('keys.text') }}
			</p>
		</div>
		<RecoveryAlarm />
		<OldAccess @opened="keepFocus" />
		<p v-if="!isReady" role="status" class="text-muted">
			{{ t('loading') }}
		</p>
		<p
			v-else-if="groups.length === 0 && isQuiet"
			role="status"
			class="text-muted"
		>
			{{ t('keys.nothing') }}
		</p>
		<section
			v-for="{ id, name, list, waits } in groups"
			:key="id"
			:aria-label="name"
			class="flex flex-col gap-4"
		>
			<h2 class="text-lg font-semibold tracking-tight wrap-anywhere">
				{{ name }}
			</h2>
			<KeyWarning
				v-for="{ id: about, warning } in list"
				:key="about"
				:warning="warning"
				:name="memberName(personIn(id, warning.member))"
				:service="isService(id, warning.member)"
				@accepted="keepFocus"
			/>
			<Alert v-if="waits" status="info" :title="t('org.waiting')">
				{{ t(waits) }}
			</Alert>
		</section>
	</section>
</template>
