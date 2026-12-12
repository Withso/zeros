// HTTP sign-in from a Browser tab card. The page's request was cancelled (it
// shows the site's 401); the card asks for a username and password, main arms
// them for that site's next challenge only, and the page reloads. Nothing is
// stored here once the card is answered.

import * as React from "react";
import { KeyRound } from "lucide-react";

import { Input } from "@/renderer/shared/ui/primitives/input";
import {
  browserNotices,
  dismissBrowserNotice,
  showBrowserNotice,
} from "./browser-notice-store";

export function browserSignInNoticeId(origin: string): string {
  return `sign-in:${origin}`;
}

function siteName(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

/** Shows the sign-in ask for `origin` in `host`'s stack. `submit` resolves
 * true when main took the credentials and reloaded the page. */
export function showBrowserSignInNotice(
  host: string,
  origin: string,
  submit: (username: string, password: string) => Promise<boolean>,
): void {
  const id = browserSignInNoticeId(origin);
  // The site asking again (a reload, a page polling a protected address)
  // never wipes fields the person has open.
  if (browserNotices(host).some((notice) => notice.id === id && notice.body)) {
    return;
  }
  const site = siteName(origin);
  const ask = (description?: string) =>
    showBrowserNotice(host, {
      id,
      tone: "warn",
      icon: KeyRound,
      title: `${site} needs a username and password`,
      description,
      actions: [{ label: "Sign in", variant: "primary", onClick: expand }],
    });
  const fields = { username: "", password: "" };
  let sending = false;
  const send = () => {
    if (sending || !fields.username) return;
    sending = true;
    const { username, password } = fields;
    fields.password = "";
    void submit(username, password)
      .catch(() => false)
      .then((accepted) => {
        sending = false;
        if (accepted) dismissBrowserNotice(host, id);
        else ask("That request expired. Load the page again, then sign in.");
      });
  };
  function expand() {
    // New, empty fields each time: nothing typed before a refusal is resent.
    fields.username = "";
    fields.password = "";
    showBrowserNotice(host, {
      id,
      tone: "warn",
      icon: KeyRound,
      title: `Sign in to ${site}`,
      body: <SignInFields fields={fields} onSubmit={send} />,
      actions: [
        { label: "Cancel", onClick: () => dismissBrowserNotice(host, id) },
        { label: "Sign in", variant: "primary", onClick: send },
      ],
    });
  }
  ask();
}

function SignInFields({
  fields,
  onSubmit,
}: {
  fields: { username: string; password: string };
  onSubmit: () => void;
}) {
  return (
    <div
      className="mt-1.5 flex min-w-0 gap-1.5"
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        onSubmit();
      }}
    >
      <Input
        size="compact"
        aria-label="Username"
        placeholder="Username"
        autoComplete="off"
        spellCheck={false}
        autoFocus
        className="min-w-0 flex-1"
        onChange={(event) => {
          fields.username = event.currentTarget.value;
        }}
      />
      <Input
        size="compact"
        type="password"
        aria-label="Password"
        placeholder="Password"
        autoComplete="off"
        className="min-w-0 flex-1"
        onChange={(event) => {
          fields.password = event.currentTarget.value;
        }}
      />
    </div>
  );
}
