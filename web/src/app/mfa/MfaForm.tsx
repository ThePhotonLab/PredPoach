"use client";

// TOTP second factor with Supabase Auth.
//  - No verified factor yet: enroll one (scan the QR code into an
//    authenticator app such as Google Authenticator, Authy or 1Password),
//    then confirm with a code.
//  - Verified factor: enter the current 6-digit code.
// A verified code upgrades the session to aal2, which the database requires.

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { supabaseBrowser } from "@/lib/supabase/client";

type Mode =
  | { kind: "loading" }
  | { kind: "verify"; factorId: string }
  | { kind: "enroll"; factorId: string; qr: string; secret: string }
  | { kind: "error"; message: string };

export default function MfaForm() {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>({ kind: "loading" });
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    // Dev mode runs effects twice; two enrollments would race each other.
    if (started.current) return;
    started.current = true;
    const auth = supabaseBrowser().auth;
    (async () => {
      const { data, error } = await auth.mfa.listFactors();
      if (error) return setMode({ kind: "error", message: error.message });
      const verified = data.totp[0];
      if (verified) return setMode({ kind: "verify", factorId: verified.id });

      // Clear half-finished enrollments so a fresh one can start.
      for (const f of data.all.filter((f) => f.status === "unverified")) {
        await auth.mfa.unenroll({ factorId: f.id });
      }
      const enrolled = await auth.mfa.enroll({ factorType: "totp", friendlyName: "Authenticator app", issuer: "PredPoach" });
      if (enrolled.error) return setMode({ kind: "error", message: enrolled.error.message });
      setMode({ kind: "enroll", factorId: enrolled.data.id, qr: enrolled.data.totp.qr_code, secret: enrolled.data.totp.secret });
    })();
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (mode.kind !== "verify" && mode.kind !== "enroll") return;
    setBusy(true); setError(null);
    const { error } = await supabaseBrowser().auth.mfa.challengeAndVerify({ factorId: mode.factorId, code: code.trim() });
    setBusy(false);
    if (error) { setError("That code didn't work. Check the time on your phone and try the next code."); setCode(""); return; }
    router.replace("/cases");
    router.refresh();
  }

  if (mode.kind === "loading") return <p className="muted">Checking your second factor…</p>;
  if (mode.kind === "error") return <p className="error">{mode.message}</p>;

  return (
    <form onSubmit={submit} className="stack">
      {mode.kind === "enroll" ? (
        <>
          <p className="small">
            Two-step sign-in is required for everyone. Scan this code with an authenticator app, then enter the 6-digit code it shows.
          </p>
          {/* eslint-disable-next-line @next/next/no-img-element -- data: URL from Supabase, not optimizable */}
          <img src={mode.qr} alt="QR code for your authenticator app" width={200} height={200}
            style={{ background: "#fff", padding: 8, borderRadius: 6, alignSelf: "center" }} />
          <details className="small muted">
            <summary>Can&apos;t scan? Enter this key instead</summary>
            <span className="mono">{mode.secret}</span>
          </details>
        </>
      ) : (
        <p className="small">Enter the 6-digit code from your authenticator app.</p>
      )}
      <label>Code
        <input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6}
          value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} required autoFocus />
      </label>
      <button className="primary" disabled={busy || code.length !== 6}>{busy ? "Checking…" : "Continue"}</button>
      {error && <p className="error">{error}</p>}
      <p className="small muted">Lost your phone? An admin has to reset your second factor. There is no way around it from here.</p>
    </form>
  );
}
