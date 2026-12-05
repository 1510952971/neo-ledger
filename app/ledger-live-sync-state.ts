"use client";

import { useEffect, useRef } from "react";
import { DEFAULT_CLIENT_RESPONSE_BYTES, fetchClientJson } from "./client-api.ts";

type LedgerRevisionResponse = {
  revision?: string;
};

function ledgerMarker(data: LedgerRevisionResponse | null) {
  return data?.revision ?? "0";
}

/**
 * Watches the shared ledger revision so changes to any tracked ledger data
 * made by another device refresh the desktop UI without a manual refresh.
 */
export function useLedgerLiveSync({
  ledgerId,
  enabled = true,
  onChanged,
}: {
  ledgerId: number;
  enabled?: boolean;
  onChanged: () => void;
}) {
  const markerRef = useRef<string | null>(null);
  const callbackRef = useRef(onChanged);
  useEffect(() => {
    callbackRef.current = onChanged;
  }, [onChanged]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let running = false;

    const poll = async () => {
      if (cancelled || running || document.visibilityState === "hidden" || !navigator.onLine) return;
      running = true;
      try {
        const params = new URLSearchParams({
          ledger: String(ledgerId),
        });
        const { response, data } = await fetchClientJson<LedgerRevisionResponse>(
          `/api/sync/revision?${params.toString()}`,
          { cache: "no-store" },
          DEFAULT_CLIENT_RESPONSE_BYTES,
        );
        if (!response.ok || cancelled) return;
        const marker = ledgerMarker(data);
        if (markerRef.current === null) {
          markerRef.current = marker;
        } else if (marker !== markerRef.current) {
          markerRef.current = marker;
          callbackRef.current();
        }
      } catch {
        // A transient network failure should not interrupt the next poll.
      } finally {
        running = false;
      }
    };

    void poll();
    const timer = window.setInterval(() => void poll(), 3000);
    const refresh = () => void poll();
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, ledgerId]);
}
