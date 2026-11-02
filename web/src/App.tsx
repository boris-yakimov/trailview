import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth";
import { TimelinePage } from "./pages/TimelinePage";
import { UsersPage } from "./pages/UsersPage";

export function Shell() {
  const auth = useAuth();
  const who = (auth.user.profile.email as string | undefined) ?? auth.user.profile.sub;
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="top">
        <Link to="/" className="brand">trailview</Link>
        <span className="muted">Identity Center user activity</span>
        <span className="spacer" />
        <span className="muted">{who}</span>
        <button type="button" onClick={() => void auth.signOut()}>Sign out</button>
      </header>
      <main id="main">
        <Routes>
          <Route path="/" element={<UsersPage />} />
          <Route path="/users/:user" element={<TimelinePage />} />
          <Route path="*" element={<UsersPage />} />
        </Routes>
      </main>
    </>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <Shell />
    </BrowserRouter>
  );
}
