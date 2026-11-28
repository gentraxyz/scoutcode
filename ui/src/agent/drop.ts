// Files and folders dropped on the window while the Agent page is open go to the agent's message box. The window
// gets the drop (not the page), so Scout reads them: a file as it is, a folder as one zip the agent unpacks.
import { invoke } from '../api';

type Dropped = { name: string; type: string; size: number; data: string };
export type AgentDrop = { files: File[]; error: string | null };
export const AGENT_DROP = 'scout-agent-drop';
/** A dropped folder, zipped (transfer.rs). */
export const FOLDER_TYPE = 'application/x-scout-folder';

const toFile = (d: Dropped) => {
  const bin = atob(d.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], d.name, { type: d.type });
};

export async function dropToAgent(paths: string[]) {
  const files: File[] = [];
  const errors: string[] = [];
  // One at a time, so a folder that's too big doesn't stop the rest.
  for (const path of paths) {
    try {
      const [d] = await invoke<Dropped[]>('read_dropped', { paths: [path] });
      if (d) files.push(toFile(d));
    } catch (e) {
      errors.push(String(e));
    }
  }
  window.dispatchEvent(new CustomEvent<AgentDrop>(AGENT_DROP, { detail: { files, error: errors.join(' ') || null } }));
}
