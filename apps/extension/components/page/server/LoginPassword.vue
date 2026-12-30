<script lang="ts" setup>
	import { ref } from 'vue';
	import { PasswordInput } from '@wirecore/wirelayer-vue';

	const password = defineModel<string>({ required: true });
	defineProps<{ autocomplete: 'current-password' | 'new-password' }>();

	const isShown = ref(false);
</script>

<template>
	<!-- While it shows it is a text field, which the browser could keep on the disk: `off` is a
		precaution -->
	<PasswordInput
		v-model="password"
		v-model:visible="isShown"
		:autocomplete="isShown ? 'off' : autocomplete"
		spellcheck="false"
	/>
</template>
