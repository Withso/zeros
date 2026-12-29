import { expect, it, vi } from "vitest";
import { SignInNotices } from "../sign-in-notice";

it("skips the app's own session, keeps a long title and retires clicks on account changes", () => {
  const binding = { accountId: "one", sessionId: "first" };
  let current = binding;
  const notice = { title: "Zeros was signed in on " + "😀".repeat(100), body: "Message", sessionId: "first" };
  const close = vi.fn(), open = vi.fn(), show = vi.fn((_title: string, _body: string, _click: () => void, _closed: () => void) => ({ close }));
  const notices = new SignInNotices({ show, open, session: () => current });
  notices.receive(binding, notice);
  expect(show).not.toHaveBeenCalled();
  notices.receive(binding, { ...notice, sessionId: "other" });
  expect(show).toHaveBeenCalledExactlyOnceWith(notice.title, "Message", expect.any(Function), expect.any(Function));
  const click = show.mock.calls[0]![2];
  click();
  expect(open).toHaveBeenCalledOnce();
  notices.sessionChanged();
  expect(close).not.toHaveBeenCalled();
  current = { accountId: "two", sessionId: "next" };
  notices.sessionChanged();
  expect(close).toHaveBeenCalledOnce();
  click();
  notices.receive(binding, { ...notice, sessionId: "other" });
  expect(open).toHaveBeenCalledOnce();
  expect(show).toHaveBeenCalledOnce();
});
