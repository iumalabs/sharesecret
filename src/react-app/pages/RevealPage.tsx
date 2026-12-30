import { useEffect, useRef, useState } from "react";
import { PIN_SIZE } from "../../shared/constants";
import { checkMessage, revealMessage } from "../lib/api";
import { decryptText, importKey } from "../lib/crypto";
import Logo from "../components/Logo";
import CopyButton from "../components/CopyButton";

type Status =
  | { kind: "loading" }
  | { kind: "missing-key" }
  | { kind: "check-failed"; throttled: boolean }
  | { kind: "not-found" }
  | { kind: "ready" }
  | { kind: "outcome-unknown" }
  | { kind: "destroyed"; message: string }
  | { kind: "revealed"; plaintext: string }
  | { kind: "cleared" };

// How long a revealed secret stays on screen before it's auto-cleared, to
// limit shoulder-surfing exposure if the tab is left open and unattended.
const AUTO_CLEAR_MS = 60_000;

const PIN_PATTERN = new RegExp(`^\\d{${PIN_SIZE}}$`);

// Dead ends (not-found / destroyed / cleared) are commonly landed on by a
// visitor who isn't the person who created the original secret and may not
// otherwise know this site is also where *they'd* go to send one back --
// without this, the top nav is the only way out.
function StatusPageActions() {
  return (
    <div className="status-page-actions">
      <a href="/" className="btn-primary inline">
        Send a secret →
      </a>
      <a href="/vault" className="btn-secondary">
        Open vault
      </a>
    </div>
  );
}

export default function RevealPage({ id }: { id: string }) {
  const [key, setKey] = useState<CryptoKey | null>(null);
  const [status, setStatus] = useState<Status>(() =>
    window.location.hash.length > 1 ? { kind: "loading" } : { kind: "missing-key" }
  );
  const [pin, setPin] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [remainingMs, setRemainingMs] = useState(AUTO_CLEAR_MS);
  const loadRef = useRef(0);
  const lockedRef = useRef(false);

  function clearRevealed() {
    lockedRef.current = false;
    setStatus({ kind: "cleared" });
  }

  // Never rejects. `load` identifies the link this check belongs to: a result
  // that arrives after the link was replaced (or its key turned out to be
  // malformed) is dropped.
  async function runCheck(load: number) {
    let next: Status;
    try {
      const res = await checkMessage(id);
      if (res.ok) next = { kind: "ready" };
      else if (res.status === 404) next = { kind: "not-found" };
      else next = { kind: "check-failed", throttled: res.status === 429 };
    } catch {
      next = { kind: "check-failed", throttled: false };
    }
    if (load === loadRef.current) setStatus(next);
  }

  async function handleRecheck() {
    setRechecking(true);
    await runCheck(loadRef.current);
    setRechecking(false);
  }

  useEffect(() => {
    function consumeFragment() {
      const fragment = window.location.hash.slice(1);
      if (!fragment) return; // initial state already reflects this (see useState above)

      // Pull the key out of the URL immediately and scrub it from the visible
      // address bar / history -- we hold it in memory for the rest of this
      // page's life instead.
      window.history.replaceState(null, "", window.location.pathname);

      // A reveal that is in flight or on screen can't be repeated, so a link
      // pasted at that moment must not replace it.
      if (lockedRef.current) return;

      const load = ++loadRef.current;
      setKey(null);
      setPin("");
      setPinError(null);
      setStatus({ kind: "loading" });

      importKey(fragment).then(
        (imported) => {
          if (load === loadRef.current) setKey(imported);
        },
        () => {
          if (load !== loadRef.current) return;
          // Terminal for this link. Retire `load` so the check racing with
          // this import can't replace the message with a PIN screen that has
          // no key behind it.
          loadRef.current++;
          setStatus({ kind: "missing-key" });
        },
      );
      runCheck(load);
    }

    consumeFragment();
    // Opening the complete link in a tab that already shows /s/:id only
    // changes the fragment, which doesn't reload the page.
    window.addEventListener("hashchange", consumeFragment);
    return () => window.removeEventListener("hashchange", consumeFragment);
  }, [id]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // The server counts a malformed PIN as a failed attempt, so an incomplete
    // one must never leave the page.
    if (!key || submitting || !PIN_PATTERN.test(pin)) return;

    let revealed = false;
    lockedRef.current = true;
    setSubmitting(true);
    setPinError(null);
    try {
      let res: Awaited<ReturnType<typeof revealMessage>>;
      try {
        res = await revealMessage(id, pin);
      } catch {
        setStatus({ kind: "outcome-unknown" });
        return;
      }

      if (!res.ok) {
        if (res.status === 404) {
          setStatus({ kind: "not-found" });
        } else if (res.status === 403 && res.attemptsRemaining === 0) {
          setStatus({ kind: "destroyed", message: res.error });
        } else if (res.status === 403 && res.attemptsRemaining !== undefined) {
          setPinError(`${res.error} (${res.attemptsRemaining} attempt${res.attemptsRemaining === 1 ? "" : "s"} left)`);
          setPin("");
        } else if (res.status === 429) {
          setPinError("Too many requests. Wait a minute and try again. This didn't use up a PIN attempt.");
        } else {
          setPinError("The service is temporarily unavailable. Try again in a moment.");
        }
        return;
      }

      // A success whose body got cut off: the server has already deleted the
      // secret, but there is nothing to decrypt.
      if (typeof res.data?.data !== "string") {
        setStatus({ kind: "outcome-unknown" });
        return;
      }

      const plaintext = await decryptText(key, res.data.data);
      revealed = true;
      setStatus({ kind: "revealed", plaintext });
    } catch {
      setPinError("Failed to decrypt. The link may be corrupted.");
    } finally {
      lockedRef.current = revealed;
      setSubmitting(false);
    }
  }

  useEffect(() => {
    if (status.kind !== "revealed") return;

    // Recomputed from a fixed deadline (not decremented) so the displayed
    // countdown can't drift from AUTO_CLEAR_MS even if the interval is
    // throttled by a backgrounded tab.
    const deadline = Date.now() + AUTO_CLEAR_MS;
    const tick = () => {
      const left = deadline - Date.now();
      if (left <= 0) {
        clearRevealed();
        return;
      }
      setRemainingMs(left);
    };
    tick();
    const interval = window.setInterval(tick, 1000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") clearRevealed();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [status.kind]);

  if (status.kind === "loading") return null;

  if (status.kind === "missing-key") {
    return (
      <div className="status-page">
        <div className="status-icon" aria-hidden="true">
          ∅
        </div>
        <h1>Incomplete link</h1>
        <p>
          This link is missing its decryption key. Make sure you copied the entire link, including everything after the
          {" "}
          <code>#</code>, and open it again. This tab will pick it up.
        </p>
      </div>
    );
  }

  if (status.kind === "check-failed" || status.kind === "outcome-unknown") {
    return (
      <div className="status-page">
        <div className="status-icon" aria-hidden="true">
          !
        </div>
        {status.kind === "check-failed"
          ? (
            <>
              <h1>{status.throttled ? "Too many requests" : "Couldn't check this link"}</h1>
              <p role="alert">
                {status.throttled
                  ? "Wait a minute, then try again. Your secret hasn't been touched."
                  : "The service can't be reached right now. Your secret hasn't been touched."}{" "}
                Keep this tab open: it holds the key from your link.
              </p>
            </>
          )
          : (
            <>
              <h1>The answer got lost</h1>
              <p role="alert">
                The connection dropped before the reply arrived, so we can't tell whether the secret was opened. If it
                was, it has been deleted. Check the link before you enter the PIN again.
              </p>
            </>
          )}
        <div className="status-page-actions">
          <button type="button" className="btn-primary inline" onClick={handleRecheck} disabled={rechecking}>
            {rechecking ? "Checking…" : status.kind === "check-failed" ? "Try again" : "Check the link"}
          </button>
        </div>
      </div>
    );
  }

  if (status.kind === "not-found") {
    return (
      <div className="status-page">
        <div className="status-icon" aria-hidden="true">
          ∅
        </div>
        <h1>Secret not found</h1>
        <p>This secret has already been viewed, has expired, or never existed.</p>
        <StatusPageActions />
      </div>
    );
  }

  if (status.kind === "destroyed") {
    return (
      <div className="status-page">
        <div className="status-icon" aria-hidden="true">
          ∅
        </div>
        <h1>Secret destroyed</h1>
        <p role="alert">{status.message}</p>
        <StatusPageActions />
      </div>
    );
  }

  if (status.kind === "cleared") {
    return (
      <div className="status-page">
        <div className="status-icon" aria-hidden="true">
          ∅
        </div>
        <h1>Secret cleared</h1>
        <p>
          This secret was already deleted from the server after being read once, and has now been cleared from your
          screen for safety.
        </p>
        <StatusPageActions />
      </div>
    );
  }

  if (status.kind === "revealed") {
    const remainingSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
    const countdown = `${String(Math.floor(remainingSeconds / 60)).padStart(2, "0")}:${
      String(remainingSeconds % 60).padStart(2, "0")
    }`;
    const countdownPct = Math.max(0, Math.min(100, Math.round((remainingMs / AUTO_CLEAR_MS) * 100)));

    return (
      <>
        <div className="reveal-head">
          <div className="badge">
            <span className="badge-dot" aria-hidden="true" />
            decrypted locally
          </div>
          <div className="destruct-countdown">
            <span className="destruct-dot" aria-hidden="true" />
            Destruct in {countdown}
          </div>
        </div>
        <div className="countdown-bar" aria-hidden="true">
          <div className="countdown-bar-fill" style={{ width: `${countdownPct}%` }} />
        </div>

        <h1>Secret revealed</h1>
        <p className="lede left">
          This secret has now been deleted and can't be viewed again -- copy it somewhere safe before the timer runs
          out.
        </p>
        <div className="result-panel">
          <pre className="secret-body">{status.plaintext}</pre>
        </div>
        <div className="result-row">
          <CopyButton
            value={status.plaintext}
            label="Copy content"
            copiedLabel="✓ Copied to clipboard"
            className="btn-secondary"
            icon
          />
          <button type="button" className="btn-danger" onClick={clearRevealed}>
            Burn it now
          </button>
        </div>
        <p className="reveal-note">
          Copy it somewhere safe before the timer ends -- this page is the only place this text exists.
        </p>
      </>
    );
  }

  return (
    <>
      <div className="hero">
        <span className="pin-icon" aria-hidden="true">
          <Logo size={30} />
        </span>
        <h1 className="heading-compact">Someone left you a sealed note</h1>
        <p className="lede">Enter the PIN they gave you on another channel.</p>
      </div>

      <form onSubmit={handleSubmit} className="card">
        <label htmlFor="pin">PIN</label>
        <div className="field-wrap bare">
          <input
            id="pin"
            type="text"
            inputMode="numeric"
            pattern={`\\d{${PIN_SIZE}}`}
            aria-describedby="pin-hint"
            autoComplete="off"
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
            autoFocus
            required
          />
        </div>
        <p id="pin-hint" className="field-hint">
          {pin.length > PIN_SIZE
            ? `That's ${pin.length} digits. The PIN has exactly ${PIN_SIZE}.`
            : `The PIN has exactly ${PIN_SIZE} digits.`}
        </p>

        {pinError && (
          <p role="alert" className="error">
            {pinError}
          </p>
        )}

        <button type="submit" className="btn-primary" disabled={submitting || !key || !PIN_PATTERN.test(pin)}>
          {submitting ? "Checking…" : "Reveal secret"}
        </button>
      </form>
    </>
  );
}
