<script lang="ts" setup>
	import { onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Building2, Plus, Ticket } from '@lucide/vue';
	import { Button } from '@wirecore/wirelayer-vue';
	import SettingsRow from './SettingsRow.vue';
	import SettingsSection from './SettingsSection.vue';
	import CreateOrgDialog from '@@/components/page/org/CreateOrgDialog.vue';
	import JoinDialog from '@@/components/page/org/JoinDialog.vue';
	import { useOrg } from '@@/composables/useOrg';
	import { useServer } from '@@/composables/useServer';
	import { readUser } from '@@/utils/account';
	import { report } from '@@/utils/report';
	import { readInstance } from '@@/utils/server';

	const emit = defineEmits<{ org: [] }>();

	const { t } = useI18n();
	const { login, state } = useServer();
	const { start, orgs, chosen } = useOrg();
	onMounted(() => start().catch(report));

	// As the server decides it. Unknown until it has answered.
	const mayCreate = ref(false);
	watch(
		[() => login.value?.token, state],
		async ([token, now]) => {
			mayCreate.value = false;
			if (!token || now !== 'connected' || login.value!.cloud) return;
			const { origin } = login.value!;
			const may =
				(await readInstance(origin).catch(report))?.registration ===
					'open' || !!(await readUser().catch(report))?.isAdmin;
			// Meanwhile there may be another login
			if (login.value?.origin === origin) mayCreate.value = may;
		},
		{ immediate: true }
	);

	const creating = ref(false);
	const joining = ref(false);
	function open(id: string) {
		chosen.value = id;
		emit('org');
	}
</script>

<template>
	<SettingsSection
		v-if="!login?.cloud || orgs.length > 0"
		:title="t('org.several')"
		:text="t(login?.cloud ? 'org.cloudTitle' : 'org.about')"
	>
		<SettingsRow
			v-for="{ id, name, role } in orgs"
			:key="id"
			:icon="Building2"
			:title="name"
			:text="t(`org.${role}`)"
		>
			<Button
				variant="outline"
				size="sm"
				:aria-label="t('org.openOf', { name })"
				@click="open(id)"
			>
				{{ t('org.open') }}
			</Button>
		</SettingsRow>
		<template v-if="!login?.cloud && login?.token">
			<SettingsRow
				:icon="Ticket"
				:title="t('org.code')"
				:text="t('org.codeText')"
			>
				<Button
					variant="outline"
					size="sm"
					:aria-label="t('org.enterCode')"
					@click="joining = true"
				>
					{{ t('org.enter') }}
				</Button>
			</SettingsRow>
			<SettingsRow
				v-if="mayCreate"
				:icon="Plus"
				:title="t('org.create')"
				:text="t('org.createText')"
			>
				<Button
					variant="outline"
					size="sm"
					:aria-label="t('org.create')"
					@click="creating = true"
				>
					{{ t('org.make') }}
				</Button>
			</SettingsRow>
		</template>
		<CreateOrgDialog
			v-if="creating"
			v-model:open="creating"
			@created="emit('org')"
		/>
		<JoinDialog
			v-if="joining"
			v-model:open="joining"
			@joined="emit('org')"
		/>
	</SettingsSection>
</template>
