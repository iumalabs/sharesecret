import { useEffect, useRef, useState } from "react";
import { checkMessage, revokeMessage } from "../lib/api";
import {
  clearVault,
  isLikelyLive,
  listVaultEntries,
  markVaultEntryGone,
  markVaultEntryRevoked,
  removeFinishedVaultEntries,
  subscribeVault,
  type VaultEntry,
} from "../lib/vault";

type Status = "checking" | "live" | "unknown" | "gone" | "expired" | "revoked";

const STATUS_LABEL: Record<Status, string> = {
  checking: "Checking…",
  live: "Live",
  unknown: "Status unknown",
  // Not "Read": the server deletes a secret after a read, too many wrong PINs
  // or its expiry, and answers 404 for all of them.
  gone: "No longer available",
  expired: "Expired",
  revoked: "Revoked by you",
};

/** What this page learned from the server, on top of what the stored entry says. */
function statusOf(entry: VaultEntry, learned: Status | undefined): Status {
  if (entry.revoked || learned === "revoked") return "revoked";
  if (entry.gone || learned === "gone") return "gone";
  if (!isLikelyLive(entry)) return "expired";
  return learned ?? "checking";
}

export default function VaultPage() {
  const [entries, setEntries] = useState<VaultEntry[]>(() => listVaultEntries());
  const [learned, setLearned] = useState<Record<string, Status>>({});
  const [revoking, setRevoking] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const checkedRef = useRef(new Set<string>());

  useEffect(() => subscribeVault(() => setEntries(listVaultEntries())), []);

  async function check(id: string) {
    setLearned((prev) => ({ ...prev, [id]: "checking" }));
    let status: Status = "unknown";
    try {
      const res = await checkMessage(id);
      if (res.ok) status = "live";
      else if (res.status === 404) status = "gone";
    } catch {
      // Offline or the request was aborted, says nothing about the secret.
    }
    setLearned((prev) => ({ ...prev, [id]: status }));
    if (status === "gone") markVaultEntryGone(id);
  }

  useEffect(() => {
    // Once per entry. `entries` is replaced on every change of the list, and
    // these requests count against a rate limit.
    for (const entry of entries) {
      if (!isLikelyLive(entry) || checkedRef.current.has(entry.id)) continue;
      checkedRef.current.add(entry.id);
      check(entry.id);
    }
  }, [entries]);

  async function handleRevoke(id: string) {
    setRevoking((prev) => ({ ...prev, [id]: true }));
    setErrors((prev) => ({ ...prev, [id]: undefined }));
    try {
      const res = await revokeMessage(id);
      if (res.ok) {
        setLearned((prev) => ({ ...prev, [id]: "revoked" }));
        markVaultEntryRevoked(id);
      } else if (res.status === 404) {
        setLearned((prev) => ({ ...prev, [id]: "gone" }));
        markVaultEntryGone(id);
      } else {
        const error = res.status === 429
          ? "Not revoked: too many requests. Wait a minute and try again."
          : "Not revoked: the service is temporarily unavailable. Try again in a moment.";
        setErrors((prev) => ({ ...prev, [id]: error }));
      }
    } catch {
      setErrors((prev) => ({
        ...prev,
        [id]: "The connection dropped, so the secret may still be live. Try again to make sure.",
      }));
    } finally {
      setRevoking((prev) => ({ ...prev, [id]: false }));
    }
  }

  function handleClear() {
    const live = entries.filter(isLikelyLive).length;
    const warning = live > 0
      ? `${live} of these secrets may still be live. They won't be revoked, and you won't be able to revoke them from here anymore.\n\n`
      : "";
    if (window.confirm(`${warning}Clear the history in this browser?`)) clearVault();
  }

  const counts: Record<Status, number> = { checking: 0, live: 0, unknown: 0, gone: 0, expired: 0, revoked: 0 };
  for (const entry of entries) counts[statusOf(entry, learned[entry.id])] += 1;

  return (
    <>
      <div className="badge">
        <span className="badge-dot" aria-hidden="true" />
        local only · never synced
      </div>
      <h1>Vault</h1>
      <p className="lede left">
        A history of secrets you've created in this browser -- ids and status only. We never store the plaintext or the
        decryption key here, so this can't be used to re-open a secret's contents, only to check on it.
      </p>

      {entries.length === 0
        ? (
          <div className="result-panel vault-empty">
            <p>No secrets created in this browser yet.</p>
            <a href="/" className="btn-primary inline">
              Send a secret →
            </a>
          </div>
        )
        : (
          <>
            <div className="vault-counts">
              <span>
                <strong>{counts.live}</strong>Live
              </span>
              <span>
                <strong>{counts.gone}</strong>Unavailable
              </span>
              <span>
                <strong>{counts.expired}</strong>Expired
              </span>
              <span>
                <strong>{counts.revoked}</strong>Revoked
              </span>
              {counts.unknown > 0 && (
                <span>
                  <strong>{counts.unknown}</strong>Unknown
                </span>
              )}
            </div>

            <div className="vault-list">
              {entries.map((entry) => (
                <VaultRow
                  key={entry.id}
                  entry={entry}
                  status={statusOf(entry, learned[entry.id])}
                  revoking={revoking[entry.id] ?? false}
                  error={errors[entry.id]}
                  onCheck={() => check(entry.id)}
                  onRevoke={() => handleRevoke(entry.id)}
                />
              ))}
            </div>

            <div className="result-panel vault-cleanup">
              <h2>Clean up this list</h2>
              <p>
                This only removes records from this browser. It doesn't revoke anything: a live secret can still be
                opened with its link and PIN, and without its record you can't revoke it from here. To destroy a secret,
                use its Revoke button first.
              </p>
              <div className="result-row">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={removeFinishedVaultEntries}
                  disabled={entries.every(isLikelyLive)}
                >
                  Remove inactive
                </button>
                <button type="button" className="btn-danger" onClick={handleClear}>
                  Clear history
                </button>
              </div>
            </div>
          </>
        )}
    </>
  );
}

function VaultRow({
  entry,
  status,
  revoking,
  error,
  onCheck,
  onRevoke,
}: {
  entry: VaultEntry;
  status: Status;
  revoking: boolean;
  error: string | undefined;
  onCheck: () => void;
  onRevoke: () => void;
}) {
  return (
    <div className="result-panel vault-item">
      <div className="vault-item-head">
        <span className="vault-item-id">{entry.id}</span>
        <span className={`status-pill status-pill--${status}`}>{STATUS_LABEL[status]}</span>
      </div>
      <div className="vault-item-meta">Created {new Date(entry.createdAt).toLocaleString()}</div>
      {error && (status === "live" || status === "unknown") && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {(status === "live" || status === "unknown") && (
        <div className="result-row">
          {status === "unknown" && (
            <button type="button" className="btn-secondary" onClick={onCheck}>
              Check again
            </button>
          )}
          <button type="button" className="btn-secondary" onClick={onRevoke} disabled={revoking}>
            {revoking ? "Revoking…" : "Revoke"}
          </button>
        </div>
      )}
    </div>
  );
}
