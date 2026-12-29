<script lang="ts" setup>
	import { computed, nextTick, onMounted, ref, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button } from '@wirecore/wirelayer-vue';
	import ResetDialog from '@@/components/ResetDialog.vue';
	import AccountSection from '@@/components/page/server/AccountSection.vue';
	import OrgSection from '@@/components/page/settings/OrgSection.vue';
	import DisplaySection from '@@/components/page/settings/DisplaySection.vue';
	import SavingSection from '@@/components/page/settings/SavingSection.vue';
	import StorageSection from '@@/components/page/settings/StorageSection.vue';
	import UnlockSection from '@@/components/page/settings/UnlockSection.vue';
	import type { SavingMethod } from '@@/types/items';

	const props = defineProps<{
		savingMethod: SavingMethod;
		entries: number;
	}>();
	const emit = defineEmits<{ signIn: []; invites: []; org: [] }>();

	const { t } = useI18n();
	const local = computed(() => props.savingMethod === 'local');
	const resetOpen = ref(false);

	// After a move or a new recovery key this view is new and nothing has focus
	const heading = useTemplateRef<HTMLElement>('heading');
	async function keepFocus() {
		await nextTick();
		if (document.activeElement === document.body) heading.value?.focus();
	}
	onMounted(keepFocus);
</script>

<template>
	<div class="mx-auto flex w-full max-w-[760px] flex-col gap-7 px-8 py-10">
		<h1
			ref="heading"
			tabindex="-1"
			class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
		>
			{{ t('popup.settings') }}
		</h1>

		<StorageSection
			:saving-method="savingMethod"
			:entries="entries"
			@sign-in="emit('signIn')"
			@left="keepFocus"
		/>
		<AccountSection
			v-if="savingMethod === 'server'"
			@invites="emit('invites')"
		/>
		<OrgSection v-if="savingMethod === 'server'" @org="emit('org')" />
		<UnlockSection :saving-method="savingMethod" />
		<SavingSection />
		<DisplaySection />

		<section class="border-line border-t pt-7">
			<div class="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-3">
				<div class="flex min-w-0 flex-[1_1_260px] flex-col gap-0.5">
					<h2 class="text-lg font-semibold tracking-tight">
						{{ t('settings.resetTitle') }}
					</h2>
					<p class="text-muted text-[13px]">
						{{ t('settings.resetText') }}
						<template v-if="!local">
							{{ t('reset.allDevices') }}
						</template>
					</p>
				</div>
				<Button
					variant="text"
					size="sm"
					class="text-danger"
					@click="resetOpen = true"
				>
					{{ t('settings.reset') }}
				</Button>
			</div>
		</section>

		<Button as-child variant="link" size="sm" class="self-start">
			<a href="/licences.txt" target="_blank" rel="noopener noreferrer">
				{{ t('settings.licences') }}
			</a>
		</Button>

		<ResetDialog v-model:open="resetOpen" />
	</div>
</template>
