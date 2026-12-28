import { ALPHABETS, FREQUENT, LATIN_LANGUAGES, WESTERN, WRITTEN_IN } from "./text-encoding-languages";

/** The encodings to choose from, with how common each is as a natural logarithm. The last four are rarely written
 * any more. They are here because their text also reads as something else. */
const ENCODINGS: Array<readonly [name: string, common: number]> = [
  ["windows-1252", 0],
  ["windows-1250", -2], ["windows-1251", -2], ["gb18030", -2], ["shift_jis", -2], ["euc-kr", -2], ["big5", -2],
  ["windows-1253", -3], ["windows-1254", -3], ["windows-1255", -3], ["windows-1256", -3], ["windows-1257", -3], ["windows-874", -3],
  ["iso-8859-2", -10], ["iso-8859-7", -10], ["koi8-r", -10], ["euc-jp", -10],
];
/** One reading has to be about a thousand times as likely as every other one. */
const CERTAIN = 7;
/** How far another reading may lead when the Western one fits everywhere. */
const WESTERN_LEAD = 4;
/** What the file says about itself. It decides between readings that fit, never for one that doesn't. */
const DECLARED = 12;
/** Fewer characters outside ASCII than this prove nothing, nor do fewer different ones of another alphabet. */
const HANDFUL = 10, DIFFERENT = 8;
const SAMPLE_BYTES = 4_096;
/** Below this average, letters of another alphabet are misread ones. */
const RARE = -4.2;

const ODD = 6;
const FOREIGN = 14;
const HIRAGANA = /[\u3041-\u309f]/, KATAKANA = /[\u30a0-\u30ff]/, HAN = /\p{Script=Han}/u, HANGUL = /[\uac00-\ud7a3]/;
const CJK_SIGNS = "、。，．！？：；（）「」『』《》【】～・　“”‘’…—·〜ー／％＋－＝";
/** Letters Windows-1252 has where the encodings beside it have other common letters. Alone they prove nothing. */
const NEIGHBOURS = /[šžýþð]/;
/** Quotation marks come in pairs. */
const PARTNERS: Record<string, string> = { "“": "”„", "”": "“„”", "„": "“”", "«": "»", "»": "«", "‘": "’" };

const rankedLetters = new Map(Object.entries(ALPHABETS).map(([name, letters]) => {
  // Letter frequencies fall about as steeply with their rank in every alphabet.
  return [name, new Map([...letters].map((letter, rank) => [letter, Math.log(0.13) - 0.115 * rank]))];
}));
const frequent = Object.fromEntries(Object.entries(FREQUENT).map(([name, letters]) => [name, new Set(letters)])) as Record<keyof typeof FREQUENT, Set<string>>;
/** The first bytes of the common Chinese characters, and the most frequent ones. */
const COMMON_HAN: Record<string, readonly [first: number, last: number, known: Set<string>]> = {
  gb18030: [0xb0, 0xd7, frequent.simplified], big5: [0xa4, 0xc6, frequent.traditional], shift_jis: [0x88, 0x98, frequent.japanese], "euc-jp": [0xb0, 0xcf, frequent.japanese],
};

const isAscii = (character: string) => character < "\u0080";
const lower = (character: string) => character === "İ" ? character : character.toLowerCase();
const isUpper = (character: string) => lower(character) !== character || character === "İ";

interface Reading {
  score: number;
  /** How many characters stand where text doesn't have them. */
  odd: number;
  characters: number;
  /** Every character fits where a Western language uses it. */
  western: boolean;
  /** Every letter outside ASCII is Latin. */
  latin?: boolean;
  cjk?: boolean;
}

/** Characters no text file has, in any encoding this module reads. */
export function hasUnreadableCharacters(text: string): boolean {
  return /[\u0000-\u0006\u000e-\u0019\u001c-\u001f\u007f-\u009f\ue000-\uf8ff\ufdd0-\ufdef\ufffd-\uffff]|[\u{f0000}-\u{10ffff}]/u.test(text);
}

/** Adds how well a word fits each language, and tells whether it fits a Western one. */
function readLatinWord(word: string[], languages: string[], scores: Map<string, number>): boolean {
  const text = ` ${word.map(lower).join("")} `;
  let western = false;
  for (const language of languages) {
    let score = 0, placed = true;
    word.forEach((character, index) => {
      if (isAscii(character)) return;
      const letter = LATIN_LANGUAGES[language]![lower(character)];
      if (letter === undefined) { score -= FOREIGN; placed = false; return; }
      const [percent, place] = typeof letter === "number" ? [letter, undefined] : letter;
      score += Math.log(Math.max(percent, 0.05) / 100);
      if (place && !place.test(text.slice(Math.max(0, index - 2), index + 1) + "_" + text.slice(index + 2, index + 6))) { score -= ODD; placed = false; }
    });
    western ||= placed && WESTERN.includes(language) && !NEIGHBOURS.test(text);
    scores.set(language, (scores.get(language) ?? 0) + score);
  }
  return western;
}

/** Whether a sign stands where text has it, between the words or characters beside it. */
function signFits(sign: string, before: string, after: string, index: number, text: string): boolean {
  const word = (part: string) => /^[\p{L}\p{M}]/u.test(part), digit = (part: string) => /^\d/.test(part), other = (part: string) => !isAscii(part) && !word(part) && part !== "\u00a0";
  const unit = /^[a-z]{1,2}$/i.test(before), partner = () => [...PARTNERS[sign]!].some(mark => text.includes(mark, index + 1) || text.slice(0, index).includes(mark));
  if (sign === "\u00a0") return true;
  if ("€£".includes(sign)) return !word(before) && !word(after) && (digit(before) || digit(after) || !other(before) && !other(after));
  if (other(before) && !"”’»“…".includes(sign) && !"“„«»‘¿¡".includes(before)) return false;
  if ("–—…".includes(sign)) return !word(after);
  if ("·’".includes(sign)) return true;
  if (sign in PARTNERS) return !((word(before) || digit(before)) && (word(after) || digit(after))) && partner();
  if ("¿¡".includes(sign)) return !word(before) && (!word(after) || isUpper(after[0]!) || /[áéíúñ]/.test(text));
  if (sign === "°") return !other(before) && (!word(before) || unit) && (!word(after) || /^[CFK]$/.test(after));
  if ("ªº²³".includes(sign)) return (digit(before) || unit) && !word(after);
  if ("™®".includes(sign)) return !word(after);
  if (sign === "µ") return !word(before) && /^[mslgAVFW]$/.test(after);
  return "©§•±×¼½¾".includes(sign) && !word(before) && !word(after);
}

/** How well a single-byte reading looks like text. */
function readLetters(text: string, encoding: string): Reading {
  const languages = WRITTEN_IN[encoding] ?? ["french"], latin = new Map<string, number>(), others = new Map<string, number>();
  const parts = text.match(/[\p{L}\p{M}]+|[^\p{L}\p{M}]/gu) ?? [];
  let score = 0, odd = 0, count = 0, allLatin = true, western = true, index = 0;
  parts.forEach((part, at) => {
    const before = parts[at - 1] ?? "\n", after = parts[at + 1] ?? "\n", start = index;
    index += part.length;
    const word = [...part], foreign = word.filter(letter => !isAscii(letter));
    if (!foreign.length) return;
    count += foreign.length;
    if (!/^[\p{L}\p{M}]/u.test(part)) {
      const fits = signFits(part, before, after, start, text);
      score -= fits ? 4 : 11;
      if (!fits) { odd++; western = false; }
      return;
    }
    const isLatin = foreign.every(letter => /[\p{Script=Latin}\p{Script=Inherited}]/u.test(letter));
    allLatin &&= isLatin;
    if (isLatin) western = readLatinWord(word, languages, latin) && western;
    else for (const [alphabet, ranks] of rankedLetters) others.set(alphabet, (others.get(alphabet) ?? 0) + foreign.reduce((sum, letter) => sum + (ranks.get(lower(letter)) ?? -FOREIGN), 0));
    if (!isLatin && word.some(letter => /\p{Script=Latin}/u.test(letter))) { score -= FOREIGN * foreign.length; odd += foreign.length; }
    const upper = word.map(isUpper);
    word.forEach((letter, place) => {
      if (place > 0 && upper[place] && !upper[place - 1] && /\p{L}/u.test(word[place - 1]!) && !(isAscii(letter) && isAscii(word[place - 1]!))) { score -= ODD + 2; odd++; western = false; }
      if (!isAscii(letter) && upper[place]) score -= 2;
    });
  });
  for (const scores of [latin, others]) if (scores.size) score += Math.max(...scores.values());
  return { score, odd, characters: count, western: western && allLatin, latin: allLatin };
}

/** How well a reading as Chinese, Japanese or Korean looks like text. */
function readCjk(text: string, bytes: Uint8Array, encoding: string): Reading {
  const japanese = encoding === "shift_jis" || encoding === "euc-jp";
  const [first, last, known] = COMMON_HAN[encoding] ?? [];
  let at = 0, score = 0, count = 0;
  for (const character of text) {
    const lead = bytes[at]!;
    if (lead < 0x80) { at++; continue; }
    const half = encoding === "shift_jis" && lead >= 0xa1 && lead <= 0xdf, four = encoding === "gb18030" && bytes[at + 1]! < 0x40;
    at += half ? 1 : four ? 4 : encoding === "euc-jp" && lead === 0x8f ? 3 : 2;
    count++;
    if (CJK_SIGNS.includes(character)) score -= 4.5;
    else if (HIRAGANA.test(character)) score -= japanese ? 4.3 : FOREIGN;
    else if (KATAKANA.test(character)) score -= japanese ? 5 : FOREIGN;
    else if (HANGUL.test(character)) score -= frequent.korean.has(character) ? 5.3 : 8.7;
    else if (HAN.test(character)) score -= known?.has(character) ? 6.3 : lead >= first! && lead <= last! ? 9.2 : FOREIGN;
    else score -= 10;
  }
  return { score, odd: 0, characters: count, latin: false, cjk: true, western: false };
}

/** The different words with bytes outside ASCII, a line each. No encoding here has a byte below "0" inside a character. */
function words(bytes: Uint8Array): Uint8Array {
  const found = new Map<string, Uint8Array>();
  let size = 0;
  for (let start = 0, first = -1, at = 0; at <= bytes.length; at++) {
    const byte = bytes[at] ?? 0;
    if (byte >= 0x80 && first < 0) first = at;
    if (byte >= 0x30) continue;
    if (first >= 0) {
      const word = bytes.subarray(Math.max(start, first - 32), at), key = word.length > 64 ? `${start}` : String.fromCharCode(...word);
      if (!found.has(key)) { found.set(key, word); size += word.length + 1; }
    }
    start = at + 1; first = -1;
  }
  const all = new Uint8Array(size).fill(10);
  let at = 0;
  for (const word of found.values()) { all.set(word, at); at += word.length + 1; }
  return all;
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
    ?? /<meta[^<>]*?\bcharset\s*=\s*["']?([\w.:-]+)/i.exec(head)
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

export interface Candidate extends Reading { encoding: string; text: string; declared: boolean }

export function candidates(bytes: Uint8Array, all = words(bytes)): Candidate[] {
  const part = all.subarray(0, SAMPLE_BYTES), named = declared(bytes), found = new Map<string, Candidate>();
  for (const [encoding, common] of ENCODINGS) {
    let text: string;
    try { text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(part, { stream: all.length > SAMPLE_BYTES }); } catch { continue; }
    if (hasUnreadableCharacters(text)) continue;
    const own = named === encoding || named === "gbk" && encoding === "gb18030";
    const reading = /^(?:gb18030|big5|euc-|shift)/.test(encoding) ? readCjk(text, part, encoding) : readLetters(text, encoding);
    const score = reading.score + (own ? DECLARED : common);
    // Encodings that read the file as the same text don't compete.
    const known = found.get(text);
    if (!known || own || score > known.score && !(known.western && known.encoding === "windows-1252")) found.set(text, { encoding, text, declared: own, ...reading, score });
  }
  return [...found.values()].sort((a, b) => b.score - a.score);
}

/** The encoding of a file that isn't UTF-8, or undefined when more than one fits or none does. */
export function detectEncoding(bytes: Uint8Array): string | undefined {
  if (looksLikeBrokenUtf8(bytes)) return undefined;
  const letters = words(bytes), all = candidates(bytes, letters), fits = ({ encoding }: Candidate) => decodeStrictly(bytes, encoding) !== undefined, best = all.find(fits);
  if (!best) return undefined;
  // Western text also reads as other text. It counts as Western when every character of the file fits there.
  const western = all.find(candidate => candidate.encoding === "windows-1252" && candidate.western);
  if (western && !best.declared && best.score - western.score <= WESTERN_LEAD && fits(western)
    && readLetters(new TextDecoder("windows-1252").decode(letters), "windows-1252").western) return western.encoding;
  const few = best.characters < HANDFUL || !best.latin && new Set([...best.text].filter(character => !isAscii(character))).size < DIFFERENT;
  if (!isText(best) || few && !best.declared) return undefined;
  return all.some(rival => rival !== best && best.score - rival.score < CERTAIN && fits(rival)) ? undefined : best.encoding;
}

/** The likeliest reading can still be no text at all: bytes of another encoding read as characters that exist but are rare. */
function isText({ odd, characters, score, latin, cjk }: Candidate): boolean {
  const average = score / characters;
  if (!cjk) return odd <= characters / 50 && (latin || average > RARE);
  return average > -8.9;
}
