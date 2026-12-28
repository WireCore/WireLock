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
	import { Server } from '@lucide/vue';
	import type { OrgDto, ProvisionerDto } from '@wirelock/client';
	import { Badge, Button } from '@wirecore/wirelayer-vue';
	import ConfirmDialog from './ConfirmDialog.vue';
	import OrgFailure from './OrgFailure.vue';
	import ProvisionerDialog from './ProvisionerDialog.vue';
	import SettingsRow from '@@/components/page/settings/SettingsRow.vue';
	import { useOrg } from '@@/composables/useOrg';
	import { useServer } from '@@/composables/useServer';
	import { useSync } from '@@/composables/useSync';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const props = defineProps<{ org: OrgDto }>();
	// The button with the focus is gone
	const emit = defineEmits<{ left: [] }>();

	const { t, locale } = useI18n();
	const { status } = useServer();
	const { unproven } = useSync();
	const { provisioner, makeProvisioner, removeProvisioner, warnings } =
		useOrg();

	// Undefined: not known yet
	const found = shallowRef<ProvisionerDto | null>();
	const failure = shallowRef<Failure>();
	async function read() {
		try {
			found.value = await provisioner(props.org.id);
			failure.value = undefined;
		} catch (error) {
			report(error);
			if (found.value === undefined) failure.value = orgFailureOf(error);
		}
	}
	watch(() => status.value.syncedAt, read, { immediate: true });

	const isWrong = computed(() =>
		warnings.value.some(
			({ org, member, reason }) =>
				org === props.org.id &&
				!!member &&
				member === found.value?.memberId &&
				['forged', 'changed', 'unusable'].includes(reason)
		)
	);
	const time = (at: number) =>
		new Intl.DateTimeFormat(locale.value, {
			dateStyle: 'medium',
			timeStyle: 'short',
		}).format(at);
	const state = computed(() => {
		const now = found.value;
		const isHidden = unproven.value.includes(props.org.id);
		// The server may also not answer here
		if (now === undefined && !isHidden) return {};
		if (now === undefined)
			return {
				badge: t('provisioner.key'),
				text: t('provisioner.unproven'),
			};
		if (!now) return { badge: t('provisioner.none') };
		if (now.expiresAt !== null)
			return {
				badge: t('provisioner.start'),
				text: t('provisioner.startText', { date: time(now.expiresAt) }),
			};
		if (isWrong.value)
			return {
				badge: t('provisioner.changed'),
				text: t('provisioner.changedText'),
				variant: 'warn' as const,
			};
		if (!now.hasKey)
			return {
				badge: t('provisioner.key'),
				text: t(
					isHidden ? 'provisioner.unproven' : 'provisioner.keyText'
				),
			};
		return {
			badge: t('provisioner.runs'),
			text:
				now.seenAt === null
					? t('provisioner.notSeen')
					: t('provisioner.seen', { date: time(now.seenAt) }),
			variant: now.seenAt === null ? undefined : ('success' as const),
		};
	});
	const mayStart = computed(
		() => !!props.org.orgKey && !!props.org.adminsSeeAll
	);
	const text = computed(
		() =>
			state.value.text ??
			t(mayStart.value ? 'provisioner.text' : 'provisioner.needsAll')
	);

	const asked = ref<'setup' | 'remove'>();
	// Only here, and only as long as the dialog is open
	const access = ref<string>();
	const make = async () => {
		access.value = await makeProvisioner(props.org.id);
	};
	const question = computed(() =>
		asked.value === 'setup'
			? {
					title: t('provisioner.setupTitle'),
					texts: [
						`${t('provisioner.can')}. ${t('provisioner.canText')}`,
						t('provisioner.risk'),
						...(found.value ? [t('provisioner.replaces')] : []),
					],
					submit: t('provisioner.make'),
					task: make,
				}
			: {
					title: t('provisioner.removeTitle'),
					texts:
						found.value?.expiresAt === null
							? [
									t('provisioner.removeText'),
									...(found.value.hasKey
										? [t('provisioner.removeKeys')]
										: []),
									t('provisioner.removeFile'),
								]
							: [t('provisioner.removeAccess')],
					submit: t('provisioner.remove'),
					danger: true,
					task: () => removeProvisioner(props.org.id),
				}
	);
	const row = useTemplateRef<HTMLElement>('row');
	// The button is gone if the access was used meanwhile
	async function close() {
		access.value = undefined;
		await nextTick();
		const button = row.value?.querySelector<HTMLElement>('[data-setup]');
		if (button) button.focus();
		else emit('left');
	}
	async function done() {
		notify({
			title: t(access.value ? 'provisioner.made' : 'provisioner.removed'),
			type: 'success',
		});
		asked.value = undefined;
		await read();
		await nextTick();
		const at = document.activeElement;
		if (!access.value && (!at || at === document.body)) emit('left');
	}
</script>

<template>
	<div ref="row" class="flex flex-col gap-3" data-provisioner>
		<SettingsRow
			:icon="Server"
			:title="t('provisioner.title')"
			:text="text"
		>
			<Badge v-if="state.badge" :variant="state.variant">{{
				state.badge
			}}</Badge>
			<template v-if="found !== undefined">
				<Button
					v-if="found?.expiresAt !== null"
					variant="outline"
					size="sm"
					data-setup
					:disabled="!mayStart"
					:aria-label="
						t(found ? 'provisioner.againOf' : 'provisioner.setupOf')
					"
					@click="asked = 'setup'"
				>
					{{ t(found ? 'provisioner.again' : 'provisioner.setup') }}
				</Button>
				<Button
					v-if="found"
					variant="text"
					size="sm"
					class="text-danger"
					:aria-label="t('provisioner.removeOf')"
					@click="asked = 'remove'"
				>
					{{ t('provisioner.remove') }}
				</Button>
			</template>
		</SettingsRow>
		<OrgFailure v-if="failure" :failure="failure" />
		<ConfirmDialog
			v-if="asked"
			open
			form="provisioner"
			v-bind="question"
			@update:open="!$event && (asked = undefined)"
			@done="done"
		/>
		<ProvisionerDialog
			v-if="access && !asked"
			:access="access"
			@close="close"
		/>
	</div>
</template>
