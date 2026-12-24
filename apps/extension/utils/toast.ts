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
