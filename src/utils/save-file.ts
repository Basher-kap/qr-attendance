import { ref } from 'vue';

// Saving a file from a web page works differently on each platform:
//  - Desktop and Android: a link with the `download` attribute saves it.
//  - iPhone and iPad (Safari, and the installed app): that link is ignored or the file is lost, so
//    the share sheet is used instead ("Save to Files", "Save Image", AirDrop...). The share sheet
//    may only be opened right after a tap. If the file took too long to build and the tap has
//    expired, the file waits in `pendingFile` and a "Save" button (see MainLayout) opens it.
export const pendingFile = ref<{ blob: Blob; filename: string } | null>(null);

const isIos = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS reports as a Mac

function linkDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Safari starts reading the file after the click returns, so the address must stay valid a while.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

type ShareResult = 'shared' | 'cancelled' | 'blocked' | 'unsupported';

async function shareFile(blob: Blob, filename: string): Promise<ShareResult> {
  const file = new File([blob], filename, { type: blob.type });
  if (typeof navigator.canShare !== 'function' || !navigator.canShare({ files: [file] })) {
    return 'unsupported';
  }
  try {
    await navigator.share({ files: [file] });
    return 'shared';
  } catch (e) {
    return e instanceof DOMException && e.name === 'AbortError' ? 'cancelled' : 'blocked';
  }
}

export async function saveFile(blob: Blob, filename: string) {
  if (!isIos()) {
    linkDownload(blob, filename);
    return;
  }
  const result = await shareFile(blob, filename);
  if (result === 'unsupported') linkDownload(blob, filename);
  else if (result === 'blocked') pendingFile.value = { blob, filename }; // needs a fresh tap
}

// Called by the "Save" button, so it runs straight after a tap.
export async function savePendingFile() {
  const file = pendingFile.value;
  if (!file) return;
  const result = await shareFile(file.blob, file.filename);
  if (result === 'blocked' || result === 'unsupported') linkDownload(file.blob, file.filename);
  pendingFile.value = null;
}
