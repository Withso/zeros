import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createRoot } from "react-dom/client";
import { AuthGate, AuthProvider } from "../features/auth";
import {
  accountPresentationOwner, bindAccountPresentationOwner, isolateAccountPresentationStorageForTests,
} from "../platform/account-presentation-cache";

// The sign-in page behind the real provider and gate, with a fake main process.
// `?damaged`: this device had an account and its saved sign-ins were damaged.
const damaged = new URLSearchParams(location.search).has("damaged");
window.__ZEROS_NATIVE__ = {
  async invoke<T>(command: string) {
    if (command === "auth_list_accounts") return { accounts: [], savedSignInLost: damaged } as T;
    if (command === "auth_start_signin") return { mode: "workos", expiresAt: Date.now() + 600_000 } as T;
    return null as T;
  },
  on: () => () => {},
};

isolateAccountPresentationStorageForTests();
if (damaged) bindAccountPresentationOwner(accountPresentationOwner("https://control.example.test", "fixture"));

createRoot(document.getElementById("root")!).render(
  <AuthProvider onStoredIdentity={(user) => { if (!user) bindAccountPresentationOwner(null); }}>
    <AuthGate>Signed in</AuthGate>
  </AuthProvider>,
);
