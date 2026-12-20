import Link from "next/link";
import { requireSession, ROLE_LABEL } from "@/lib/session";
import { signOut } from "../login/actions";

// Per-user, permission-filtered data: render on every request, never prerender or cache.
export const instant = false;

export default async function CasesLayout({ children }: { children: React.ReactNode }) {
  const s = await requireSession();
  return (
    <div className="shell">
      <aside className="side">
        <div className="brand">PredPoach</div>
        <div className="small muted">{s.orgName}</div>
        <nav className="stack small">
          <Link href="/cases">Cases</Link>
        </nav>
        <div style={{ marginTop: "auto" }} className="stack small">
          <div>
            <div>{s.email}</div>
            <div className="muted">{ROLE_LABEL[s.role]}</div>
          </div>
          <form action={signOut}><button>Sign out</button></form>
        </div>
      </aside>
      <main className="main">{children}</main>
    </div>
  );
}
