"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export function CopyBroadcastHtml({ html }: { html: string }) {
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(html);
      if (!mountedRef.current) return;
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopied(false);
        timerRef.current = null;
      }, 1_500);
    } catch {
      if (mountedRef.current) setCopied(false);
    }
  }

  const Icon = copied ? Check : Copy;
  return (
    <button
      aria-label={copied ? "Broadcast HTML copied" : "Copy broadcast HTML"}
      onClick={() => void copy()}
      title={copied ? "Copied" : "Copy broadcast HTML"}
      type="button"
    >
      <Icon aria-hidden="true" strokeWidth={1.7} />
    </button>
  );
}
