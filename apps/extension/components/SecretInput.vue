<script lang="ts" setup>
	import { onMounted, onUnmounted, ref, useTemplateRef } from 'vue';
	import { Eye, EyeOff } from '@lucide/vue';
	import {
		Input,
		useTranslations,
		type TextFieldHandle,
	} from '@wirecore/wirelayer-vue';

	// For what no browser may offer to save: the master password, and those of files.
	// Firefox offers it for every field that is or was `type="password"`, so this one is a
	// text field at all times, whose characters are hidden by CSS. A login password belongs
	// into `PasswordInput`.
	defineOptions({ inheritAttrs: false });
	defineProps<{ invalid?: boolean; readOnly?: boolean }>();
	const secret = defineModel<string>();

	const { passwordInput: texts } = useTranslations();
	const isShown = ref(false);
	// Both keep it out of the files of the browser. Chromium knows only `off` for that, and
	// Firefox could take a field with `off` as the user name of a login password.
	const autocomplete = import.meta.env.FIREFOX ? 'one-time-code' : 'off';
	const input = useTemplateRef<TextFieldHandle>('input');
	defineExpose({ focus: () => input.value?.focus() });

	function toggle() {
		const field = input.value?.element;
		if (field && !field.disabled && !field.readOnly)
			isShown.value = !isShown.value;
	}
	// Hidden again once it is sent, as `PasswordInput` does
	const hide = () => (isShown.value = false);
	let form: HTMLFormElement | null | undefined;
	onMounted(() => {
		form = input.value?.element?.form;
		form?.addEventListener('submit', hide);
	});
	onUnmounted(() => form?.removeEventListener('submit', hide));
	// What a password field does by itself
	function keep(event: Event) {
		if (!isShown.value) event.preventDefault();
	}
	// On Linux what a mouse or a key selects is copied at once, for the middle mouse button.
	// What code selects is not, so it does that instead, and always takes all.
	function selectAll(event: Event) {
		event.preventDefault();
		input.value?.focus();
		input.value?.select();
	}
	function onKeydown(event: KeyboardEvent) {
		unselected = undefined;
		// On macOS, Ctrl+A goes to the start of the line
		const isMac = navigator.platform.startsWith('Mac');
		const isAll =
			(event.metaKey || (event.ctrlKey && !isMac)) &&
			event.key.toLowerCase() === 'a';
		const isMore =
			event.shiftKey && /^(Arrow|Home$|End$|Page)/.test(event.key);
		if (!isShown.value && (isAll || isMore)) selectAll(event);
	}
	function onMousedown(event: MouseEvent) {
		unselected = undefined;
		if (isShown.value || event.button !== 0) return;
		selectAll(event);
		// One click only sets the cursor, to the end
		if (event.detail < 2 && !event.shiftKey) unselect();
	}
	function unselect() {
		const field = input.value?.element;
		field?.setSelectionRange(field.selectionEnd, field.selectionEnd);
	}
	// The menu of the browser would show the selected text, to search for it. What is pasted
	// from there still replaces it.
	let unselected: [number | null, number | null] | undefined;
	function onContextmenu() {
		const field = input.value?.element;
		if (!field || isShown.value) return;
		unselected = [field.selectionStart, field.selectionEnd];
		unselect();
	}
	function onPaste() {
		if (unselected) input.value?.element?.setSelectionRange(...unselected);
		unselected = undefined;
	}
</script>

<template>
	<div class="relative">
		<!-- Without support for hiding, the text would be transparent. The frame has no room
			for the icon of an invalid field, as `PasswordInput` -->
		<Input
			v-bind="$attrs"
			ref="input"
			v-model="secret"
			type="text"
			:autocomplete="autocomplete"
			autocapitalize="off"
			autocorrect="off"
			spellcheck="false"
			writingsuggestions="false"
			class="peer pe-10 [&[data-invalid]>svg]:hidden"
			:classes="{
				control: isShown
					? ''
					: '[-webkit-text-security:disc] not-supports-[-webkit-text-security:disc]:text-transparent not-supports-[-webkit-text-security:disc]:selection:text-transparent',
			}"
			:invalid="invalid"
			:readonly="readOnly"
			@copy="keep"
			@cut="keep"
			@dragstart="keep"
			@contextmenu="onContextmenu"
			@input="unselected = undefined"
			@paste="onPaste"
			@keydown="onKeydown"
			@mousedown="onMousedown"
		/>
		<!-- `mousedown`: the focus stays in the field -->
		<button
			type="button"
			class="text-muted hover:text-fg focus-visible:outline-fg absolute inset-y-px end-px flex w-10 cursor-pointer items-center justify-center transition-colors peer-data-disabled:pointer-events-none peer-data-disabled:opacity-40 focus-visible:outline-2 focus-visible:-outline-offset-2 motion-reduce:transition-none"
			:aria-label="texts.visibilityTrigger(isShown)"
			@mousedown.prevent
			@click="toggle"
		>
			<component
				:is="isShown ? EyeOff : Eye"
				class="size-4"
				aria-hidden="true"
			/>
		</button>
	</div>
</template>
