/** Far more than a name needs. A message may be megabytes, and on one very long word these patterns take a time that grows with
 * the square of its length, in which this server answers nobody. */
const LOOKED_AT = 1_000;

/** The name of a chat that begins without one: its message's opening words, by the rules of the app's `fallbackChatTitle`.
 * Links can carry tokens and never reach a name, nor do invisible format characters other than joiners, or half of a character
 * that was cut in two. */
export function openingWords(message: string): string | undefined {
  // An agent's message begins with who sent it, which says nothing about the work.
  for (const line of message.replace(/^\[Zeros\] From agent [^]*?\n\n/, "").slice(0, LOOKED_AT).split(/\r?\n/)) {
    const name = line.replace(/(?![\u200C\u200D])[\p{Cf}\p{Cs}]/gu, "").split(/\s+/)
      .filter(word => !/[a-z][a-z\d+.-]*:\/\//i.test(word.replace(/[\u200C\u200D]/g, ""))).join(" ")
      .replace(/\p{Cc}/gu, " ").replace(/[`*_#>]/g, "").split(/\s+/)
      .filter(word => /[\p{L}\p{N}]/u.test(word)).slice(0, 6).join(" ").replace(/["'“”‘’.!?:;,…]+$/u, "").trim();
    if (!name) continue;
    const letters = Array.from(name);
    return letters.length > 60 ? letters.slice(0, 59).join("") + "…" : name;
  }
  return undefined;
}
