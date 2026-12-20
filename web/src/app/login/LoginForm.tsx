"use client";

import { useActionState } from "react";
import { signIn } from "./actions";

export default function LoginForm({ notice }: { notice: string | null }) {
  const [error, action, pending] = useActionState(signIn, null);
  return (
    <form action={action} className="stack">
      <label>Email<input name="email" type="email" autoComplete="username" required /></label>
      <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
      <button className="primary" disabled={pending}>{pending ? "Signing in…" : "Sign in"}</button>
      {error && <p className="error">{error}</p>}
      {!error && notice && <p className="error">{notice}</p>}
    </form>
  );
}
