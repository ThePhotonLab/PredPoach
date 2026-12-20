import LoginForm from "./LoginForm";

// Per-user, permission-filtered data: render on every request, never prerender or cache.
export const instant = false;

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  const notice = error === "no-membership"
    ? "Your account isn't a member of any team yet. Ask an admin to add you."
    : null;
  return (
    <main style={{ display: "grid", placeItems: "center", minHeight: "100vh" }}>
      <div className="card" style={{ width: 340 }}>
        <h1>PredPoach case desk</h1>
        <p className="muted small">Authorized team members only. Every action is logged.</p>
        <LoginForm notice={notice} />
      </div>
    </main>
  );
}
