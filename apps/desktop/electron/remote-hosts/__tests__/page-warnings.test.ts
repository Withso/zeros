import { expect, it } from "vitest";
import { namePagesByPort } from "../page-warnings";

it("leaves of a page's address only its port when Electron says that it didn't load", () => {
  const said: unknown[][] = [], target = { emitWarning: (...what: unknown[]) => { said.push(what); } } as unknown as Pick<NodeJS.Process, "emitWarning">;
  namePagesByPort(target);
  const say = target.emitWarning as (...what: unknown[]) => void, failed = (url: string) => { say(`Failed to load URL: ${url} with error: ERR_FAILED`, "electron"); return said.at(-1); };
  expect(failed("https://localhost:5443/callback?code=secret#token")).toEqual(["Failed to load URL: port 5443 with error: ERR_FAILED", "electron"]);
  expect(failed("http://maya:secret@shop.example/a?code=secret")![0]).toBe("Failed to load URL: port 80 with error: ERR_FAILED");
  expect(failed("https://shop.example/")![0]).toBe("Failed to load URL: port 443 with error: ERR_FAILED");
  for (const other of ["data:text/html,secret", "secret", ""]) expect(failed(other)![0]).toBe("Failed to load URL: no port with error: ERR_FAILED");
  // Any other warning stays as it is.
  const error = new Error("Failed to load URL: x");
  for (const other of [["(node) something old", "DeprecationWarning", "DEP1"], [error]]) { say(...other); expect(said.at(-1)).toEqual(other); }
});
