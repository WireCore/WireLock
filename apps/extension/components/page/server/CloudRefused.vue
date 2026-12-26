<script lang="ts" setup>
	// Why the sign-in through WireCloud has not worked, and the ways on
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { vFocus } from '@@/utils/focus';
	import type { Failure } from '@@/utils/serverErrors';
	import type { CloudReason } from '@@/utils/wirecloud';

	// `reason`: undefined if the server or the connection was it. `link`: the app of
	// WireCloud, if the server names it. `hasCopy`: the entries are here.
	const props = defineProps<{
		reason?: CloudReason | 'otherAccount';
		failure: Failure;
		host: string;
		link?: string;
		hasCopy: boolean;
	}>();
	const emit = defineEmits<{
		again: [];
		other: [];
		address: [];
		signOut: [];
		goOn: [];
		leave: [];
	}>();

	const { t } = useI18n();

	const isOther = computed(
		() =>
			props.reason === 'email_conflict' || props.reason === 'otherAccount'
	);
	// In WireCloud itself something has to be done first
	const linkText = computed(() => {
		if (!props.link) return undefined;
		if (props.reason === 'subscription_required') return t('cloud.view');
		if (props.reason === 'mfa_required') return t('cloud.setUp');
		return undefined;
	});
	const status = computed(() => {
		if (props.reason === 'account_suspended') return 'danger';
		return props.reason === 'mfa_required' ||
			props.reason === 'subscription_required'
			? 'info'
			: 'warn';
	});
</script>

<template>
	<Alert
		v-focus
		:status="status"
		tabindex="-1"
		:title="failure.title && t(failure.title, { host })"
	>
		<template v-if="reason === 'account_suspended' && hasCopy">
			{{ t('cloud.readable') }}
		</template>
		{{ t(failure.text, { n: failure.n }, failure.n ?? 1) }}
	</Alert>
	<div class="flex flex-wrap gap-2">
		<Button v-if="linkText" as-child>
			<a :href="link" target="_blank" rel="noopener noreferrer">
				{{ linkText }}
			</a>
		</Button>
		<Button v-else-if="isOther" @click="emit('other')">
			{{ t('cloud.other') }}
		</Button>
		<Button v-if="!isOther && !linkText" @click="emit('again')">
			{{ t('server.retry') }}
		</Button>
		<Button
			v-if="reason === 'otherAccount'"
			variant="text"
			@click="emit('signOut')"
		>
			{{ t('server.signOutHere') }}
		</Button>
		<Button
			v-if="reason === 'subscription_required'"
			variant="text"
			@click="emit('address')"
		>
			{{ t('cloud.ownServer') }}
		</Button>
		<Button
			v-else-if="reason === 'account_suspended' && hasCopy"
			variant="text"
			@click="emit('goOn')"
		>
			{{ t('sync.goOn') }}
		</Button>
		<Button
			v-else-if="reason === 'no_grant' || reason === 'app_not_available'"
			variant="text"
			@click="emit('other')"
		>
			{{ t('cloud.other') }}
		</Button>
		<Button v-else variant="text" @click="emit('leave')">
			{{ t('setup.back') }}
		</Button>
		<!-- Once it is there -->
		<Button
			v-if="reason === 'subscription_required' && linkText"
			variant="text"
			@click="emit('again')"
		>
			{{ t('server.retry') }}
		</Button>
	</div>
</template>
