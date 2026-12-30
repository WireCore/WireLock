<script lang="ts" setup>
	import { computed, ref, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { OrgDto } from '@wirelock/client';
	import {
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import OrgFailure from './OrgFailure.vue';
	import { useOrg } from '@@/composables/useOrg';
	import { useServer } from '@@/composables/useServer';
	import { copyText } from '@@/utils/clipboard';
	import { vFocus } from '@@/utils/focus';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import type { OrgInvite, Role } from '@@/utils/orgs';
	import { report } from '@@/utils/report';

	const open = defineModel<boolean>('open', { required: true });
	const props = defineProps<{ org: OrgDto }>();
	const emit = defineEmits<{ invited: [] }>();

	const { t, locale } = useI18n();
	const { login } = useServer();
	const { invite } = useOrg();

	const email = ref('');
	const role = ref<Role>('member');
	const roles = computed(() =>
		(['member', 'admin'] as const).map((value) => ({
			value,
			label: t(`org.${value}`),
		}))
	);
	const team = ref('');
	const teams = computed(() => [
		{ value: '', label: t('orgInvite.noTeam') },
		...(props.org.teams ?? []).map(({ id, name }) => ({
			value: id,
			label: name,
		})),
	]);

	// Only here, and only as long as the dialog is open
	const made = shallowRef<OrgInvite>();
	const busy = ref(false);
	const failure = shallowRef<Failure>();
	const valid = computed(() => email.value.includes('@'));
	async function submit() {
		if (busy.value || !valid.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			made.value = await invite(props.org.id, {
				email: email.value.trim(),
				role: role.value,
				...(team.value && { teamId: team.value }),
			});
			emit('invited');
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error);
		} finally {
			busy.value = false;
		}
	}

	const until = computed(() =>
		new Date(made.value?.expiresAt ?? 0).toLocaleDateString(locale.value, {
			dateStyle: 'long',
		})
	);
	const copy = (withAddress: boolean) => {
		const { code } = made.value!;
		const address = login.value?.origin ?? '';
		return copyText(
			withAddress ? t('orgInvite.both', { address, code }) : code,
			t('orgInvite.copied'),
			t('recoveryKey.copyFailed')
		);
	};
</script>

<template>
	<!-- Not while it is made: its code would never have been shown -->
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="
				made
					? t('orgInvite.codeFor', { email: made.email })
					: t('orgInvite.new')
			"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
		>
			<div v-if="made" class="flex flex-col gap-4">
				<code
					class="border-line rounded-md border p-4 text-center font-mono text-xl"
					data-code
					>{{ made.code }}</code
				>
				<p class="text-pretty">
					{{ t('orgInvite.codeText', { date: until }) }}
				</p>
				<p class="text-muted text-pretty">{{ t('orgInvite.once') }}</p>
				<div class="flex flex-wrap gap-2">
					<Button variant="outline" size="sm" @click="copy(false)">
						{{ t('orgInvite.copy') }}
					</Button>
					<Button variant="outline" size="sm" @click="copy(true)">
						{{ t('orgInvite.copyBoth') }}
					</Button>
				</div>
				<Button v-focus class="self-end" @click="open = false">
					{{ t('orgInvite.done') }}
				</Button>
			</div>
			<form
				v-else
				class="flex flex-col gap-4"
				novalidate
				@submit.prevent="submit"
			>
				<Field
					:label="t('orgInvite.email')"
					:error="
						failure?.field === 'email' ? t(failure.text) : undefined
					"
				>
					<Input
						v-model="email"
						type="email"
						data-autofocus
						autocomplete="off"
						spellcheck="false"
						:invalid="failure?.field === 'email'"
					/>
				</Field>
				<Field :label="t('member.role')">
					<NativeSelect v-model="role" :items="roles" />
				</Field>
				<p v-if="role === 'admin'" class="text-muted text-pretty">
					{{ t('member.adminText') }}
				</p>
				<Field v-if="teams.length > 1" :label="t('orgInvite.team')">
					<NativeSelect v-model="team" :items="teams" />
				</Field>
				<OrgFailure
					v-if="failure && failure.field !== 'email'"
					:failure="failure"
				/>
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button type="submit" :loading="busy" :disabled="!valid">
						{{ t('orgInvite.create') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
