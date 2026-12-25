<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { LogOut, WifiOff } from '@lucide/vue';
	import { Banner, Button } from '@wirecore/wirelayer-vue';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { report } from '@@/utils/report';

	// `popup`: little room, and being signed out has a view of its own there.
	// `settings`: this is the way there, not shown in them.
	const props = defineProps<{ popup?: boolean; settings?: boolean }>();
	const emit = defineEmits<{ signIn: []; settings: [] }>();

	const { t } = useI18n();
	const { notice, pendingCount, isWithoutLogin, goOn } = useSyncNotice();

	const shown = computed(() => {
		const n = pendingCount.value;
		switch (notice.value) {
			case undefined:
				return undefined;
			case 'signedOut':
				return isWithoutLogin.value || props.popup
					? undefined
					: {
							title: t('sync.signInAgain'),
							text: t('sync.stillHere'),
						};
			case 'offline':
				return {
					title: t('sync.offlineTitle'),
					text: t('sync.offlineText', { n }, n),
				};
			case 'otherAccount':
				return {
					title: t('sync.stopped'),
					text: t('server.otherAccount'),
				};
			case 'older':
				return { title: t('older.title'), text: t('older.short') };
			case 'deviceFull':
				return {
					title: t('sync.stopped'),
					text: t('storage.deviceFull'),
				};
			case 'accountFull':
				return {
					title: t('sync.accountFull'),
					text: t('sync.accountFullText'),
				};
			case 'refused':
				return {
					title: t('sync.refused'),
					text: t('sync.refusedText'),
				};
			// The settings show it themselves
			case 'move':
				return props.settings
					? undefined
					: {
							title: t('serverMove.open'),
							text: t('serverMove.inSettings'),
						};
			default:
				return {
					title: t('sync.failing'),
					text: t('sync.failingText'),
				};
		}
	});
	const isPlain = computed(
		() => notice.value === 'offline' || notice.value === 'signedOut'
	);
</script>

<template>
	<!-- Stays, and says only what is new: neither the number of changes nor
	     another try is read out. The banner itself is silent. -->
	<p role="status" class="sr-only">{{ shown?.title }}</p>
	<Banner
		v-if="shown"
		:variant="notice === 'offline' ? 'info' : 'warn'"
		:icon="
			notice === 'offline'
				? WifiOff
				: notice === 'signedOut'
					? LogOut
					: undefined
		"
		class="shrink-0"
		:class="popup ? 'px-3.5 text-[13px]' : 'flex-wrap'"
		data-notice
	>
		<span aria-live="off">
			<template v-if="popup && notice === 'offline'">
				{{ t('sync.offlineShort', { n: pendingCount }, pendingCount) }}
			</template>
			<template v-else>
				<span class="font-semibold">{{ shown.title }}</span>
				{{ ' ' }}
				<span v-if="!popup">{{ shown.text }}</span>
			</template>
		</span>
		<template
			v-if="notice === 'signedOut' || (!isPlain && !settings)"
			#actions
		>
			<template v-if="notice === 'signedOut'">
				<Button size="sm" @click="emit('signIn')">
					{{ t('server.signIn') }}
				</Button>
				<Button size="sm" variant="text" @click="goOn().catch(report)">
					{{ t('sync.goOn') }}
				</Button>
			</template>
			<Button
				v-else
				size="sm"
				variant="outline"
				@click="emit('settings')"
			>
				{{ t('popup.settings') }}
			</Button>
		</template>
	</Banner>
</template>
