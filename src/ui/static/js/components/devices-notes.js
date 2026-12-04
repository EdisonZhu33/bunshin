/* ---------- notes for the AI shown as plain text (review r2 design[17](5)) ----------
   The same rules as the machine sheet (machine-drawer.js): no `code`, **bold**, # or - marks, and the gate's
   own starting notes (src/core/gatestore.js notesTemplate, English, written for the AI) as one short row. */
const DEFAULT_NOTES = [
  "- Windows PowerShell 5.1: separate commands with `;` (no `&&`). Use `npm.cmd` / `npx.cmd`.\n- Output encoding is handled by bunshin's `run` tool.",
  "- macOS: `run` uses `bash -lc` (falls back to `sh -c`). BSD userland: `sed -i ''`, no GNU-only flags.\n- `sudo` needs a password unless configured; prefer user-level installs.",
  '- Linux: `run` uses `bash -lc` (falls back to `sh -c`).\n- `sudo` needs a password unless configured; prefer user-level installs.',
].map((x) => x.replace(/\s+/g, ' ').trim());
/** True for the gate's default notes, compared without whitespace differences. */
const isDefaultNotes = (text) => DEFAULT_NOTES.includes(String(text || '').replace(/\s+/g, ' ').trim());
/** Markdown marks dropped: headings, list marks (as •), bold, inline code. */
function plainNotes(text) {
  return String(text || '').replace(/\r/g, '').split('\n').map((l) => l
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^(\s*)[-*+]\s+/, '$1• ')
    .replace(/\*\*(.+?)\*\*|__(.+?)__/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1')).join('\n').trim();
}

export { isDefaultNotes, plainNotes };
