/**
 * The most one message may carry, checked before it's sent. The server holds every request to its own limits
 * (src/lib/prompt-limits.ts); these sit under them so the composer can say why instead of failing after the fact.
 */
/** Typed text in a Code chat message. Attached files are capped separately, in gui/src/attach.rs. Keep in step with gui/src/limits.rs. */
export const CODE_MAX_PROMPT_CHARS = 100_000;
/** Text in an Agent message (the server's AGENT_MAX_TEXT_CHARS). Longer text goes in as a file. */
export const AGENT_MAX_TEXT_CHARS = 20_000;
/** One Agent attachment (the server's AGENT_MAX_FILE_BYTES). */
export const AGENT_MAX_FILE_BYTES = 10 << 20;
/** All of one Agent message's attachments: they go up as base64 in a request the server caps at 25 MB. */
export const AGENT_MAX_TOTAL_BYTES = 16 << 20;
export const AGENT_MAX_FILES = 10;

const fmt = (n: number) => n.toLocaleString('en-US');

/** What to show under a box holding `n` characters with a limit of `max`: nothing until it's close. */
export function lengthNote(n: number, max: number): { text: string; over: boolean } | null {
  if (n < max * 0.8) return null;
  return n > max
    ? { text: `${fmt(n)} / ${fmt(max)} characters. Shorten it to send.`, over: true }
    : { text: `${fmt(n)} / ${fmt(max)} characters`, over: false };
}

/** Why these Agent attachments can't go, or null. */
export function agentFilesProblem(files: { name: string; size: number }[]): string | null {
  if (files.length > AGENT_MAX_FILES) return `A message can have up to ${AGENT_MAX_FILES} attachments.`;
  const big = files.find((f) => f.size > AGENT_MAX_FILE_BYTES);
  if (big) return `${big.name} is over ${AGENT_MAX_FILE_BYTES >> 20} MB.`;
  if (files.reduce((n, f) => n + f.size, 0) > AGENT_MAX_TOTAL_BYTES) return `Attachments can add up to ${AGENT_MAX_TOTAL_BYTES >> 20} MB per message.`;
  return null;
}
