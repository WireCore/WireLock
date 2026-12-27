<script lang="ts" setup>
	import { computed, ref, shallowRef, useTemplateRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { MemberDto, OrgDto } from '@wirelock/client';
	import { fingerprint } from '@wirelock/core';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import FingerprintLine from './FingerprintLine.vue';
	import KeyWarning from './KeyWarning.vue';
	import OrgFailure from './OrgFailure.vue';
	import RemoveDialog from './RemoveDialog.vue';
	import { useOrg } from '@@/composables/useOrg';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { memberName, type Role } from '@@/utils/orgs';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const open = defineModel<boolean>('open', { required: true });
	const props = defineProps<{
		org: OrgDto;
		member: MemberDto;
		known: Awaited<ReturnType<ReturnType<typeof useOrg>['look']>>;
		cloud: boolean;
	}>();
	const emit = defineEmits<{ changed: [isGone: boolean] }>();

	const { t } = useI18n();
	const { warnings, changeRole } = useOrg();

	const name = computed(() => memberName(props.member) ?? '');
	const mayEdit = computed(
		() =>
			!props.cloud &&
			props.org.role !== 'member' &&
			(props.member.role !== 'owner' || props.org.role === 'owner')
	);
	const roles = computed(() =>
		(['owner', 'admin', 'member'] as const)
			.filter((one) => one !== 'owner' || props.org.role === 'owner')
			.map((value) => ({ value, label: t(`org.${value}`) }))
	);
	const role = ref<Role>(props.member.role);
	const isChanged = computed(() => role.value !== props.member.role);
	const isManager = (one: Role) => one !== 'member';

	const teams = computed(() =>
		(props.org.teams ?? [])
			.filter(({ members }) => members.includes(props.member.id))
			.map((team) => team.name)
			.join(', ')
	);

	const about = computed(() =>
		warnings.value.filter(
			(w) => w.org === props.org.id && w.member === props.member.id
		)
	);
	const print = ref<string>();
	watch(
		() => props.member.key?.publicKey,
		async (publicKey) => {
			print.value = undefined;
			const made = publicKey && (await fingerprint(publicKey));
			if (made && publicKey === props.member.key?.publicKey)
				print.value = made;
		},
		{ immediate: true }
	);
	const state = computed(() => {
		const { id, key } = props.member;
		if (!key) return t('member.stateNone');
		switch (props.known?.stateOf(id, key)) {
			case 'compared':
				return t('member.stateCompared');
			case 'changed':
				return t('member.stateChanged');
			case 'seen':
				return t('member.stateSeen');
			default:
				return t('member.stateNew');
		}
	});

	const busy = ref(false);
	const failure = shallowRef<Failure>();
	// They have become a manager, and the org key is not there yet
	const isWaiting = ref(false);
	async function save() {
		if (busy.value || !isChanged.value) return;
		const { id, role: before } = props.member;
		busy.value = true;
		failure.value = undefined;
		try {
			await changeRole(props.org.id, id, role.value);
			emit('changed', false);
			const isNew = !isManager(before) && isManager(role.value);
			const isDone =
				!isNew ||
				(props.member.key &&
					props.known?.stateOf(id, props.member.key) === 'compared');
			if (isDone) {
				notify({ title: t('member.saved'), type: 'success' });
				open.value = false;
			} else isWaiting.value = true;
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error);
		} finally {
			busy.value = false;
		}
	}
	const waitingText = computed(() =>
		!props.member.key
			? t('member.confirmLater')
			: // The question comes with the pass
				props.org.orgKey?.own ||
				  about.value.some(({ reason }) => reason === 'confirm')
				? t('member.confirmNow')
				: t('member.confirmOther')
	);
	const form = useTemplateRef<HTMLElement>('form');
	function accepted() {
		isWaiting.value = false;
		// The warning with the button goes, and this one stays
		form.value?.querySelector<HTMLElement>('[data-close]')?.focus();
		emit('changed', false);
	}

	const removing = ref(false);
</script>

<template>
	<RemoveDialog
		v-if="removing"
		v-model:open="open"
		:org="org"
		:member="member"
		@removed="emit('changed', true)"
	/>
	<Dialog v-else v-model:open="open">
		<DialogContent
			:title="name"
			:close-label="t('common.close')"
			size="lg"
			title-position="header"
		>
			<form ref="form" class="flex flex-col gap-5" @submit.prevent="save">
				<p v-if="member.name" class="text-muted wrap-anywhere">
					{{ member.email }}
				</p>
				<Alert v-if="member.ending || member.resting" status="info">
					{{
						t(
							member.ending
								? 'member.endingText'
								: 'member.restingText'
						)
					}}
				</Alert>

				<Alert v-if="isWaiting" status="info" role="status">
					{{ waitingText }}
				</Alert>
				<KeyWarning
					v-for="(warning, i) in about"
					:key="`${warning.reason} ${!!warning.key} ${i}`"
					:warning="warning"
					:name="name"
					@accepted="accepted"
				/>
				<div v-if="about.length === 0" class="flex flex-col gap-2">
					<FingerprintLine
						v-if="print"
						:label="t('keys.only')"
						:value="print"
					/>
					<p class="text-muted text-[13px] text-pretty">
						{{ state }}
						<template v-if="print">
							{{ t('keys.proof') }}
						</template>
					</p>
				</div>

				<Field
					v-if="mayEdit"
					class="max-w-[280px]"
					:label="t('member.role')"
				>
					<NativeSelect
						v-model="role"
						:items="roles"
						:disabled="busy"
					/>
				</Field>
				<p v-else>
					{{ t('member.role') }}: {{ t(`org.${member.role}`) }}
					<span
						v-if="!cloud && org.role === 'admin'"
						class="text-muted block text-[13px]"
					>
						{{ t('member.ownersOnly') }}
					</span>
				</p>
				<p v-if="teams">{{ t('member.teams') }}: {{ teams }}</p>
				<p
					v-if="isChanged && !isManager(member.role)"
					class="text-muted text-pretty"
				>
					{{ t('member.adminText') }}
				</p>
				<p
					v-else-if="isChanged && !isManager(role)"
					class="text-muted text-pretty"
				>
					{{ t('member.demoteText') }}
				</p>
				<OrgFailure v-if="failure" :failure="failure" />

				<div
					v-if="mayEdit"
					class="border-line flex flex-wrap items-center gap-3 border-t pt-4"
				>
					<p class="text-muted min-w-0 flex-[1_1_260px] text-[13px]">
						{{ t('member.removeText') }}
					</p>
					<Button
						variant="text"
						size="sm"
						class="text-danger"
						:disabled="busy"
						@click="removing = true"
					>
						{{ t('member.remove') }}
					</Button>
				</div>
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="text" data-close @click="open = false">
						{{ t(isChanged ? 'common.cancel' : 'common.close') }}
					</Button>
					<Button
						v-if="mayEdit"
						type="submit"
						:loading="busy"
						:disabled="!isChanged"
					>
						{{ t('common.save') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
