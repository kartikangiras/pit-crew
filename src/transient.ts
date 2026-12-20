/** A failure that a repeat can cure: the connection, GitHub's 5xx, a rate limit, Tirion's exit 75. */
export class TransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientError";
  }
}

// Plain words, matched with includes(): nothing here can backtrack.
const TRANSIENT_WORDS = [
  "econnreset",
  "econnrefused",
  "etimedout",
  "eai_again",
  "enotfound",
  "epipe",
  "socket hang up",
  "fetch failed",
  "connection reset",
  "could not resolve host",
  "remote end hung up",
  "rate limit",
  "got no usable answer",
  "tirion exited 75",
];

/** `status 502` or `answered 503` (what the GitHub client writes), never a number that merely follows other words. */
const SERVER_ERROR = /(?:status|answered) 5\d\d\b/;

/**
 * Is this error worth a restart from the checkpoint? Anything not known to be transient is permanent: a 403 about the
 * token's permissions, a 401, a bad setting. A repeat would only fail again, so the loop stops with the message.
 */
export function isTransient(error: unknown): boolean {
  if (error instanceof TransientError) return true;
  const parts = [error instanceof Error ? error.message : String(error)];
  const cause = error instanceof Error ? (error.cause as { code?: string; message?: string } | undefined) : undefined;
  if (cause?.code) parts.push(cause.code);
  const text = parts.join(" ").toLowerCase();
  return SERVER_ERROR.test(text) || TRANSIENT_WORDS.some((word) => text.includes(word));
}
