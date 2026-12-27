<script lang="ts" setup>
	import { useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Trash2 } from '@lucide/vue';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import EmptyTrashDialog from '@@/components/EmptyTrashDialog.vue';
	import EntryTile from '@@/components/EntryTile.vue';
	import { useTrashList } from '@@/composables/useTrashList';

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
	<section ref="root" :aria-label="t('trash.title')" class="px-6 pt-5 pb-4">
		<div class="flex flex-wrap items-start gap-3 pb-3">
			<div class="flex min-w-60 flex-1 flex-col gap-1">
				<h1
					tabindex="-1"
					class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
				>
					{{ t('trash.title') }}
				</h1>
				<p class="text-muted text-[13px] text-pretty">
					{{ t('trash.text') }}
				</p>
			</div>
			<Button
				v-if="emptiable"
				variant="outline"
				size="sm"
				:leading-icon="Trash2"
				@click="ask()"
			>
				{{ t('trash.empty') }}
			</Button>
		</div>

		<Alert v-if="failed" status="danger" class="mb-2">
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
					deleted,
					canRestore,
					canDelete,
				} in rows"
				:key="item.id"
				class="border-line flex flex-wrap items-center gap-x-3 gap-y-1 border-b py-2"
			>
				<div class="flex min-w-48 flex-1 items-center gap-2.5">
					<EntryTile :item="item" />
					<span class="flex min-w-0 flex-1 flex-col">
						<span class="truncate font-semibold">{{ title }}</span>
						<span class="text-muted text-xs wrap-anywhere">
							{{
								[
									folder && place
										? t('trash.in', { what: folder, place })
										: folder || place,
									deleted,
								]
									.filter(Boolean)
									.join(', ')
							}}
						</span>
					</span>
				</div>
				<span
					class="font-mono text-[11px]"
					:class="days <= 5 ? 'text-warn' : 'text-muted'"
				>
					{{ left }}
				</span>
				<div class="ml-auto flex flex-wrap justify-end gap-1">
					<Button
						v-if="canRestore"
						variant="soft"
						size="sm"
						data-restore
						:aria-label="t('trash.restoreOf', { title })"
						@click="bringBack(item, title)"
					>
						{{ t('trash.restore') }}
					</Button>
					<Button
						v-if="canDelete"
						variant="text"
						color="danger"
						size="sm"
						:aria-label="t('trash.removeOf', { title })"
						@click="ask(item)"
					>
						{{ t('delete.submit') }}
					</Button>
				</div>
			</li>
		</ul>
		<Button
			v-if="rest > 0"
			variant="soft"
			size="sm"
			class="mt-3"
			@click="showMore"
		>
			{{ t('search.more', { n: rest }) }}
		</Button>
		<!-- Always there: a new live region is not announced -->
		<p
			role="status"
			class="text-muted text-[13px]"
			:class="{ 'pt-3': message }"
		>
			{{ message }}
		</p>
		<p v-if="rows.length === 0" class="text-muted py-12 text-center">
			{{ t('trash.none') }}
		</p>
		<EmptyTrashDialog
			v-if="asking"
			v-model:open="asking"
			:item="asked"
			@done="done"
		/>
	</section>
</template>
