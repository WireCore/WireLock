<script lang="ts" setup>
	import { useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, RotateCcw, Trash2 } from '@lucide/vue';
	import { Alert, Button, IconButton } from '@wirecore/wirelayer-vue';
	import EmptyTrashDialog from '@@/components/EmptyTrashDialog.vue';
	import EntryTile from '@@/components/EntryTile.vue';
	import { useTrashList } from '@@/composables/useTrashList';
	import { vFocus } from '@@/utils/focus';

	const emit = defineEmits<{ back: [] }>();

	const { t } = useI18n();
	const root = useTemplateRef<HTMLElement>('root');
	const {
		rows,
		rest,
		showMore,
		emptiable,
		message,
		failed,
		bringBack,
		asking,
		asked,
		ask,
		done,
	} = useTrashList(root);
</script>

<template>
	<div ref="root" class="flex min-h-0 flex-1 flex-col">
		<header
			class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b px-2.5"
		>
			<IconButton
				v-focus
				:icon="ArrowLeft"
				:label="t('common.back')"
				variant="text"
				size="sm"
				@click="emit('back')"
			/>
			<h1
				tabindex="-1"
				class="flex-1 text-[15px] font-semibold focus:outline-none"
			>
				{{ t('trash.title') }}
			</h1>
			<Button v-if="emptiable" variant="text" size="sm" @click="ask()">
				{{ t('trash.emptyShort') }}
			</Button>
		</header>
		<main class="flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 py-2">
			<p class="text-muted pb-1 text-[13px] text-pretty">
				{{ t('trash.popupText') }}
			</p>
			<Alert v-if="failed" status="danger">
				{{ t('settings.failed') }}
			</Alert>
			<ul>
				<li
					v-for="{
						item,
						title,
						folder,
						place,
						days,
						left,
						canRestore,
						canDelete,
					} in rows"
					:key="item.id"
					class="flex min-h-[52px] items-center gap-2.5"
				>
					<EntryTile :item="item" />
					<span class="flex min-w-0 flex-1 flex-col">
						<span class="truncate font-semibold">{{ title }}</span>
						<span class="text-muted flex gap-1 text-xs">
							<span v-if="place || folder" class="truncate">
								{{ place || folder }},
							</span>
							<span
								class="shrink-0"
								:class="days <= 5 && 'text-warn'"
							>
								{{ left }}
							</span>
						</span>
					</span>
					<IconButton
						v-if="canRestore"
						:icon="RotateCcw"
						:label="t('trash.restoreOf', { title })"
						variant="text"
						size="sm"
						data-restore
						@click="bringBack(item, title)"
					/>
					<IconButton
						v-if="canDelete"
						:icon="Trash2"
						:label="t('trash.removeOf', { title })"
						variant="text"
						size="sm"
						@click="ask(item)"
					/>
				</li>
			</ul>
			<Button
				v-if="rest > 0"
				variant="soft"
				size="sm"
				class="mt-2 shrink-0 self-start"
				@click="showMore"
			>
				{{ t('search.more', { n: rest }) }}
			</Button>
			<!-- Always there: a new live region is not announced -->
			<p
				role="status"
				class="text-muted text-[13px]"
				:class="{ 'pt-2': message }"
			>
				{{ message }}
			</p>
			<p v-if="rows.length === 0" class="text-muted py-12 text-center">
				{{ t('trash.none') }}
			</p>
		</main>
		<EmptyTrashDialog
			v-if="asking"
			v-model:open="asking"
			:item="asked"
			@done="done"
		/>
	</div>
</template>
