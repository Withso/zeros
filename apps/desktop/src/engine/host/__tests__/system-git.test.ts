import { expect, it } from "vitest";
import { gitShell, pathWithGit, systemGit } from "../system-git";

const everyone = "C:\\Program Files\\Git\\cmd", one = "C:\\Users\\Priya\\AppData\\Local\\Programs\\Git\\cmd", env = { ProgramFiles: "C:\\Program Files", ProgramW6432: "C:\\Program Files", USERPROFILE: "C:\\Users\\Priya", PATH: "C:\\Windows\\System32" };
const has = (...folders: string[]) => (file: string) => folders.some(folder => file === `${folder}\\git.exe`);

it("takes the system's own Git, on Windows for everyone or for this account", () => {
  expect(systemGit("linux", {}, () => false)).toBe("/usr/bin/git");
  expect(systemGit("win32", env, has(everyone, one))).toBe(`${everyone}\\git.exe`);
  expect(systemGit("win32", env, has(one))).toBe(`${one}\\git.exe`);
  // Where there is none it names the usual place, which then isn't there.
  expect(systemGit("win32", env, has())).toBe(`${everyone}\\git.exe`);
});

it("finds Git for Windows in a window that was open before it was installed, and changes no other path", () => {
  expect(pathWithGit("win32", env, has(one))).toBe(`${env.PATH};${one}`);
  expect(pathWithGit("win32", { ...env, PATH: undefined, Path: env.PATH }, has(everyone))).toBe(`${env.PATH};${everyone}`);
  const other = { ...env, PATH: `${env.PATH};;D:\\tools` };
  expect(pathWithGit("win32", other, has("D:\\tools", everyone))).toBe(other.PATH);
  expect(pathWithGit("win32", env, has())).toBe(env.PATH);
  expect(pathWithGit("linux", { PATH: "/usr/bin" }, () => true)).toBe("/usr/bin");
});

it("takes the shell beside the Git that Zeros uses, also where only this account has one", () => {
  expect(gitShell(env, has(everyone, one))).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
  expect(gitShell(env, has(one))).toBe("C:\\Users\\Priya\\AppData\\Local\\Programs\\Git\\bin\\bash.exe");
});
