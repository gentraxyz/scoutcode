// Pasting on Linux. WebKitGTK often won't paste into the window (Ctrl+V does nothing, and navigator.clipboard is
// refused), so there Ctrl+V, Ctrl+Shift+V and Shift+Insert read the clipboard through Scout itself and paste that.
// A pasted image still reaches the fields that attach images (the chat boxes), as an ordinary paste event.
import { invoke } from './api';

export const LINUX = /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);

type Clip = { text: string | null; image: string | null };

/** The clipboard's text: Scout's own read first (it works everywhere), the browser's if that fails. */
export async function readClipboardText(): Promise<string> {
  try {
    const clip = await invoke<Clip>('clipboard_read');
    if (clip.text) return clip.text;
  } catch {
    // Falls back to the browser's below.
  }
  return navigator.clipboard.readText().catch(() => '');
}

const editable = (el: Element | null): el is HTMLElement => {
  if (!(el instanceof HTMLElement)) return false;
  if (el.closest('.xterm')) return false; // The terminal pastes by itself (Dock.tsx).
  if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
  if (el instanceof HTMLInputElement) return !el.readOnly && !el.disabled && /^(text|search|url|email|tel|password|number|)$/.test(el.type);
  return el.isContentEditable;
};

const pngFile = (b64: string) => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], `pasted-${Date.now()}.png`, { type: 'image/png' });
};

async function paste(el: HTMLElement) {
  let clip: Clip;
  try {
    clip = await invoke<Clip>('clipboard_read');
  } catch {
    clip = { text: await navigator.clipboard.readText().catch(() => null), image: null };
  }
  if (!clip.text && !clip.image) return;
  // The field's own paste handler goes first (attaching an image, CodeMirror's paste); if none takes it, the text is
  // typed in as if it had been pasted.
  let handled = false;
  try {
    const data = new DataTransfer();
    if (clip.text) data.setData('text/plain', clip.text);
    if (clip.image) data.items.add(pngFile(clip.image));
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    handled = !el.dispatchEvent(event);
  } catch {
    // An older WebKit without DataTransfer(): just the text.
  }
  if (handled || !clip.text) return;
  el.focus();
  if (!document.execCommand('insertText', false, clip.text) && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) {
    el.setRangeText(clip.text, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length, 'end');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

export function installLinuxPaste() {
  if (!LINUX) return;
  window.addEventListener(
    'keydown',
    (e) => {
      const isPaste = (e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'v') || (e.shiftKey && !e.ctrlKey && e.key === 'Insert');
      if (!isPaste || e.repeat) return;
      const el = document.activeElement;
      if (!editable(el)) return;
      e.preventDefault();
      void paste(el);
    },
    true,
  );
}
