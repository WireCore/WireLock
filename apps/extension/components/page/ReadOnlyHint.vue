<script lang="ts" setup>
	import { computed, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Eye } from '@lucide/vue';
	import { useOrg, type SharedWith } from '@@/composables/useOrg';
	import { memberName } from '@@/utils/orgs';
	import { report } from '@@/utils/report';

	// Of a shared vault which one may only read
	const props = defineProps<{ vault: string }>();

	const { t, locale } = useI18n();
	const { sharedWith } = useOrg();
	const shared = shallowRef<SharedWith>();
	watch(
		() => props.vault,
		async (id) => {
			shared.value = undefined;
			const found = await sharedWith(id).catch(report);
			if (found && id === props.vault) shared.value = found;
		},
		{ immediate: true }
	);

	const SHOWN = 5;
	// Who has the right, as the server says it
	function named(right: string): string {
		if (!shared.value) return '';
		const { org, grants, people } = shared.value;
		const names = grants
			.filter((grant) => grant.right === right)
			.flatMap(({ granteeType, granteeId }) => {
				if (granteeType === 'org') return [t('share.admins')];
				if (granteeType === 'member')
					return (
						memberName(people.find(({ id }) => id === granteeId)) ??
						[]
					);
				const team = org.teams?.find(({ id }) => id === granteeId);
				return team ? [t('rights.team', { name: team.name })] : [];
			});
		const more = names.length - SHOWN;
		return new Intl.ListFormat(locale.value).format([
			...names.slice(0, SHOWN),
			...(more > 0 ? [t('rights.more', { n: more })] : []),
		]);
	}
	const text = computed(() => {
		const write = named('write');
		const manage = named('manage');
		return [
			write && t('rights.write', { names: write }),
			manage && t('rights.manage', { names: manage }),
		]
			.filter(Boolean)
			.join(' ');
	});
</script>

<template>
	<p class="text-muted flex gap-2 px-6 pb-3 text-[13px]">
		<Eye class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
		<span class="wrap-anywhere">
			<span class="text-fg font-semibold">
				{{ t('rights.readOnly') }}
			</span>
			{{ ' ' }}
			{{ text || t('rights.readOnlyText') }}
		</span>
	</p>
</template>
