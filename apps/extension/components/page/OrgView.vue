<script lang="ts" setup>
	// app.html#org: one organisation of this person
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
	import type { OrgDto } from '@wirelock/client';
	import {
		Alert,
		Button,
		Field,
		NativeSelect,
		Tabs,
		TabsContent,
		TabsList,
		TabsTrigger,
	} from '@wirecore/wirelayer-vue';
	import ConfirmDialog from './org/ConfirmDialog.vue';
	import ExposedHint from './org/ExposedHint.vue';
	import FingerprintLine from './org/FingerprintLine.vue';
	import InviteDialog from './org/InviteDialog.vue';
	import LeaveDialog from './org/LeaveDialog.vue';
	import LogTab from './org/LogTab.vue';
	import MembersTab from './org/MembersTab.vue';
	import RecoveryRequests from './org/RecoveryRequests.vue';
	import SettingsTab from './org/SettingsTab.vue';
	import TeamsTab from './org/TeamsTab.vue';
	import VaultsTab from './org/VaultsTab.vue';
	import WithdrawnTeams from './org/WithdrawnTeams.vue';
	import { useOrg } from '@@/composables/useOrg';
	import { useServer } from '@@/composables/useServer';
	import { waitsForOrgKey } from '@@/utils/orgs';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';
	import { readInstance } from '@@/utils/server';

	const { t } = useI18n();
	const { login } = useServer();
	const {
		start,
		orgs,
		org,
		chosen,
		warnings,
		waitingOrgs,
		look,
		vaultsHere,
		removeOrg,
	} = useOrg();
	const toPage = inject<((view: 'keys') => void) | null>('toPage', null);

	const isReady = ref(false);
	onMounted(async () => {
		await start().catch(report);
		isReady.value = true;
	});

	const choices = computed(() =>
		orgs.value.map(({ id, name }) => ({ value: id, label: name }))
	);
	const pick = computed({
		get: () => org.value?.id ?? '',
		set: (id: string) => (chosen.value = id),
	});
	// Members come from WireCloud then
	const isCloud = computed(() => !!login.value?.cloud);
	// Only if the server names it
	const cloudUrl = ref<string>();
	watch(
		login,
		async (now) => {
			cloudUrl.value = undefined;
			if (!now?.cloud) return;
			const found = await readInstance(now.origin).catch(() => undefined);
			if (login.value?.origin === now.origin)
				cloudUrl.value = found?.wirecloudUrl;
		},
		{ immediate: true }
	);
	const isManager = computed(
		() => !!org.value && org.value.role !== 'member'
	);
	const toCheck = computed(
		() => warnings.value.filter((w) => w.org === org.value?.id).length
	);
	const isWaiting = computed(
		() => !!org.value && waitingOrgs.value.includes(org.value.id)
	);

	// What this device knows of the keys. Missing as long as they do not open.
	const hasVaults = ref(true);
	const known = shallowRef<Awaited<ReturnType<typeof look>>>();
	watch(
		[org, warnings],
		async ([now]) => {
			const found =
				now && !now.resting
					? await look(now.id).catch(report)
					: undefined;
			const vaults = now && (await vaultsHere(now.id).catch(report));
			if (now !== org.value) return;
			known.value = found ?? undefined;
			hasVaults.value = !vaults || vaults.length > 0;
		},
		{ immediate: true }
	);

	const inviting = ref(false);
	// Stays when the organisation is gone from the list
	const leaving = shallowRef<OrgDto>();
	const deleting = shallowRef<OrgDto>();
	const heading = useTemplateRef<HTMLElement>('heading');
	async function focusHeading() {
		await nextTick();
		heading.value?.focus();
	}
	async function deleted() {
		notify({ title: t('orgSettings.deleted'), type: 'success' });
		await focusHeading();
	}
	const list = useTemplateRef<{ readInvites(): Promise<void> }>('list');
</script>

<template>
	<section
		:aria-label="t('org.title')"
		class="mx-auto flex w-full max-w-[944px] flex-col gap-7 px-8 py-10 max-[760px]:px-4"
	>
		<div class="flex flex-wrap items-center justify-between gap-3">
			<h1
				ref="heading"
				tabindex="-1"
				class="min-w-0 text-[26px] leading-tight font-semibold tracking-tight wrap-anywhere focus:outline-none"
			>
				{{ org?.name ?? t('org.title') }}
			</h1>
			<Button
				v-if="org && isManager && !isCloud && !org.resting"
				@click="inviting = true"
			>
				{{ t('orgInvite.new') }}
			</Button>
		</div>
		<Field
			v-if="orgs.length > 1"
			class="max-w-[320px]"
			:label="t('org.choose')"
		>
			<NativeSelect v-model="pick" :items="choices" />
		</Field>
		<p v-if="!isReady" role="status" class="text-muted">
			{{ t('loading') }}
		</p>
		<p v-else-if="!org" class="text-muted">{{ t('org.none') }}</p>
		<template v-else>
			<Alert v-if="toCheck > 0" status="warn">
				{{ t('keys.inOrg', { org: org.name, n: toCheck }, toCheck) }}
				<template #actions>
					<Button size="sm" variant="soft" @click="toPage?.('keys')">
						{{ t('keys.check') }}
					</Button>
				</template>
			</Alert>
			<WithdrawnTeams
				v-if="!org.resting"
				:key="org.id"
				:org="org.id"
				@left="focusHeading"
			/>
			<RecoveryRequests
				v-if="!org.resting && isManager"
				:key="`recovery ${org.id}`"
				:org="org"
				@left="focusHeading"
			/>
			<ExposedHint v-if="!org.resting" :org="org.id" />
			<Alert v-if="isWaiting" status="info" :title="t('org.waiting')">
				{{
					t(
						waitsForOrgKey(org)
							? 'keys.waitingAdmin'
							: 'keys.waiting'
					)
				}}
			</Alert>
			<p
				v-else-if="!hasVaults && !isManager && !org.resting"
				class="text-muted text-pretty"
			>
				{{ t('org.noVaults') }}
			</p>
			<Alert v-if="isCloud" status="info" :title="t('org.cloudTitle')">
				{{ t('org.cloudText') }}
				<template v-if="cloudUrl" #actions>
					<Button as-child size="sm" variant="soft">
						<a
							:href="cloudUrl"
							target="_blank"
							rel="noopener noreferrer"
						>
							{{ t('org.toCloud') }}
						</a>
					</Button>
				</template>
			</Alert>
			<Alert
				v-if="org.resting"
				status="warn"
				:title="t('org.restingTitle')"
			>
				{{ t('org.restingText') }}
			</Alert>
			<Tabs
				v-else
				:key="org.id"
				default-value="members"
				lazy-mount
				unmount-on-exit
			>
				<TabsList :aria-label="org.name">
					<TabsTrigger value="members">
						{{ t('member.tab') }}
					</TabsTrigger>
					<TabsTrigger value="teams">
						{{ t('member.teams') }}
					</TabsTrigger>
					<TabsTrigger value="vaults">
						{{ t('orgVault.tab') }}
					</TabsTrigger>
					<template v-if="isManager">
						<TabsTrigger value="log">
							{{ t('audit.tab') }}
						</TabsTrigger>
						<TabsTrigger value="settings">
							{{ t('orgSettings.tab') }}
						</TabsTrigger>
					</template>
				</TabsList>
				<TabsContent value="members">
					<MembersTab
						ref="list"
						:org="org"
						:known="known"
						:cloud="isCloud"
						@left="focusHeading"
					/>
				</TabsContent>
				<TabsContent value="teams">
					<TeamsTab
						:org="org"
						:known="known"
						:cloud="isCloud"
						@left="focusHeading"
					/>
				</TabsContent>
				<TabsContent value="vaults">
					<VaultsTab :org="org" @left="focusHeading" />
				</TabsContent>
				<template v-if="isManager">
					<TabsContent value="log">
						<LogTab :org="org" />
					</TabsContent>
					<TabsContent value="settings">
						<SettingsTab
							:org="org"
							:cloud="isCloud"
							@delete="deleting = org"
							@left="focusHeading"
						/>
					</TabsContent>
				</template>
			</Tabs>
			<section
				v-if="known"
				class="border-line flex flex-col gap-3 border-t pt-7"
			>
				<h2 class="text-lg font-semibold tracking-tight">
					{{ t('keys.mine') }}
				</h2>
				<p class="text-muted max-w-[620px] text-pretty">
					{{ t('keys.mineText') }}
				</p>
				<FingerprintLine :label="t('keys.own')" :value="known.own" />
				<FingerprintLine
					v-if="known.org"
					:label="
						t(known.org.isCompared ? 'keys.org' : 'keys.orgSeen')
					"
					:value="known.org.print"
				/>
			</section>
			<div v-if="!isCloud" class="border-line border-t pt-7">
				<Button
					variant="text"
					size="sm"
					class="text-danger"
					@click="leaving = org"
				>
					{{ t('org.leave') }}
				</Button>
			</div>

			<InviteDialog
				v-if="inviting"
				v-model:open="inviting"
				:org="org"
				@invited="list?.readInvites()"
			/>
		</template>
		<ConfirmDialog
			v-if="deleting"
			open
			:title="t('orgSettings.deleteTitle', { name: deleting.name })"
			:texts="[t('orgSettings.deleteText'), t('orgSettings.deleteLog')]"
			:submit="t('orgSettings.delete')"
			danger
			:word="deleting.name"
			:task="() => removeOrg(deleting!.id)"
			@update:open="!$event && (deleting = undefined)"
			@done="deleted"
		/>
		<LeaveDialog
			v-if="leaving"
			:org="leaving"
			open
			@update:open="!$event && (leaving = undefined)"
			@left="focusHeading"
		/>
	</section>
</template>
