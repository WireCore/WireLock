<script lang="ts" setup>
	import { nextTick, ref, useTemplateRef, type Component } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Dialog, DialogContent } from '@wirecore/wirelayer-vue';

	// The button and the list of what can be done with a folder or a vault
	defineProps<{
		label: string;
		// What a screen reader says instead, with the label in it
		about?: string;
		title: string;
		actions: { action: string; label: string; icon: Component }[];
	}>();
	const emit = defineEmits<{ select: [action: string] }>();

	const { t } = useI18n();
	const open = ref(false);

	const root = useTemplateRef<HTMLElement>('root');
	async function select(action: string) {
		open.value = false;
		// The next dialog returns the focus to where it was opened from
		await nextTick();
		root.value?.querySelector('button')?.focus();
		emit('select', action);
	}
</script>

<template>
	<div ref="root">
		<Button
			variant="outline"
			size="sm"
			aria-haspopup="dialog"
			:aria-label="about"
			@click="open = true"
		>
			{{ label }}
		</Button>
		<Dialog v-model:open="open">
			<DialogContent
				:title="title"
				:close-label="t('common.close')"
				closable
				size="md"
				class="wrap-anywhere"
			>
				<div class="-mx-2.5 flex flex-col">
					<button
						v-for="item in actions"
						:key="item.action"
						type="button"
						class="focus-visible:outline-fg hover:bg-line flex min-h-12 cursor-pointer items-center gap-3 rounded-lg px-2.5 text-left font-medium focus-visible:outline-2"
						:class="{ 'text-danger': item.action === 'delete' }"
						@click="select(item.action)"
					>
						<component
							:is="item.icon"
							class="size-[18px] shrink-0"
							aria-hidden="true"
						/>
						{{ item.label }}
					</button>
				</div>
			</DialogContent>
		</Dialog>
	</div>
</template>
