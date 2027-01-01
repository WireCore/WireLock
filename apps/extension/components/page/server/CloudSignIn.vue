<script lang="ts" setup>
	// The way in at a server which signs people in through WireCloud
	import { useI18n } from 'vue-i18n';
	import { Cloud } from '@lucide/vue';
	import { Button } from '@wirecore/wirelayer-vue';
	import { vFocus } from '@@/utils/focus';

	// `focus`: nothing above says what happened
	// `again`: the vault is there, and its place not to choose
	defineProps<{ focus: boolean; again?: boolean }>();
	const emit = defineEmits<{ submit: []; other: []; leave: [] }>();

	const { t } = useI18n();
</script>

<template>
	<div class="flex flex-col gap-3">
		<Button v-focus="focus" :leading-icon="Cloud" @click="emit('submit')">
			{{ t('cloud.signIn') }}
		</Button>
		<Button variant="text" @click="emit('other')">
			{{ t('cloud.other') }}
		</Button>
		<Button v-if="!again" variant="text" @click="emit('leave')">
			{{ t('setup.back') }}
		</Button>
	</div>
</template>
