import MfaForm from "./MfaForm";
import { signOut } from "../login/actions";

// Per-session state: never prerender.
export const instant = false;

export default function MfaPage() {
  return (
    <main style={{ display: "grid", placeItems: "center", minHeight: "100vh" }}>
      <div className="card stack" style={{ width: 380 }}>
        <h1>Second step</h1>
        <MfaForm />
        <form action={signOut}><button>Sign out</button></form>
      </div>
    </main>
  );
}
