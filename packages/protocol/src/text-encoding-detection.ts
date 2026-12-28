import { ALPHABETS, ENDINGS, FREQUENT, LATIN_LANGUAGES, WESTERN, WRITTEN_IN } from "./text-encoding-languages";

/** How common an encoding is, as a natural logarithm. Encodings that read a file as the same text count as one, the most common. */
const ENCODINGS: Array<readonly [name: string, common: number]> = [
  ["windows-1252", 0],
  ["windows-1250", -2], ["windows-1251", -2], ["gb18030", -2], ["shift_jis", -2], ["euc-kr", -2], ["big5", -2],
  ["windows-1253", -3], ["windows-1254", -3], ["windows-1255", -3], ["windows-1256", -3], ["windows-1257", -3], ["windows-874", -3], ["euc-jp", -3],
  ["iso-8859-2", -4], ["iso-8859-7", -4], ["koi8-r", -4], ["iso-8859-15", -5], ["iso-8859-5", -5], ["ibm866", -5], ["windows-1258", -5],
  ["macintosh", -6], ["koi8-u", -6], ["iso-8859-8", -6], ["iso-8859-6", -6], ["iso-8859-13", -6], ["iso-8859-4", -7], ["iso-8859-16", -7],
  ["iso-8859-3", -7], ["iso-8859-10", -7], ["iso-8859-14", -7], ["x-mac-cyrillic", -7],
];
/** One reading has to be about a thousand times as likely as every other one. */
const CERTAIN = 7;
/** How far another Latin reading may lead when the Western one fits everywhere. */
const WESTERN_LEAD = 4;
/** What the file says about itself. It decides between readings that fit, never for one that doesn't. */
const DECLARED = 12;
const SAMPLE_BYTES = 4_096;

const ODD = 6;
const FOREIGN = 14;
const HIRAGANA = /[\u3041-\u309f]/, KATAKANA = /[\u30a0-\u30ff]/, HAN = /\p{Script=Han}/u, HANGUL = /[\uac00-\ud7a3]/;
const CJK = /[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff00-\uffef]/;
/** Punctuation and signs that belong in ordinary text; the rest of them is rare. */
const COMMON_SIGNS = "’“”–—…\u00a0«»€£°®™§·•‘„׳״";
const LATIN_SIGNS = "©¡¿ªº¼½¾×÷±¬¢¥¤¦¨¯´¸¹²³µ¶‚†‡ˆ‰‹›˜ƒ";
const CJK_SIGNS = "、。，．！？：；（）「」『』《》【】～・　“”‘’…—·〜ー／％＋－＝";
/** Letters Windows-1252 has where the encodings beside it have other common letters. Alone they prove nothing. */
const NEIGHBOURS = /[šžýþð]/;
/** Letters that are a word of their own in some language. */
const ONE_LETTER_WORDS = "àáéèíóòúøåöőâîавикосуяіжбйзєηοѐ";
/** Signs that touch a letter on their left, on their right, or on both sides. */
const AFTER_LETTER = "’”»…®™°\u00a0·“‘†׳", BEFORE_LETTER = "“‘„«§•…\u00a0‹’·»", INSIDE_WORD = "’‘–—·…\u00a0׳״";

const rankedLetters = new Map(Object.entries(ALPHABETS).map(([name, letters]) => {
  // Letter frequencies fall about as steeply with their rank in every alphabet.
  return [name, new Map([...letters].map((letter, rank) => [letter, Math.log(0.13) - 0.115 * rank]))];
}));
const frequent = Object.fromEntries(Object.entries(FREQUENT).map(([name, letters]) => [name, new Set(letters)])) as Record<keyof typeof FREQUENT, Set<string>>;

const isLetter = (character: string) => /[\p{L}\p{M}]/u.test(character);
const isLetterOnly = (character: string) => /\p{L}/u.test(character);
const isAscii = (character: string) => character < "\u0080";
const lower = (character: string) => character === "İ" ? character : character.toLowerCase();
const isUpper = (character: string) => lower(character) !== character || character === "İ";

interface Reading {
  score: number;
  /** How many characters stand where text doesn't have them. */
  odd: number;
  characters: number;
  /** Every letter outside ASCII is Latin. */
  latin: boolean;
  cjk: boolean;
  /** Every accented letter sits where a Western language uses it. */
  western: boolean;
}

/** Characters no text file has, in any encoding this module reads. */
export function hasUnreadableCharacters(text: string): boolean {
  return /[\u0000-\u0006\u000e-\u0019\u001c-\u001f\u007f-\u009f\ue000-\uf8ff\ufdd0-\ufdef\ufffd-\uffff]|[\u{f0000}-\u{10ffff}]/u.test(text);
}

function latinWord(word: string[], languages: string[], scores: Map<string, number>): { best: number; western: boolean } {
  const text = ` ${word.map(lower).join("")} `;
  let best = -Infinity, western = false;
  const own = new Map<string, number>();
  for (const language of languages) {
    const letters = LATIN_LANGUAGES[language]!;
    let score = 0, placed = true;
    word.forEach((character, index) => {
      if (isAscii(character)) return;
      const letter = letters[lower(character)];
      if (letter === undefined) { score -= FOREIGN; placed = false; return; }
      const [percent, place] = typeof letter === "number" ? [letter, undefined] : letter;
      score += Math.log(Math.max(percent, 0.05) / 100);
      if (place && !place.test(text.slice(Math.max(0, index - 2), index + 1) + "_" + text.slice(index + 2, index + 6))) { score -= ODD; placed = false; }
    });
    western ||= placed && WESTERN.includes(language) && !NEIGHBOURS.test(text);
    own.set(language, score);
    best = Math.max(best, score);
  }
  // A word of another language than the rest of the file is possible, but less likely.
  for (const language of own.keys()) scores.set(language, (scores.get(language) ?? 0) + Math.max(own.get(language)!, best - 4));
  return { best, western };
}

function alphabetWord(word: string[], scores: Map<string, number>): number {
  let best = -Infinity;
  const letters = word.map(lower), last = letters.length - 1;
  for (const [alphabet, ranks] of rankedLetters) {
    let score = 0;
    letters.forEach((letter, index) => {
      if (isAscii(letter)) return;
      score += ranks.get(letter) ?? -FOREIGN;
      if (ENDINGS.only.includes(letter) && index < last || ENDINGS.never.includes(letter) && index === last && last > 0) score -= ODD;
      if (index === 0 && last > 0 && "ъьы".includes(letter)) score -= ODD;
      // Thai signs above and below the line need a consonant before them, the vowels before the consonant one after them.
      if (/[ัิ-ฺ็-๎]/u.test(letter) && !/[ก-ฮิ-ฺ็-๎]/u.test(letters[index - 1] ?? "") || /[เ-ไ]/u.test(letter) && !/[ก-ฮ]/u.test(letters[index + 1] ?? "")) score -= ODD;
    });
    scores.set(alphabet, (scores.get(alphabet) ?? 0) + score);
    best = Math.max(best, score);
  }
  return best;
}

/** How well a single-byte reading looks like text. */
function readLetters(text: string, encoding: string): Reading {
  const languages = WRITTEN_IN[encoding] ?? ["french"], characters = [...text], latin = new Map<string, number>(), others = new Map<string, number>();
  let score = 0, odd = 0, count = 0, allLatin = true, western = true;
  for (let index = 0; index < characters.length;) {
    const character = characters[index]!;
    if (isLetter(character)) {
      const start = index;
      while (index < characters.length && isLetter(characters[index]!)) index++;
      const word = characters.slice(start, index), foreign = word.filter(letter => !isAscii(letter));
      if (!foreign.length) continue;
      count += foreign.length;
      const isLatin = foreign.every(letter => /[\p{Script=Latin}\p{Script=Inherited}]/u.test(letter));
      const fit = isLatin ? latinWord(word, languages, latin) : { best: alphabetWord(word, others), western: false }, best = fit.best;
      allLatin &&= isLatin; western &&= fit.western;
      if (word.length === 1 && !ONE_LETTER_WORDS.includes(lower(word[0]!))) score -= ODD / 2;
      if (best <= -FOREIGN * 0.9 * foreign.length) odd += foreign.length;
      if (!isLatin && word.some(letter => /\p{Script=Latin}/u.test(letter))) { score -= FOREIGN * foreign.length; odd += foreign.length; }
      const upper = word.map(isUpper);
      word.forEach((letter, at) => {
        if (at > 0 && upper[at] && !upper[at - 1] && isLetterOnly(word[at - 1]!) && !(isAscii(letter) && isAscii(word[at - 1]!))) { score -= ODD + 2; odd++; }
        if (!isAscii(letter) && upper[at]) score -= at === 0 ? 2 : 1.5;
      });
      if (/\d/.test(characters[start - 1] ?? "") && !isAscii(word[0]!) || /\d/.test(characters[index] ?? "") && !isAscii(word.at(-1)!)) score -= 4;
      continue;
    }
    index++;
    if (isAscii(character)) continue;
    count++;
    const around = characters.slice(Math.max(0, index - 11), index - 1).join(""), next = characters.slice(index, index + 5).join("");
    const usual = character === "©" ? /copyright\s$|\(c\)\s$/i.test(around) || /^\s?\d{4}/.test(next)
      : "€£¥°±×¼½¾".includes(character) && (/\d\s?$/.test(around) || /^\s?\d/.test(next));
    score -= usual ? 2 : COMMON_SIGNS.includes(character) ? 4 : LATIN_SIGNS.includes(character) ? 7 : 11;
    const before = isLetter(characters[index - 2] ?? ""), after = isLetter(characters[index] ?? "");
    if (character === "°" && /^[CFK](?!\p{L})/u.test(next) || character === "µ" && /^[mslgLAVFW](?!\p{L})/u.test(next) || "ºª".includes(character) && /(?:^|\P{L})[nm]$/iu.test(around)
      || "¿¡".includes(character) && characters.indexOf(character === "¿" ? "?" : "!", index) > 0) continue;
    if ("«»".includes(character) && !text.includes(character === "«" ? "»" : "«")) { score -= ODD; odd++; western = false; }
    const unit = "²³".includes(character) && /(?:^|[^\p{L}])(?:[cdkm]?m|ft|in|[xyrshen])$/iu.test(characters.slice(Math.max(0, index - 4), index - 1).join(""));
    if (before && after && !INSIDE_WORD.includes(character)) { score -= FOREIGN; odd++; western = false; } else if (before && after ? false : before ? !unit && !AFTER_LETTER.includes(character) : after && !BEFORE_LETTER.includes(character)) { score -= ODD; odd++; western = false; }
  }
  for (const scores of [latin, others]) if (scores.size) score += Math.max(...scores.values());
  return { score, odd, characters: count, latin: allLatin, cjk: false, western: western && allLatin };
}

/** How well a reading as Chinese, Japanese or Korean looks like text. */
function readCjk(text: string, bytes: Uint8Array, encoding: string): Reading {
  const characters = [...text];
  let at = 0, score = 0, odd = 0, count = 0, han = 0, kana = 0, hangul = 0;
  const japanese = encoding === "shift_jis" || encoding === "euc-jp";
  characters.forEach((character, index) => {
    const lead = bytes[at]!;
    if (lead < 0x80) { at++; return; }
    const half = encoding === "shift_jis" && lead >= 0xa1 && lead <= 0xdf;
    const four = encoding === "gb18030" && bytes[at + 1]! < 0x40, three = encoding === "euc-jp" && lead === 0x8f;
    const code = lead * 256 + (bytes[at + 1] ?? 0);
    at += half ? 1 : four ? 4 : three ? 3 : 2;
    count++;
    if (lead >= 0xb0 && lead <= 0xc8 && (code & 0xff) >= 0xa1 || lead <= 0xa0 && (code & 0xff) >= 0x41) hangul++;
    if (CJK_SIGNS.includes(character)) score -= 4.5;
    else if (HIRAGANA.test(character) || KATAKANA.test(character)) {
      if (!japanese) { score -= FOREIGN; odd++; } else { kana++; score -= HIRAGANA.test(character) ? 4.3 : 5; }
    } else if (HANGUL.test(character)) {
      const listed = code >= 0xb0a1 && (code & 0xff) >= 0xa1;
      if (!listed) { score -= FOREIGN; } else score -= frequent.korean.has(character) ? 5.3 : 8.7;
    } else if (HAN.test(character)) {
      han++;
      const usual = encoding === "gb18030" ? !four && lead >= 0xb0 && lead <= 0xd7 && (code & 0xff) >= 0xa1
        : encoding === "big5" ? lead >= 0xa4 && lead <= 0xc6
        : encoding === "shift_jis" ? code >= 0x889f && code <= 0x9872
        : encoding === "euc-jp" ? lead >= 0xb0 && lead <= 0xcf : false;
      const known = (encoding === "gb18030" ? frequent.simplified : encoding === "big5" ? frequent.traditional : frequent.japanese).has(character);
      // GBK writes traditional characters too, outside the area of the simplified ones.
      const other = encoding === "gb18030" && (four || frequent.traditional.has(character));
      if (!usual && !other) odd++;
      score -= known ? 6.3 : usual ? 9.2 : other ? 10 : FOREIGN;
    } else { score -= half ? 9 : 10; if (half) odd++; }
    const beside = (other: string | undefined) => !!other && /[a-z]/i.test(other);
    // A single one of these characters in the middle of Latin letters is more likely an accented letter.
    if (!CJK.test(characters[index - 1] ?? "") && !CJK.test(characters[index + 1] ?? "") && (beside(characters[index - 1]) || beside(characters[index + 1]))) { score -= ODD; odd++; }
  });
  if (japanese && !kana) score -= han;
  // Not every engine knows all Korean syllables. Such a file would pass for Chinese.
  if (!japanese && encoding !== "euc-kr" && count >= 8 && hangul > count * 0.9) odd = count;
  return { score, odd, characters: count, latin: false, cjk: true, western: false };
}

/** The lines that say something: those with letters outside ASCII, from the start of the file. */
function sample(bytes: Uint8Array): { part: Uint8Array; cut: boolean } {
  const parts: Uint8Array[] = [];
  let size = 0, cut = false;
  for (let start = 0; start < bytes.length && size < SAMPLE_BYTES;) {
    let end = bytes.indexOf(10, start) + 1;
    if (!end) end = bytes.length;
    for (let at = start; at < end; at++) {
      if (bytes[at]! < 0x80) continue;
      const line = bytes.subarray(start, Math.min(end, start + SAMPLE_BYTES - size));
      parts.push(line); size += line.length; cut = start + line.length < end;
      break;
    }
    start = end;
  }
  const result = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { result.set(part, at); at += part.length; }
  return { part: result, cut };
}

/** A file that is mostly well-formed UTF-8 is a damaged UTF-8 file, not one in an older encoding. */
export function looksLikeBrokenUtf8(bytes: Uint8Array): boolean {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return true;
  let formed = 0, all = 0;
  for (let at = 0; at < bytes.length;) {
    const lead = bytes[at]!;
    if (lead < 0x80) { at++; continue; }
    const length = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 1;
    let whole = length > 1;
    for (let next = 1; next < length; next++) whole &&= (bytes[at + next]! & 0xc0) === 0x80;
    const step = whole ? length : 1;
    if (whole) formed += step;
    all += step; at += step;
  }
  return formed > all / 2;
}

/** The encoding a file names itself: XML, HTML, CSS, or a comment in its first two lines. */
function declared(bytes: Uint8Array): string | undefined {
  const head = String.fromCharCode(...bytes.subarray(0, 1024));
  const label = (/^\s*<\?xml[^>]*?\sencoding\s*=\s*["']([\w.:-]+)/.exec(head)
    ?? /^@charset "([\w.:-]+)"/.exec(head)
    ?? /<meta[^>]*?\bcharset\s*=\s*["']?([\w.:-]+)/i.exec(head)
    ?? /^(?:[^\n]*\n)?[ \t\f]*#[^\n]*?coding[:=][ \t]*([\w.-]+)/.exec(head))?.[1];
  if (!label) return undefined;
  try { return new TextDecoder(label).encoding; } catch { return undefined; }
}

/** Reads the whole file, or undefined when it isn't text in this encoding. */
export function decodeStrictly(bytes: Uint8Array, encoding: string): string | undefined {
  try {
    const text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
    return hasUnreadableCharacters(text) ? undefined : text;
  } catch { return undefined; }
}

export interface Candidate extends Reading { encoding: string; text: string }

export function candidates(bytes: Uint8Array): Candidate[] {
  const { part, cut } = sample(bytes), named = declared(bytes), found = new Map<string, Candidate>();
  for (const [encoding, common] of ENCODINGS) {
    let text: string;
    try { text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(part, { stream: cut }); } catch { continue; }
    if (hasUnreadableCharacters(text)) continue;
    const own = named === encoding || named === "gbk" && encoding === "gb18030";
    const reading = /^(?:gb18030|big5|euc-|shift)/.test(encoding) ? readCjk(text, part, encoding) : readLetters(text, encoding);
    const score = reading.score + common + (own ? DECLARED : 0);
    // Encodings that read the file as the same text don't compete.
    const known = found.get(text);
    if (!known || score > known.score && !(known.western && known.encoding === "windows-1252")) found.set(text, { encoding, text, ...reading, score });
  }
  return [...found.values()].sort((a, b) => b.score - a.score);
}

/** The encoding of a file that isn't UTF-8, or undefined when more than one fits or none does. */
export function detectEncoding(bytes: Uint8Array): string | undefined {
  if (looksLikeBrokenUtf8(bytes)) return undefined;
  const all = candidates(bytes), checked = new Map<Candidate, boolean>();
  const fits = (candidate: Candidate) => {
    if (!checked.has(candidate)) checked.set(candidate, decodeStrictly(bytes, candidate.encoding) !== undefined);
    return checked.get(candidate)!;
  };
  const beats = (best: Candidate, margin: (rival: Candidate) => number) =>
    all.every(rival => rival === best || best.score - rival.score >= margin(rival) || !fits(rival));
  // Western text also reads as other Latin text. It counts as Western when every accented letter fits there.
  const western = all.find(candidate => candidate.encoding === "windows-1252" && candidate.western);
  if (western && fits(western) && isText(western) && beats(western, rival => rival.latin ? -WESTERN_LEAD : CERTAIN)) return western.encoding;
  const best = all.find(fits);
  return best && isText(best) && beats(best, () => CERTAIN) ? best.encoding : undefined;
}

/** The likeliest reading can still be no text at all. */
function isText({ odd, characters, score, cjk }: Candidate): boolean {
  if (!cjk) return odd <= characters / 50;
  // Bytes of another language read as characters that exist but are rare.
  const average = score / characters;
  return average > (characters < 12 ? -10 : -8.9) && (odd <= characters / 50 || odd < characters && average > -7.6);
}
