<script lang="ts" setup>
	import { computed, ref, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import OrgFailure from './OrgFailure.vue';
	import { useOrg } from '@@/composables/useOrg';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ created: [] }>();

	const { t } = useI18n();
	const { create } = useOrg();
	const name = ref('');
	const valid = computed(() => !!name.value.trim());
	const busy = ref(false);
	const failure = shallowRef<Failure>();
	async function submit() {
		if (busy.value || !valid.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			await create(name.value.trim());
			notify({ title: t('org.created'), type: 'success' });
			open.value = false;
			emit('created');
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error, 'create');
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="!busy"
	>
		<DialogContent
			:title="t('org.create')"
			:description="t('org.createText')"
			:close-label="t('common.close')"
			:closable="!busy"
			size="sm"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<Field :label="t('org.name')">
					<Input
						v-model="name"
						data-autofocus
						maxlength="255"
						autocomplete="off"
						spellcheck="false"
					/>
				</Field>
				<OrgFailure v-if="failure" :failure="failure" />
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button type="submit" :loading="busy" :disabled="!valid">
						{{ t('org.create') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
