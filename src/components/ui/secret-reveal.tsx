"use client";

import { useEffect, useRef, useState } from "react";

/** A secret shown once, straight after it is made, with a way to copy it. */
export function SecretReveal({
  belongsTo,
  name,
  secret,
}: {
  belongsTo?: string;
  name: string;
  secret: string;
}) {
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(secret);
      if (mountedRef.current) setCopyStatus("Copied.");
    } catch {
      if (mountedRef.current) {
        setCopyStatus(`Select the ${name} and copy it manually.`);
      }
    }
  }

  return (
    <div className="key-secret" role="status">
      <p className="key-secret-title">Copy this {name} now</p>
      <p>
        {belongsTo ? `It belongs to ${belongsTo}. ` : null}PaperBoy will not show it again.
      </p>
      <code>{secret}</code>
      <div className="key-secret-actions">
        <button className="btn" onClick={copy} type="button">
          Copy {name}
        </button>
        {copyStatus ? <span aria-live="polite">{copyStatus}</span> : null}
      </div>
    </div>
  );
}
