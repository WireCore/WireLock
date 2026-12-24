// Saves a text as a file. Its address names only the blob, nothing of the text.
export function download(name: string, text: string, type: string): void {
	const url = URL.createObjectURL(new Blob([text], { type }));
	const link = document.createElement('a');
	link.href = url;
	link.download = name;
	link.click();
	// Not at once: the browser fetches it only after the click
	setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
