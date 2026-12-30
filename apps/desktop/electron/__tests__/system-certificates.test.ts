import { afterEach, expect, it, vi } from "vitest";
import { installSystemCertificates } from "../system-certificates";

afterEach(() => vi.restoreAllMocks());

function certificates() {
  return {
    getCACertificates: vi.fn((source: string) =>
      source === "default" ? ["bundled", "existing"] : ["system"],
    ),
    setDefaultCACertificates: vi.fn(),
  };
}

it("adds Mac trust to the complete existing list before opening connections", () => {
  const tls = certificates();
  installSystemCertificates("darwin", tls);
  expect(tls.setDefaultCACertificates).toHaveBeenCalledExactlyOnceWith(["bundled", "existing", "system"]);
});

it("leaves other platforms alone", () => {
  const tls = certificates();
  installSystemCertificates("linux", tls);
  expect(tls.getCACertificates).not.toHaveBeenCalled();
  expect(tls.setDefaultCACertificates).not.toHaveBeenCalled();
});

it.each(["empty", "read", "install"])("keeps the defaults on %s failure and logs no certificate data", failure => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const tls = certificates();
  const fail = () => { throw new Error("private data"); };
  if (failure === "empty") tls.getCACertificates.mockReturnValueOnce(["bundled"]).mockReturnValueOnce([]);
  if (failure === "read") tls.getCACertificates.mockImplementation(fail);
  if (failure === "install") tls.setDefaultCACertificates.mockImplementation(fail);
  installSystemCertificates("darwin", tls);
  expect(tls.setDefaultCACertificates).toHaveBeenCalledTimes(failure === "install" ? 1 : 0);
  expect(warn).toHaveBeenCalledOnce();
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private data");
});
