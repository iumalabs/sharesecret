import { useRef, useState } from "react";
import CopyIcon from "./CopyIcon";

interface CopyButtonProps {
  value: string;
  label: string;
  copiedLabel?: string;
  className: string;
  icon?: boolean;
}

export default function CopyButton({ value, label, copiedLabel = "✓ Copied", className, icon }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const resetTimer = useRef<number | undefined>(undefined);

  async function handleClick() {
    setFailed(false);
    try {
      // Rejects when permission is denied. `navigator.clipboard` itself is
      // missing outside secure contexts and in some embedded browsers, which
      // throws right here.
      await navigator.clipboard.writeText(value);
    } catch {
      // The error is dropped on purpose: nothing about a secret belongs in
      // the console, and the visitor can still copy the visible text.
      setCopied(false);
      setFailed(true);
      return;
    }
    setCopied(true);
    window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <>
      <button type="button" className={className} onClick={handleClick}>
        {icon && (
          <span className="btn-icon-row">
            <CopyIcon />
            {copied ? copiedLabel : label}
          </span>
        )}
        {!icon && (copied ? copiedLabel : label)}
      </button>
      {failed && (
        <p role="alert" className="error copy-hint">
          Your browser blocked copying. Select the text on this page and copy it yourself, or try the button again.
        </p>
      )}
    </>
  );
}
