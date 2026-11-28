/**
 * The limits of the live connection (yjs.gateway.ts), in one place so the gateway, the shared notes, and their tests read the same numbers.
 */

/** The largest frame a client may send; past it the socket library closes the connection (1009) before the frame is read into memory. */
export const MAX_FRAME_BYTES = 2_100_000;

/** The largest single change to a shared note; a larger one is refused with `doc.refused` and the note is read again from the server. A long paste is far below it. */
export const MAX_UPDATE_BYTES = 1_000_000;

/** The largest a shared note may grow, as its encoded state with its history collected; past it further changes are refused. Kept under the panel's 2 MB stored content (panel-content.ts), so every state of the document can be saved as a version. */
export const MAX_DOC_BYTES = 1_500_000;

/** The largest awareness state (a cursor, a selection, a name) one client may announce. */
export const MAX_AWARENESS_BYTES = 2_048;

/** Frames per connection: a burst of this many, refilled at `CONNECTION_RATE` a second. Typing makes one document frame and one cursor frame a keystroke. */
export const CONNECTION_BURST = 200;
export const CONNECTION_RATE = 60;

/** Frames per person across all their connections to this server copy. */
export const PERSON_BURST = 400;
export const PERSON_RATE = 120;

/** Bytes per connection: a burst for a large paste or a reconnect's catch-up, then a steady rate. */
export const BYTES_BURST = 4_000_000;
export const BYTES_RATE = 512_000;

/** A person's "typing" goes out at most this often per connection; the page sends it no more often either. */
export const TYPING_EVERY_MS = 1_500;

/** How long a "typing" lasts on the page without another one. */
export const TYPING_TTL_MS = 5_000;

/** How often every connection's token, session, and access are checked again, besides the checks a change of access triggers at once. */
export const RECHECK_MS = 60_000;

/** How often the server sends `tick`; a page that hears nothing for twice this reconnects. */
export const TICK_MS = 25_000;

/** How long a connection may take to send `hello` before it is closed. */
export const HELLO_TIMEOUT_MS = 10_000;

/** Connections one person may hold to one chat on one server copy (a few tabs), so nobody can open thousands. */
export const MAX_CONNECTIONS_PER_PERSON_CHAT = 12;

/** Shared notes one connection may hold open at once. */
export const MAX_DOCS_PER_CONNECTION = 8;

/** A shared note is saved as a version this long after the last change, and at the latest this long after the first unsaved one. */
export const FLUSH_QUIET_MS = 2_000;
export const FLUSH_MAX_WAIT_MS = 20_000;

/** A note nobody on this copy has open stays in memory this long, so a reload does not read it again. */
export const DOC_IDLE_MS = 30_000;

/** Stored changes of a note past which they are folded into its snapshot. */
export const COMPACT_AFTER_UPDATES = 200;

/** How many messages a reconnecting page is sent at once; past it the page reads the rest over HTTP. */
export const CATCHUP_LIMIT = 100;

/** How often an assistant reply's text goes out to the others in the chat while it is written. */
export const REPLY_TEXT_EVERY_MS = 120;

/** Presence entries from another server copy are dropped when that copy has not confirmed them for this long (it stopped). */
export const PRESENCE_TTL_MS = 60_000;
export const PRESENCE_HEARTBEAT_MS = 20_000;

/** Close codes the page acts on. */
export const CLOSE = {
  /** The token is missing, invalid, or expired: refresh it and connect again. */
  token: 4401,
  /** The session was ended: sign out. */
  session: 4402,
  /** The person may no longer read this chat. */
  access: 4403,
  /** The chat does not exist (or was deleted). */
  missing: 4404,
  /** Nothing arrived in time (no hello). */
  timeout: 4408,
  /** Too many frames or bytes: connect again after a pause. */
  rate: 4429,
  /** Malformed frames. */
  protocol: 4400,
  /** Too many connections from this person to this chat. */
  crowded: 4409,
} as const;
