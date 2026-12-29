/** What tells one guest from another where an address would stand ("guest 7F3A21 (no account)"). Shared with the browser. */
export const guestCode = (userId: string) => userId.replace(/-/g, '').slice(-6).toUpperCase();

/**
 * A profile's address, for a computer that shows whom it is linked to. A guest has none, and a computer asked to link to
 * nobody in particular would look like it was asked by its own user, so it is told plainly.
 */
export const accountLabel = (userId: string, email: string | null | undefined) => email || `guest ${guestCode(userId)} (no account)`;
