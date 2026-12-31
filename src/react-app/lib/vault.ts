// Local-only history of secrets created in this browser. Zero-knowledge
// constraint holds here too: only the id, timestamps, and status flags are
// ever stored -- never the plaintext or the decryption key, so this list is
// purely for tracking "what did I send and is it still live", not for
// re-opening a secret's contents.

export interface VaultEntry {
  id: string;
  createdAt: number; // ms epoch
  expiresAt: number; // seconds epoch, matches the server's `exp`
  revoked: boolean;
  /** The server said it no longer has this secret. Permanent: ids are never reused. */
  gone?: boolean;
}

const STORAGE_KEY = "sharesecret:vault";
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// Anything can end up in localStorage (extensions, older versions, a user
// with devtools), and every page of the app reads this list.
function isVaultEntry(value: unknown): value is VaultEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  return typeof e.id === "string" && /^[0-9A-Za-z]{1,64}$/.test(e.id) &&
    Number.isFinite(e.createdAt) && Number.isFinite(e.expiresAt) &&
    typeof e.revoked === "boolean" && (e.gone === undefined || typeof e.gone === "boolean");
}

function readAll(): VaultEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isVaultEntry) : [];
  } catch {
    return [];
  }
}

function writeAll(entries: VaultEntry[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // localStorage unavailable (private browsing, quota, etc.) -- the
    // vault is a convenience layer, so silently no-op rather than break
    // secret creation over it.
  }
  notify();
}

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/**
 * Calls `onChange` whenever the list, or what countLikelyLive() makes of it,
 * may be different: a change in this tab, in another tab, or an entry
 * reaching its expiry. Returns the function that stops it.
 */
export function subscribeVault(onChange: () => void): () => void {
  let timer: number | undefined;

  function update() {
    window.clearTimeout(timer);
    const expiries = readAll().filter(isLikelyLive).map((e) => e.expiresAt * 1000);
    if (expiries.length > 0) {
      timer = window.setTimeout(update, Math.min(Math.min(...expiries) - Date.now(), MAX_TIMEOUT_MS));
    }
    onChange();
  }

  function onStorage(e: StorageEvent) {
    // The key is null when the whole storage was cleared.
    if (e.key === STORAGE_KEY || e.key === null) update();
  }

  listeners.add(update);
  window.addEventListener("storage", onStorage);
  update();

  return () => {
    window.clearTimeout(timer);
    listeners.delete(update);
    window.removeEventListener("storage", onStorage);
  };
}

export function listVaultEntries(): VaultEntry[] {
  return readAll().sort((a, b) => b.createdAt - a.createdAt);
}

export function addVaultEntry(entry: VaultEntry): void {
  writeAll([entry, ...readAll()]);
}

export function markVaultEntryRevoked(id: string): void {
  writeAll(readAll().map((e) => (e.id === id ? { ...e, revoked: true } : e)));
}

export function markVaultEntryGone(id: string): void {
  writeAll(readAll().map((e) => (e.id === id ? { ...e, gone: true } : e)));
}

// The two below only touch this browser's list. They never revoke anything.

export function removeFinishedVaultEntries(): void {
  writeAll(readAll().filter(isLikelyLive));
}

export function clearVault(): void {
  writeAll([]);
}

export function isLikelyLive(entry: VaultEntry): boolean {
  return !entry.revoked && !entry.gone && entry.expiresAt * 1000 > Date.now();
}

// Entries not yet known to be dead (revoked, gone or past their local expiry) --
// a cheap, network-free approximation used for the nav badge. The Vault
// page itself checks each one against the server for the precise status.
export function countLikelyLive(entries: VaultEntry[]): number {
  return entries.filter(isLikelyLive).length;
}
