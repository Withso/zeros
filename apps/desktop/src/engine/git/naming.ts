// Workspace + branch naming.
//
//   1. workspaceId — short hex + kebab slug (`ws_8f3a2c-add-canvas-zoom`).
//      Short hex gives a stable DB key; the kebab slug makes the folder
//      legible in `pwd`/`ls`. Pure UUIDs are hostile in shells; pure names
//      collide. When no prompt hint is supplied, we fall back to a colour
//      name (`ws_8f3a2c-cream`) — see COLOURS dictionary below.
//
//   2. branch name — the workspace's number (`zeros/w-310`) since
//      workspaces are numbered (migration 46); pickFreeWorkspaceNumberName.
//      Before that, and still for a row without a number, a colour with no
//      random tail (`zeros/Cream`). Adopted
//      2026-07-29, replacing `zeros/<flower>-<4 hex>`. The hex tail existed
//      only to make collisions improbable; it made every workspace read as
//      `digitalis-02d3`. Uniqueness is now *allocated* rather than gambled
//      on: pickFreeColourName() is handed the set of names already used in
//      THIS repo and returns one that isn't. See allocation notes there.
//
//      Losing the tail means the name is no longer self-uniquifying, so the
//      DB carries a UNIQUE index on (repo_slug, branch) (migration 24) and
//      every caller retries on violation. Do not reintroduce a caller that
//      generates a name without consulting the used-set.
//
//      The agent / the renderer may later replace this auto name via
//      `workspace_propose_branch_name` (see rename-hook.ts).

import { randomBytes } from "node:crypto";
import { workspaceNumberLabel } from "@zeros/protocol/local-orchestration";

/** 350 single-word colour names, drawn from historic pigments and dyes,
 *  heraldic tinctures, traditional Japanese/Chinese colours, minerals, and a
 *  few modern paint coinages.
 *
 *  Invariants (enforced by naming.test.ts, and relied on elsewhere):
 *    - One capitalized word, 3-13 letters, `/^[A-Z][a-z]{2,15}$/`. No spaces
 *      or hyphens: the name becomes a branch AND a directory, and single
 *      words survive shell completion.
 *    - Unique under case folding. macOS filesystems are case-insensitive and
 *      git stores loose refs as files, so "Cream" and "cream" would collide
 *      on disk even though git treats them as distinct refs.
 *    - None collide with RESERVED_BRANCHES, case-insensitively.
 *  Sorted alphabetically for ease of editing. */
// The dense grid is deliberate: 350 names one-per-line is 350 lines of noise,
// and packing them lets you scan the alphabet visually when checking whether a
// name is already present. The directive must stay the LAST comment line before
// the declaration or prettier ignores it.
// prettier-ignore
const COLOURS = [
  "Absinthe", "Alabaster", "Alizarin", "Alloy", "Amaranth", "Amazonite",
  "Amber", "Amethyst", "Anthracite", "Apricot", "Aquamarine", "Argent",
  "Artichoke", "Asagi", "Ash", "Asparagus", "Aubergine", "Auburn",
  "Aureolin", "Australien", "Avocado", "Azure", "Battleship", "Beaver",
  "Beryl", "Bice", "Bisque", "Bistre", "Bittersweet", "Bitumen", "Blush",
  "Bole", "Bondi", "Bone", "Bottle", "Bronze", "Buff", "Burgundy",
  "Byzantine", "Byzantium", "Cadet", "Cadmium", "Cambridge", "Cameo",
  "Canary", "Capri", "Cardinal", "Carmine", "Carnation", "Carnelian",
  "Carolina", "Carrot", "Celadon", "Celadonite", "Celeste", "Cerise",
  "Cerulean", "Chalk", "Chamoisee", "Charcoal", "Charm", "Chartreuse",
  "Chestnut", "Chocolate", "Chrome", "Cinereous", "Cinnabar", "Cinnamon",
  "Citrine", "Citron", "Claret", "Cobalt", "Cochineal", "Coffee",
  "Copper", "Coquelicot", "Coral", "Coralline", "Corbeau", "Cordovan",
  "Cornflower", "Cramoisy", "Cream", "Crimson", "Cyanine", "Cyclamen",
  "Davy", "Delft", "Denim", "Drab", "Dun", "Ebony", "Eburnean", "Ecru",
  "Eggshell", "Egyptian", "Eigengrau", "Elephant", "Emerald", "Eminence",
  "Fallow", "Falu", "Fandango", "Fawn", "Feldgrau", "Fern",
  "Feuillemorte", "Filemot", "Flame", "Flamingo", "Flax", "Folly",
  "Forest", "Frostbite", "Fuchsine", "Fulvous", "Fuscous", "Gainsboro",
  "Gamboge", "Garnet", "Gentian", "Ginger", "Gingerline", "Glaucous",
  "Gofun", "Goldenrod", "Graphite", "Grenadine", "Gridelin", "Gunmetal",
  "Harlequin", "Heliotrope", "Hooker", "Humorous", "Hunter", "Icterine",
  "Imperial", "Impulsive", "Incarnadine", "Indanthrone", "Independence",
  "Indigo", "Iris", "Isabelline", "Ivory", "Jade", "Jaffa", "Jasmine",
  "Jasper", "Jet", "Jonquil", "Kachi", "Kariyasu", "Kelly", "Kermes",
  "Khaki", "Kihada", "Kingfisher", "Kohaku", "Kurotsurubami", "Lapis",
  "Laurel", "Lemon", "Liberty", "Licorice", "Lilac", "Linen", "Liver",
  "Loden", "Lust", "Madder", "Magnolia", "Maize", "Majorelle",
  "Malachite", "Mandarin", "Mantis", "Marengo", "Marigold", "Massicot",
  "Matcha", "Mauve", "Mauveine", "Maya", "Mikado", "Minium", "Mizu",
  "Mizuasagi", "Moegi", "Mole", "Momo", "Moonstone", "Mountbatten",
  "Mulberry", "Mummy", "Murrey", "Mustard", "Myrtle", "Mystic", "Nacarat",
  "Nadeshiko", "Naples", "Nattier", "Nero", "Nickel", "Obsidian", "Ochre",
  "Olive", "Olivine", "Onyx", "Opal", "Orchid", "Orpiment", "Otter",
  "Outerspace", "Oxblood", "Oxford", "Palatinate", "Parchment", "Payne",
  "Peachblow", "Peacock", "Pearl", "Periwinkle", "Perse", "Persian",
  "Persimmon", "Pervenche", "Pewter", "Phlox", "Piggy", "Pistachio",
  "Platinum", "Plum", "Ponceau", "Popinjay", "Poppy", "Powder",
  "Primrose", "Princeton", "Prussian", "Puce", "Pumpkin", "Purpureus",
  "Qinglian", "Quartz", "Quinacridone", "Raisin", "Razzmatazz", "Realgar",
  "Redwood", "Reseda", "Rhodamine", "Rose", "Rosewood", "Rubine", "Ruby",
  "Ruddle", "Rufous", "Ruri", "Rurikon", "Russet", "Russian", "Rust",
  "Sable", "Saffron", "Sakura", "Salmon", "Sanguine", "Sap", "Sapphire",
  "Sapphirine", "Sarcoline", "Scarlet", "Seal", "Seasalt", "Seiji",
  "Sepia", "Shamrock", "Shinbashi", "Shocking", "Sienna", "Silver",
  "Sinopia", "Sinople", "Skobeloff", "Slate", "Smalt", "Smaragdine",
  "Smoke", "Snow", "Snugglepuss", "Solferino", "Soot", "Sorairo", "Steel",
  "Straw", "Sulfur", "Sumi", "Tangelo", "Tangerine", "Taupe", "Tawny",
  "Tekhelet", "Thistle", "Thulian", "Tianqing", "Tiffany", "Timberwolf",
  "Titanium", "Titian", "Tokiwa", "Trout", "Turquoise", "Tuscan",
  "Tyrian", "Ube", "Uguisu", "Ultramarine", "Umber", "Vandyke",
  "Vantablack", "Vegas", "Vellum", "Verdigris", "Verditer", "Vermilion",
  "Veronica", "Viridian", "Walnut", "Wasabi", "Watchet", "Watermelon",
  "Wedgwood", "Weld", "Wenge", "Wheat", "Wine", "Wisteria", "Xanadu",
  "Xanthic", "Xanthous", "Yale", "Yamabuki", "Yinmn", "Zaffre",
  "Zibeline", "Zinc", "Zinnwaldite", "Zomp",
];

const SLUG_CLEAN_RE = /[^a-z0-9]+/g;
const SLUG_EDGE_RE = /^-+|-+$/g;
/** Generate a short workspace id like "ws_8f3a2c-add-canvas-zoom". The
 *  hex is the stable identity. The slug is a hint — if `hint` is empty
 *  or all non-alphanumeric, we fall back to a short adj-noun pair. */
export function generateWorkspaceId(hint?: string): string {
  const hex = randomBytes(3).toString("hex"); // 6 chars
  const slug = slugifyHint(hint);
  return `ws_${hex}-${slug}`;
}

function slugifyHint(hint: string | undefined): string {
  const raw = (hint ?? "").toLowerCase();
  const cleaned = raw
    .replace(SLUG_CLEAN_RE, "-")
    .replace(SLUG_EDGE_RE, "")
    .slice(0, 40);
  if (cleaned.length >= 3) return cleaned;
  // Fall back to a colour so the folder name never looks like
  // "ws_8f3a2c-" with a trailing dash from an empty slug. Lowercased: the
  // workspace id is a shell path component, not a display name.
  return randomColour().toLowerCase();
}

/** Same crypto-backed picker the branch allocator uses (randomIndex below).
 *  Not Math.random: this value is a component of the workspace ID, and that ID
 *  is what setupSessionId builds a PTY session identifier out of — so it is a
 *  name other parts of the engine treat as unguessable, not just cosmetic. */
function randomColour(): string {
  return COLOURS[randomIndex(COLOURS.length)];
}

// The branch-name RULES (prefix grammar, join, display-name boundary) live in
// branch-naming.ts — a node-free module the renderer imports too, so the two
// processes cannot drift. Re-exported here so engine call sites keep importing
// from `./naming`.
export {
  BRANCH_PREFIX,
  DEFAULT_BRANCH_PREFIX,
  allocatedNameSuffix,
  branchDisplayName,
  branchPrefixFor,
  deriveBranchNameFromPrompt,
  isValidBranchName,
  joinBranchPrefix,
  normalizeBranchPrefix,
} from "./branch-naming";

/** A numbered workspace's own branch and folder name: `w-310`. */
export function workspaceNumberName(number: number): string {
  return workspaceNumberLabel(number);
}

/** How many `w-<n>-<k>` variants to try before giving up on a number. */
const MAX_NUMBER_NAME_VARIANTS = 99;

/** The name a numbered workspace's branch takes in this repo: `w-<n>`, or
 *  `w-<n>-2`, `w-<n>-3`… when that name is already a branch, a folder or a
 *  row here (another owner's `w-<n>`, a user's own branch, a leftover folder,
 *  or this workspace's earlier branch after Continue on a new branch).
 *  `ending` follows the number: `w-<n>-<ending>`.
 *
 *  `usedNames` is the same lowercased used-set the colour allocator reads
 *  (collectUsedWorkspaceNames). Returns null only when every variant is taken;
 *  callers surface that as a retryable error. Like pickFreeColourName this is
 *  a pure snapshot: the UNIQUE (repo_slug, lower(branch)) index still decides
 *  a race. */
export function pickFreeWorkspaceNumberName(
  number: number,
  usedNames: Iterable<string>,
  ending?: string,
): string | null {
  const used = new Set<string>();
  for (const n of usedNames) used.add(n.toLowerCase());
  const base = workspaceNumberName(number) + (ending ? `-${ending}` : "");
  if (!used.has(base.toLowerCase())) return base;
  for (let variant = 2; variant <= MAX_NUMBER_NAME_VARIANTS; variant++) {
    const candidate = `${base}-${variant}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return null;
}

/** How many `-vN` rounds to try once all 350 base colours are taken. Each
 *  round is another full 350 names, so this ceiling is 35,350 workspaces in
 *  ONE repo — far past the point where a human would still be using it. */
const MAX_SUFFIX_ROUNDS = 100;

/** Pick a colour name not already used in this repo.
 *
 *  `usedNames` must be every name already claimed in the target repo, from
 *  ALL THREE authorities — DB rows (including archived ones; an archived
 *  "Cream" still owns the name), git refs under `zeros/`, and directory
 *  entries in the repo's workspace folder. Callers gather it in bulk; see
 *  collectUsedWorkspaceNames in worktree.ts. Names are compared
 *  case-insensitively, so pass whatever casing you have.
 *
 *  Allocation order, and why:
 *    1. A never-used colour, chosen at RANDOM from the free set. Random,
 *       not first-free, so successive workspaces don't march alphabetically
 *       ("Absinthe", "Alabaster", "Alizarin", …) — that reads like a counter
 *       and makes two workspaces easy to mix up.
 *    2. Only when all 350 are gone: `<Colour>-v1`, again from the free set,
 *       then `-v2`, and so on. Suffixing is a last resort — the whole point
 *       is that a workspace is called "Cream", not "Cream-v3". Sweeping N
 *       across the WHOLE dictionary before incrementing keeps suffixes as
 *       low and as evenly spread as possible.
 *
 *  Returns null only if the caller's repo somehow holds every name through
 *  MAX_SUFFIX_ROUNDS; callers surface that as a retryable error.
 *
 *  NOTE: this is a pure function over a snapshot. It cannot prevent two
 *  concurrent creates from being handed the same free set and picking the
 *  same name — that's what the UNIQUE index on (repo_slug, branch) is for.
 *  Callers MUST retry on constraint violation rather than trusting this. */
export function pickFreeColourName(usedNames: Iterable<string>): string | null {
  const used = new Set<string>();
  for (const n of usedNames) used.add(n.toLowerCase());
  const free = COLOURS.filter((c) => !used.has(c.toLowerCase()));
  if (free.length > 0) return free[randomIndex(free.length)];
  for (let round = 1; round <= MAX_SUFFIX_ROUNDS; round++) {
    const candidates = COLOURS.map((c) => `${c}-v${round}`).filter(
      (c) => !used.has(c.toLowerCase()),
    );
    if (candidates.length > 0)
      return candidates[randomIndex(candidates.length)];
  }
  return null;
}

/** Unbiased index in [0, n). Crypto-backed on two grounds: rejection sampling
 *  gives a genuinely uniform pick (the modulo of a 32-bit draw does not), and
 *  one caller — randomColour, via generateWorkspaceId — feeds a workspace ID
 *  that setupSessionId turns into a session identifier. Branch selection alone
 *  would not need it; that path does. */
function randomIndex(n: number): number {
  const limit = Math.floor(0x100000000 / n) * n;
  for (;;) {
    const v = randomBytes(4).readUInt32BE(0);
    if (v < limit) return v % n;
  }
}

/** Test seam — exposes the underlying dictionary so test assertions
 *  can verify the allocator only picks from approved names. Production
 *  callers should never need this. */
export function colourDictionary(): readonly string[] {
  return COLOURS;
}
