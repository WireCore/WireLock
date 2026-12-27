import { createToaster } from '@wirecore/wirelayer-vue';

// Above the footer, so that no toast covers its buttons
export const { toaster, toast } = createToaster({
	placement: 'bottom',
	offsets: { top: '12px', right: '12px', bottom: '68px', left: '12px' },
});

// One at a time: a stack would cover the whole popup
export function notify(options: Parameters<typeof toast>[0]): void {
	toast.dismiss();
	toast(options);
}

// Out of or into a vault of an organisation: the copy is there, the old one goes with
// the next sync
export const notifyMoved = (t: (key: string) => string): void =>
	notify({
		title: t('page.moved'),
		description: t('page.movedText'),
		type: 'success',
	});

// Not `notify`: every deletion keeps its own way back
export function notifyTrashed(
	t: (key: string) => string,
	title: string,
	undo: () => void
): void {
	toast({
		title: t('trash.moved'),
		description: title,
		type: 'success',
		// With an action it would stay until closed
		duration: 8000,
		action: { label: t('trash.undo'), onClick: undo },
	});
}
