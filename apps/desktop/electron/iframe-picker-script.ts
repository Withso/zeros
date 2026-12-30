// ──────────────────────────────────────────────────────────
// Iframe picker script — Annotate mode element picker
// ──────────────────────────────────────────────────────────
//
// It runs inside the Browser iframe's MAIN WORLD — same JS context as the
// page, so React fibers / Vue instances / styled-component class names are
// all visible directly (no main-world re-inject hop).
//
// Injection: main process calls `WebFrameMain.executeJavaScript`
// with this script. Cross-origin iframes are fine — the call is
// a privileged Electron API that bypasses the same-origin policy.
//
// Communication (both directions work cross-origin):
//   - parent → picker:  iframe.contentWindow.postMessage({type, ...}, "*")
//   - picker → parent:  window.parent.postMessage({type, ...}, "*")
//
// Picker → parent, all typed "zeros:picker:<op>":
//   ready, exited, toggle-request, fork-result      (unchanged)
//   single-selected {payload}       plain click, ⌥ click or ↵ on the hover
//   batch-selected {elements, click, page} Shift released after ⇧ adds/drops; the
//                                   whole ordered pick list
//   picks-changed {picks, reason, active, page}
//                                   every pick-list change the page makes
//                                   itself (coalesced); each pick carries
//                                   colorIndex (0-7), text, missing and mark, the
//                                   number that stays its own; page: the address
//                                   that this is about, here and in every other
//   space-held {held}               Space pauses / resumes picking
//   pin-hover {id|null, rect?}, pin-click {id, rect?}  rect: the pin's
//                                   viewport box
//   pins-status {pins: [{id, found, places}], page} when a pin's elements appear, go
//                                   or stand elsewhere; places: a selector for
//                                   each of its targets, or null; page: the
//                                   address that this is about
//   region-drag {phase: "move"|"end"|"cancel", rect, scroll}
//                                   a press dragged 8px or more: the region
//                                   box in viewport px, clamped to the
//                                   viewport, and the page scroll then
//   page-scroll {x, y}              the page's scroll, when it changes
//   capture-ready {requestId, elements}
//                                   overlays hidden for a region screenshot;
//                                   the elements under that region
//   regions-escape                  Escape with regions on the page
//   region-key {key: "pen"|"ellipse"|"rect"|"arrow"|"undo"}
//                                   P O R A or ⌘Z while regions are drawn
//   stood {still, scroll, marks: [{box, look, text}]}
//                                   the answer to stand, once drawn: every box, name and
//                                   pin in sight, in viewport px, and its CSS
//   While a bare picture shows, every message names it in still: the rects are those on it.
// Parent → picker:
//   activate {dragSize?}, deactivate, clear-selections, remove-selection-at {index},
//   flush-batch, fork-request        (unchanged; removals are not echoed)
//                                   dragSize: the page lies over the parent, so a
//                                   drag's box is painted here, its size in this CSS
//   rest {on}                       nobody sees the page: no more look at it every so often.
//                                   What changes in it is still told, and the picks
//                                   once more when it is seen again
//   stand {still, bare}             a picture numbered still is about to be taken, to show in this
//                                   page's place; bare: without the marks, which the answer tells.
//                                   0: the page itself shows again
//   stand-kept {still}              the parent has it
//   press-at {x, y, shift, alt, still}  a click on that picture: picks what stood there on it
//   set-picks {picks}               the parent's picks from before this page
//                                   loaded again or went on; answered by picks-changed
//   move-pick {direction: "up"|"down", add, index?}
//   space-hold {held}               Space forwarded from the app chrome
//   toggle-keys {keys}              the person's own keys for toggle-request
//   light-pick {index|null}         stronger fill while its pill is hovered
//   set-pins {pins: [{id, number, targets: [{selector, tag, text}], rect?}]}
//                                   rect is in page document CSS px
//   highlight-pin {id|null}
//   set-regions {live, colors}      how many regions the parent draws on
//                                   this page, and the colours its note's
//                                   regions take (picks skip them)
//   capture-prepare {requestId, rect, still?}, capture-done {requestId}
//                                   still: the region is cut from that picture
//
// Idempotency: the IIFE checks for a sentinel on `window` and
// no-ops if a previous activation is already mounted. This makes
// repeat install calls safe (e.g., the user toggles Annotate
// twice).
//
// Arbitrary websites: the picker is injected into every http(s) Browser
// page, so it must not disturb the page. Its only page-visible global is the
// non-enumerable sentinel; overlays live in a closed shadow root on a single
// host element whose styles are reset with `all: initial`; and every style is
// written through CSSOM, which a strict `style-src` CSP does not block (style
// attributes would be). executeJavaScript itself is not subject to the page's
// `script-src`. The page shares this world and can read or forge anything
// here, so the parent treats every message as untrusted input.
//
// IMPORTANT: this is a STRING. Don't refactor inside via
// template-literal interpolation (`${x}`) — write plain strings
// with `+` concat. The only outer interpolations are the message
// prefix and the shared pick colours, which keep the rest literal.

import { ANNOTATE_PICK_COLORS } from "../shared/annotate-colors";

const MSG_PREFIX = "zeros:picker:";

export const PICKER_SCRIPT = `
(function() {
  var MSG_PREFIX = ${JSON.stringify(MSG_PREFIX)};
  var PICK_COLORS = ${JSON.stringify(ANNOTATE_PICK_COLORS)};
  var SENTINEL = "__zerosPickerInstalled__";
  var PICKER_VERSION = 24;
  // Upgrade path: tear down older picker installs so fork handlers
  // stay in sync after hot reload / electron restart without
  // requiring a full page navigation. The page can define or replace the
  // sentinel, so every read is guarded; a hostile value only disables the
  // picker on that page.
  var existing = null;
  try {
    if (Object.prototype.hasOwnProperty.call(window, SENTINEL)) existing = window[SENTINEL];
  } catch (e) { existing = null; }
  if (existing && typeof existing === "object") {
    var existingVersion = 0;
    try { existingVersion = Number(existing.version) || 0; } catch (e) { existingVersion = 0; }
    if (existingVersion >= PICKER_VERSION) {
      try { existing.refreshParent(); } catch (e) { /* */ }
      return;
    }
    try {
      if (typeof existing.destroy === "function") existing.destroy();
    } catch (e) { /* */ }
  }

  // ── State ───────────────────────────────────────────────
  var active = false;
  // Space held: the page takes clicks, scroll and keys; picking pauses.
  var spaceHeld = false;
  // Ordered picks. The order is the parent's selectedElements order, so
  // remove-selection-at and fork indices address the same pick. Each pick is
  // { el, click, colorIndex, mark, payload, selector, tag, text, around, version, missing, lastTry, misses, box }.
  var picks = [];
  // Each pick gets the next number and keeps it. By the clock, so that the picker of a later document never gives one again.
  var lastMark = Date.now();
  // The pick ↑/↓ act on: the last one added or moved.
  var activePick = -1;
  var litPick = -1;
  var hoverEl = null;
  // ↑/↓ moved the hover: a click or ↵ picks the hovered element until the
  // pointer really moves.
  var hoverFromKeys = false;
  var hoverFrame = null;
  var pointerStart = null;
  var lastMousePos = { x: 0, y: 0 };
  // A ⇧ add/drop the legacy batch-selected message still owes the parent.
  var shiftDirty = false;
  var pins = [];
  var pinHighlightId = null;
  var lastPinStatus = "";
  var MAX_PICKS = 200;
  // Under this many px between press and release, a drag counts as a click.
  var DRAG_THRESHOLD = 8;
  // A drag at or past the threshold draws a region (the parent captures it);
  // { x0, y0, x1, y1 } in viewport px while the press lasts.
  var regionDrag = null;
  var regionDragPostQueued = false;
  // How the parent paints a drag's size, where the page lies over the parent
  // and so has to paint the drag's box itself.
  var dragSizeLook = null;
  var dragBox = null;
  // Regions the parent draws on this page, and the colours its note's regions
  // use, so a new pick takes another colour.
  var regionsLive = 0;
  var regionColors = [];
  var REGION_COLORS_MAX = 50;
  // Elements reported under a region: the outermost ones inside it.
  var REGION_ELEMENTS_MAX = 12;
  var REGION_SCAN_MAX = 20000;
  // Overlays stay hidden this long at most when the parent never says the
  // region screenshot is done.
  var CAPTURE_HIDE_MAX_MS = 1500;
  var captureHideTimer = null;
  var captureRequestId = "";
  var lastScrollX = NaN;
  var lastScrollY = NaN;
  // Gone elements are looked up again at most this often.
  var RESOLVE_RETRY_MS = 500;
  // A target that stays gone is looked up less and less often, up to this.
  var RESOLVE_RETRY_MAX_MS = 8000;
  var TEXT_SCAN_MAX = 2000;
  // Text comparisons shared by every pick and pin per retry window, so many
  // gone targets on a large page cannot stall it.
  var TEXT_SCAN_BUDGET = 2000;
  var FINGERPRINT_MAX = 120;
  var AROUND_MAX = 512;
  // A form's fields can stand in for its own properties, so a walk up may never end.
  var BOXES_MAX = 64;
  var SUM_NODES_MAX = 20000;
  var SHAPE_NODES_MAX = 200;
  // "Waiting for delivery" has 18, and may be said of another row tomorrow.
  var NAMING_LETTERS = 24;
  var FRAME_SHIELD_MAX = 32;
  var PIN_MAX = 200;
  var PIN_TARGET_MAX = 50;
  var PICKS_POST_MS = 60;
  var FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';
  var SKIP_CHILD_TAGS = {
    script: true, style: true, link: true, meta: true, template: true,
    noscript: true, head: true, title: true, base: true
  };
  var NON_TEXT_INPUTS = {
    button: true, checkbox: true, radio: true, submit: true, reset: true,
    file: true, range: true, color: true, image: true, hidden: true
  };

  // ── Overlay paint ───────────────────────────────────────
  // position:absolute in DOCUMENT coords — \`fixed\` breaks on
  // pages with transformed ancestors. Document coords keep overlays glued
  // to their element across page scroll; render() re-measures on nested
  // scroll, resize and DOM changes.

  // CSSOM writes are not governed by a page's style-src CSP; style attributes are.
  function applyStyles(el, styles) {
    for (var name in styles) {
      if (Object.prototype.hasOwnProperty.call(styles, name)) {
        el.style.setProperty(name, styles[name], "important");
      }
    }
  }

  // One host element at the document root, absolutely positioned at the
  // document origin so children use document coordinates. Its closed shadow
  // root keeps page CSS out, and \`all: initial\` stops inherited page styles.
  var HOST_TAG = "zeros-design-mode";
  var hostEl = null;
  var hostRoot = null;
  // A page that removes unknown nodes would otherwise trade removals with
  // the re-render its own mutation triggers, every frame.
  var REATTACH_MAX = 10;
  var reattachTimes = [];
  var HOST_PRESS_EVENTS = [
    "pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu"
  ];
  function stopAtHost(e) {
    e.stopPropagation();
  }
  function ensureRoot() {
    var docEl = document.documentElement;
    if (!docEl) return null;
    try {
      if (!hostEl) {
        var host = document.createElement(HOST_TAG);
        host.setAttribute("data-zeros", "");
        host.setAttribute("aria-hidden", "true");
        applyStyles(host, {
          "all": "initial",
          "display": "block",
          "position": "absolute",
          "top": "0",
          "left": "0",
          "width": "0",
          "height": "0",
          "overflow": "visible",
          "z-index": "2147483647",
          "pointer-events": "none"
        });
        hostRoot = host.attachShadow({ mode: "closed" });
        // Presses on pins and frame shields are Zeros' own: the page's
        // document and window listeners ("click outside" closers among them)
        // must not see them, or a menu opened with Space would close.
        for (var h = 0; h < HOST_PRESS_EVENTS.length; h++) {
          host.addEventListener(HOST_PRESS_EVENTS[h], stopAtHost);
        }
        hostEl = host;
      }
      if (hostEl.parentNode !== docEl) {
        var now = Date.now();
        reattachTimes = reattachTimes.filter(function(t) { return now - t < 1000; });
        if (reattachTimes.length >= REATTACH_MAX) return null;
        reattachTimes.push(now);
        docEl.appendChild(hostEl);
      }
      return hostRoot;
    } catch (e) {
      return null;
    }
  }

  function removeRoot() {
    try {
      if (hostEl && hostEl.parentNode) hostEl.parentNode.removeChild(hostEl);
      if (hostRoot) {
        while (hostRoot.firstChild) hostRoot.removeChild(hostRoot.firstChild);
      }
    } catch (e) { /* */ }
  }

  function tint(hex, alpha) {
    var n = parseInt(hex.slice(1), 16);
    return "rgba(" + ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + alpha + ")";
  }

  function pickColor(index) {
    var count = PICK_COLORS.length;
    return PICK_COLORS[((index % count) + count) % count];
  }

  function ownLayer(el) {
    return Boolean(el && hostRoot && el.parentNode === hostRoot);
  }

  function makeLayer(styles) {
    var root = ensureRoot();
    if (!root) return null;
    var el = document.createElement("div");
    applyStyles(el, {
      "position": "absolute",
      "pointer-events": "none",
      "box-sizing": "border-box",
      "margin": "0",
      "display": "none"
    });
    applyStyles(el, styles);
    root.appendChild(el);
    return el;
  }

  function removeLayer(el) {
    try { if (el && el.parentNode) el.parentNode.removeChild(el); } catch (e) { /* */ }
  }

  function hideLayer(el) {
    if (el) el.style.setProperty("display", "none", "important");
  }

  // Place a layer over a viewport rect, grown by \`grow\` px on every side.
  function placeLayer(el, r, grow) {
    applyStyles(el, {
      "display": "block",
      "left": (r.left + window.scrollX - grow) + "px",
      "top": (r.top + window.scrollY - grow) + "px",
      "width": (r.width + grow * 2) + "px",
      "height": (r.height + grow * 2) + "px"
    });
  }

  // Null for detached or display:none elements.
  function visibleRect(el) {
    try {
      if (!el || !el.isConnected || el.getClientRects().length === 0) return null;
      return el.getBoundingClientRect();
    } catch (e) {
      return null;
    }
  }

  function stylePick(p, lit) {
    var c = pickColor(p.colorIndex);
    applyStyles(p.box, {
      "z-index": "2",
      "border": (lit ? "3px" : "2px") + " solid " + c,
      "border-radius": "0",
      "background": tint(c, lit ? 0.24 : 0.14)
    });
  }

  var hoverBox = null;
  var hoverTab = null;
  function ensureHoverLayers() {
    if (!ownLayer(hoverBox)) {
      hoverBox = makeLayer({
        "z-index": "4",
        "border": "1.5px solid " + PICK_COLORS[0],
        "border-radius": "0",
        "background": tint(PICK_COLORS[0], 0.1)
      });
    }
    if (!ownLayer(hoverTab)) {
      hoverTab = makeLayer({
        "z-index": "5",
        "height": "18px",
        "max-width": "320px",
        "padding": "0 6px",
        "border-radius": "0",
        "background": PICK_COLORS[0],
        "color": "#fff",
        "font": "500 11.5px/18px " + FONT,
        "white-space": "nowrap",
        "overflow": "hidden",
        "text-overflow": "ellipsis"
      });
    }
  }

  function hideHover() {
    hideLayer(hoverBox);
    hideLayer(hoverTab);
  }

  // The name tab sits on the hover border's top-left edge; with no room
  // above the element it moves inside, and it never leaves the viewport.
  function placeHoverTab(label, r) {
    if (!hoverTab) return;
    if (hoverTab.textContent !== label) hoverTab.textContent = label;
    var top = r.top - 3 - 18;
    if (top < 0) top = Math.max(0, r.top - 3);
    var left = Math.max(0, r.left - 3);
    applyStyles(hoverTab, {
      "display": "block",
      "left": (left + window.scrollX) + "px",
      "top": (top + window.scrollY) + "px"
    });
    var width = hoverTab.offsetWidth || 0;
    var viewportWidth = document.documentElement ? document.documentElement.clientWidth : 0;
    if (viewportWidth > 0 && left + width > viewportWidth) {
      left = Math.max(0, viewportWidth - width);
      hoverTab.style.setProperty("left", (left + window.scrollX) + "px", "important");
    }
  }

  // ── Targeting (shadow-DOM piercing) ─────────────────────
  function targetFromEvent(e) {
    var path = e.composedPath();
    for (var i = 0; i < path.length; i++) {
      // Events inside the closed overlay root retarget to its host.
      if (path[i] === hostEl) return null;
      if (path[i] instanceof Element) return path[i];
    }
    return null;
  }

  function isOwnNode(el) {
    return Boolean(hostEl && el && (el === hostEl || hostEl.contains(el)));
  }

  function parentOf(el) {
    if (el.parentElement) return el.parentElement;
    var parent = el.parentNode;
    // Out of a shadow tree to its host.
    return parent && parent.nodeType === 11 && parent.host ? parent.host : null;
  }

  function insideShadowTree(el) {
    try {
      var root = el.getRootNode ? el.getRootNode() : document;
      return root !== document && root.nodeType === 11;
    } catch (e) {
      return false;
    }
  }

  function hasBox(el) {
    try { return el.getClientRects().length > 0; } catch (e) { return false; }
  }

  function firstBoxedChild(el, depth) {
    var kids = el.shadowRoot && el.shadowRoot.children.length > 0
      ? el.shadowRoot.children
      : el.children;
    for (var i = 0; i < kids.length; i++) {
      var child = kids[i];
      if (isOwnNode(child)) continue;
      if (SKIP_CHILD_TAGS[child.tagName.toLowerCase()]) continue;
      if (hasBox(child)) return child;
      // display:contents wrappers have no box of their own.
      if (depth < 4) {
        var nested = firstBoxedChild(child, depth + 1);
        if (nested) return nested;
      }
    }
    return null;
  }

  // ↑: nearest ancestor with a box, stopping below <html> (the body is the
  // page root). ↓: first child with a box. Null means nothing to move to.
  function relatedElement(el, direction) {
    if (!el || !el.isConnected) return null;
    if (direction === "down") return firstBoxedChild(el, 0);
    var cur = el;
    for (var guard = 0; guard < 1000; guard++) {
      cur = parentOf(cur);
      if (!cur || cur === document.documentElement || isOwnNode(cur)) return null;
      if (hasBox(cur)) return cur;
    }
    return null;
  }

  function pickLabel(el) {
    var tag = el.tagName.toLowerCase();
    var cls = el.classList && el.classList.length > 0 ? el.classList[0] : "";
    var label = cls ? tag + " ." + cls : tag;
    return label.length > 48 ? label.slice(0, 47) + "\\u2026" : label;
  }

  function frameLabel(frame) {
    var crossOrigin = true;
    try { crossOrigin = !frame.contentDocument; } catch (e) { crossOrigin = true; }
    return crossOrigin ? "Can't pick inside another site" : "Can't pick inside a frame";
  }

  // Script, style and template text is not what the page shows, and inline
  // scripts often carry state or tokens that must not leave the page.
  var visibleTextFilter = {
    acceptNode: function(node) {
      var parent = node.parentNode;
      var tag = parent && parent.nodeType === 1 ? parent.tagName.toLowerCase() : "";
      return SKIP_CHILD_TAGS[tag] ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    }
  };

  // Whitespace-collapsed leading text, read from at most a few text nodes so a
  // large container costs no more than a small one.
  function textFingerprint(el) {
    try {
      var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, visibleTextFilter);
      var out = "";
      var node;
      var nodes = 0;
      while (out.length < FINGERPRINT_MAX * 2 && nodes < 64 && (node = walker.nextNode())) {
        out += " " + (node.nodeValue || "");
        nodes += 1;
      }
      // The parent keeps no control characters, and the words must still match when they come back.
      return out.replace(/[\\s\\u0000-\\u001f\\u007f]+/g, " ").trim().slice(0, FINGERPRINT_MAX);
    } catch (e) {
      return "";
    }
  }

  var scanWindowStart = 0;
  var scanLeft = TEXT_SCAN_BUDGET;
  function takeTextScan() {
    var now = Date.now();
    if (now - scanWindowStart >= RESOLVE_RETRY_MS) {
      scanWindowStart = now;
      scanLeft = TEXT_SCAN_BUDGET;
    }
    if (scanLeft <= 0) return false;
    scanLeft -= 1;
    return true;
  }

  // 500 ms for the first few misses, then doubling.
  function retryDelay(misses) {
    return Math.min(RESOLVE_RETRY_MAX_MS, RESOLVE_RETRY_MS * Math.pow(2, Math.max(0, (misses || 0) - 2)));
  }

  // What tells parts without words from each other: a picture, a name, a drawing.
  var LOOK_ATTRIBUTES = ["alt", "aria-label", "title", "name", "placeholder", "src", "href", "d"];
  var LOOK_NODES = 16;
  function lookOf(el) {
    var out = "";
    var inner = el.getElementsByTagName("*");
    for (var i = -1; i < inner.length && i < LOOK_NODES && out.length < FINGERPRINT_MAX; i++) {
      var node = i < 0 ? el : inner[i];
      for (var j = 0; j < LOOK_ATTRIBUTES.length; j++) {
        // An address differs at its end, and its query may be private.
        var value = (node.getAttribute(LOOK_ATTRIBUTES[j]) || "").replace(/\\?[^#]*/, "").slice(-FINGERPRINT_MAX);
        if (value) out += " " + value;
      }
    }
    return out.replace(/[\\s|\\u0000-\\u001f\\u007f]+/g, " ").trim().slice(0, FINGERPRINT_MAX);
  }

  // Every element of a tag by its words, or by its look without words. Kept
  // until the page changes, so that all picks and pins share one search.
  var partsByTag = Object.create(null);
  var sums = new WeakMap();
  var pageVersion = 0;
  function forgetParts() {
    partsByTag = Object.create(null);
    sums = new WeakMap();
    pageVersion += 1;
  }

  // The elements that read the same. Null: too many to look at now.
  function partsLike(tag, text, look) {
    var parts = partsByTag[tag];
    if (!parts) {
      var list = document.getElementsByTagName(tag);
      if (list.length > TEXT_SCAN_MAX) return null;
      parts = Object.create(null);
      for (var i = 0; i < list.length; i++) {
        if (!takeTextScan()) return null;
        if (isOwnNode(list[i])) continue;
        var words = textFingerprint(list[i]);
        var key = words ? "text " + words : "look " + lookOf(list[i]);
        (parts[key] = parts[key] || []).push(list[i]);
      }
      partsByTag[tag] = parts;
    }
    return parts[text ? "text " + text : "look " + look] || [];
  }

  // All of a box's words, and the looks of what has none, as one short sum. Two
  // boxes are the same only when nothing that a person reads in them differs.
  function sumOf(box) {
    if (sums.has(box)) return sums.get(box);
    var sum = 5381;
    function add(value) {
      for (var i = 0; i < value.length; i++) sum = ((sum << 5) + sum + value.charCodeAt(i)) | 0;
    }
    var walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, visibleTextFilter);
    var node;
    for (var i = 0; i < SUM_NODES_MAX && (node = walker.nextNode()); i++) {
      add((node.nodeValue || "").replace(/\\s+/g, " ").trim() + " ");
    }
    var looks = box.querySelectorAll("[" + LOOK_ATTRIBUTES.join("],[") + "]");
    for (var j = 0; j < SUM_NODES_MAX && j < looks.length; j++) {
      for (var k = 0; k < LOOK_ATTRIBUTES.length; k++) {
        add((looks[j].getAttribute(LOOK_ATTRIBUTES[k]) || "").replace(/\\?[^#]*/, "").slice(-FINGERPRINT_MAX) + " ");
      }
    }
    var out = (sum >>> 0).toString(36);
    sums.set(box, out);
    return out;
  }

  // The tags in it, each run of the same ones as one.
  function shapeOf(el) {
    var out = "";
    var last = "";
    for (var child = el.firstElementChild, i = 0; child && i < SHAPE_NODES_MAX; child = child.nextElementSibling, i++) {
      if (child.tagName !== last) out += (last = child.tagName) + " ";
    }
    return out;
  }

  // One of several of the same shape side by side: a row, a card. What stands
  // between names, as in a list of terms, is none: its name is not in it.
  function isItem(box) {
    var before = box.previousElementSibling;
    var after = box.nextElementSibling;
    if (!(before && before.tagName === box.tagName) && !(after && after.tagName === box.tagName)) return false;
    var shape = shapeOf(box);
    for (var other = box.parentElement && box.parentElement.firstElementChild; other; other = other.nextElementSibling) {
      if (other !== box && other.tagName === box.tagName && shapeOf(other) === shape) return true;
    }
    return false;
  }

  // Whether a box has words beside the part's own that no other box of its tag
  // has all of. "Edit" beside "Late" names no row.
  function isNamed(box, words, text) {
    var rest = words.split(" ");
    text.split(" ").forEach(function(word) {
      var at = rest.indexOf(word);
      if (at !== -1) rest.splice(at, 1);
    });
    var tag = box.tagName.toLowerCase();
    if (!partsLike(tag, words, "")) return true;
    var parts = partsByTag[tag];
    for (var key in parts) {
      if (!rest.every(function(word) { return (key + " ").indexOf(" " + word + " ") !== -1; })) continue;
      if (parts[key].some(function(other) { return !other.contains(box) && !box.contains(other); })) return false;
    }
    return true;
  }

  // What finds this part again, as one plain string: its look when it has no
  // words, "|", another "|" when no other part read the same, then the box that
  // it belongs to: the row or card around it; else the largest box without
  // another part that reads the same, with "=" as it counts only where it was;
  // else the whole page.
  function aroundOf(el, text) {
    var look = text ? "" : lookOf(el);
    var same = partsLike(el.tagName.toLowerCase(), text, look);
    var alone = Boolean(same) && same.length === 1 && same[0] === el;
    var own = document.body;
    var isRow = false;
    var box = el.parentElement;
    for (var i = 0; i < BOXES_MAX && !isRow && box && box !== document.body; i++, box = box.parentElement) {
      var words = textFingerprint(box);
      if (!words || words === text) continue;
      // A cell in a row of cells is no row, so the outer one of two counts.
      isRow = isItem(box) && !isItem(box.parentElement) && isNamed(box, words, text);
      if (isRow || (same && !alone && !same.some(function(other) { return other !== el && box.contains(other); }))) own = box;
    }
    var out = look + (alone ? "||" : "|");
    return own ? out + (isRow || own === document.body ? "" : "=") + own.tagName.toLowerCase() + " " + sumOf(own) + " " + textFingerprint(own) : out;
  }

  // The box around a part that is still what aroundOf saw, of these when many
  // parts are asked: comparing words with every box around each takes too long.
  function boxLike(el, near, boxes) {
    var said = near.split(" ");
    var words = said.slice(2).join(" ");
    for (var i = 0, box = el.parentElement; i < BOXES_MAX && box; i++, box = box.parentElement) {
      var isLike = boxes ? boxes.indexOf(box) !== -1 : box.tagName.toLowerCase() === said[0] && textFingerprint(box) === words;
      if (isLike && sumOf(box) === said[1]) return box;
    }
    return null;
  }

  // Named by its id, or the only one of its kind at every step from the body:
  // other words there are new words of the same part. An id with a number goes
  // to the next part when one before it is deleted, so it names nothing.
  function isOnlyOne(el, selector) {
    var all = document.querySelectorAll(selector);
    if (selector.indexOf(":nth-of-type(") !== -1 || all.length !== 1 || all[0] !== el) return false;
    var steps = selector.split(" > ");
    var id = /(?:^|[\\w-])(#.*|\\[id=.*)/.exec(steps[0]);
    var named = Boolean(id) && !/\\d/.test(id[1]);
    if (id && !named) return false;
    for (var i = steps.length - 1; i >= 0; i--) {
      if (i === 0 && named) return true;
      for (var other = el.parentElement && el.parentElement.firstElementChild; other; other = other.nextElementSibling) {
        if (other !== el && other.tagName === el.tagName) return false;
      }
      el = el.parentElement;
    }
    return !el || el === document.body || el === document.documentElement;
  }

  // Words that no other part would come to have: a sentence, not a state.
  function isNaming(text) {
    return text.replace(/[\\s\\d!-\\/:-@\\[-\`{-~]+/g, "").length >= NAMING_LETTERS;
  }

  // What stands at a place whose classes the page switched since: the same steps
  // down, and nothing else that they lead to.
  function atPlace(selector) {
    var place = placeOnly(selector);
    var all = document.querySelectorAll((/#|\\[/.test(place) || place.split(" > ").length > 7 ? "" : "body > ") + place);
    return all.length === 1 && placeOnly(buildSelector(all[0])) === place ? all[0] : null;
  }

  // Find a part again after a reload or re-render. Words that stand once on the
  // page stay with their place; elsewhere, and for words that stand there more
  // often, the box around the part has to be the same. A note must not move to
  // another part, so any doubt answers null: it is gone.
  function resolveTarget(t) {
    if (!t.tag) return null;
    var at = null;
    try { at = t.selector ? document.querySelector(t.selector) || atPlace(t.selector) : null; } catch (e) { at = null; }
    if (at && (isOwnNode(at) || at.tagName.toLowerCase() !== t.tag)) at = null;
    // Notes of earlier versions say nothing about what is around.
    var cut = typeof t.around === "string" ? t.around.indexOf("|") : -1;
    var known = cut !== -1;
    var look = known ? t.around.slice(0, cut) : "";
    var alone = !known || t.around.charAt(cut + 1) === "|";
    var stays = Boolean(at) && textFingerprint(at) === t.text && (Boolean(t.text) || !known || lookOf(at) === look);
    var same = t.text || known ? partsLike(t.tag, t.text, look) : [];
    if (stays && (!known || (alone && same && same.length === 1))) return at;
    if (known) {
      // Too many to compare: only its own place counts.
      var near = t.around.slice(cut + (alone ? 2 : 1));
      var said = near.split(" ");
      var boxes = said[0] === "body" ? [document.body] : near.charAt(0) === "=" ? null : partsLike(said[0], said.slice(2).join(" "), "");
      var box = null;
      var hits = (same && boxes ? same : stays ? [at] : []).filter(function(el) {
        var around = boxLike(el, near.replace("=", ""), boxes);
        box = box || around;
        return around;
      });
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return hits.indexOf(at) !== -1 && hits.every(function(el) { return box.contains(el); }) ? at : null;
    }
    if (alone && same && same.length === 1 && isNaming(t.text)) return same[0];
    return at && isOnlyOne(at, t.selector) ? at : null;
  }

  function findAgain(t) {
    try { return resolveTarget(t); } catch (e) { return null; }
  }

  function deepActiveElement() {
    var a = document.activeElement;
    for (var guard = 0; guard < 32 && a && a.shadowRoot && a.shadowRoot.activeElement; guard++) {
      a = a.shadowRoot.activeElement;
    }
    return a;
  }

  // A focused field in the page keeps Space, arrows and ↵ for typing.
  function pageOwnsTyping(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    var tag = el.tagName.toLowerCase();
    if (tag === "textarea" || tag === "select") return !el.disabled;
    if (tag !== "input") return false;
    var type = (el.getAttribute("type") || "text").toLowerCase();
    return !NON_TEXT_INPUTS[type] && !el.disabled && !el.readOnly;
  }

  // ── Component detection (main-world — no isolation hop) ──
  var REACT_SKIP = [
    /^Provider$/, /^Consumer$/, /^Context$/, /^Fragment$/,
    /^Suspense$/, /^StrictMode$/, /^Profiler$/, /^Portal$/,
    /^ForwardRef$/, /^Memo$/, /^Lazy$/,
    /^ClientPage/, /^ClientSegment/, /^ClientRoot/,
    /^InnerLayout/, /^OuterLayout/, /^RenderFromTemplate/,
    /^ScrollAndFocus/, /^RedirectBoundary/, /^NotFoundBoundary/,
    /^ErrorBoundary/, /^HotReload/, /^Router$/, /^Head$/,
    /^AppRouterAnnouncer/, /^Routes$/, /^Route$/,
    /^BrowserRouter/, /^Switch$/, /^Outlet$/,
    /^ThemeProvider/, /^StyleSheetManager/, /^HelmetProvider/,
    /^QueryClientProvider/, /^I18nextProvider/
  ];
  var SEMANTIC_TAG_MAP = {
    nav: "Navigation", header: "Header", footer: "Footer",
    main: "Main", aside: "Sidebar", article: "Article",
    section: "Section", form: "Form", dialog: "Dialog"
  };
  var ROLE_NAME_MAP = {
    banner: "Banner", navigation: "Navigation", main: "Main",
    complementary: "Sidebar", search: "Search", alert: "Alert",
    alertdialog: "AlertDialog", tablist: "TabList", tab: "Tab",
    tabpanel: "TabPanel", toolbar: "Toolbar", menu: "Menu",
    menubar: "MenuBar", menuitem: "MenuItem", listbox: "Listbox",
    option: "Option", tree: "Tree", treeitem: "TreeItem"
  };
  var CSS_MODULE_RE = /^([A-Z][a-zA-Z0-9]+)_[a-zA-Z][a-zA-Z0-9]*_[a-zA-Z0-9]{5,}$/;
  var STYLED_COMPONENT_RE = /^([A-Z][a-zA-Z0-9]+)-[a-zA-Z0-9]+$/;

  function reactFiberKey(el) {
    var keys = Object.keys(el);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k.indexOf("__reactFiber$") === 0 || k.indexOf("__reactInternalInstance$") === 0) {
        return k;
      }
    }
    return null;
  }

  function fiberName(fiber) {
    if (!fiber || !fiber.type) return null;
    var type = fiber.type;
    if (typeof type === "function") return type.displayName || type.name || null;
    if (typeof type === "string") return null;
    if (type.$$typeof) {
      var sym = String(type.$$typeof);
      if (sym.indexOf("forward_ref") !== -1) {
        return type.displayName || (type.render && (type.render.displayName || type.render.name)) || null;
      }
      if (sym.indexOf("memo") !== -1) {
        return type.displayName || (type.type && (type.type.displayName || type.type.name)) || null;
      }
      if (sym.indexOf("context") !== -1) {
        return type.displayName || (type._context && type._context.displayName) || null;
      }
      if (sym.indexOf("lazy") !== -1) return type.displayName || null;
    }
    return null;
  }

  // Skip names that look like minified output. Production React
  // builds rewrite function names to single chars ("K") or short
  // mangled sequences ("_u", "Hd5"). Returning these to the chat
  // is worse than no name at all — better to fall through to
  // data-attrs / aria / semantic detection, which often survive
  // minification.
  function isLikelyMinified(name) {
    // 1 char (e.g. "K", "_") or 2-char ("_u", "Hd"), always mangled.
    if (name.length <= 2) return true;
    // 3-char that's all lowercase or matches "_xx" — also likely
    // minified. Real React names are PascalCase ≥ 3 chars
    // ("Btn" is the realistic floor).
    if (name.length === 3 && /^[_$]?[a-z][a-z0-9]?$/.test(name)) return true;
    return false;
  }

  function detectReactComponent(el) {
    var key = reactFiberKey(el);
    if (!key) return null;
    var cur = el[key];
    var depth = 0;
    while (cur && depth < 15) {
      var name = fiberName(cur);
      if (name) {
        var skip = false;
        for (var i = 0; i < REACT_SKIP.length; i++) {
          if (REACT_SKIP[i].test(name)) { skip = true; break; }
        }
        // Filter minified output too — they pass REACT_SKIP but
        // are useless as labels. Walking up the fiber tree won't
        // help (whole app is minified), so this falls through to
        // detectComponentName's other strategies.
        if (!skip && !isLikelyMinified(name)) return name;
      }
      cur = cur.return || null;
      depth += 1;
    }
    return null;
  }

  function detectVueComponent(el) {
    var inst = el.__vue__ || el.__vueParentComponent;
    if (!inst) return null;
    if (inst.type) return inst.type.name || inst.type.__name || null;
    if (inst.$options) return inst.$options.name || inst.$options._componentTag || null;
    return null;
  }

  function detectDataAttr(el) {
    var attrs = ["data-component", "data-component-name", "data-testid", "data-test-id", "data-cy"];
    for (var i = 0; i < attrs.length; i++) {
      var v = el.getAttribute(attrs[i]);
      if (v) {
        return v
          .replace(/[-_](.)/g, function(_, c) { return c.toUpperCase(); })
          .replace(/^(.)/, function(_, c) { return c.toUpperCase(); });
      }
    }
    return null;
  }

  function detectCssModuleClass(el) {
    var list = Array.from(el.classList);
    for (var i = 0; i < list.length; i++) {
      var m1 = list[i].match(CSS_MODULE_RE);
      if (m1) return m1[1];
      var m2 = list[i].match(STYLED_COMPONENT_RE);
      if (m2) return m2[1];
    }
    return null;
  }

  function detectAriaLabel(el) {
    var lbl = el.getAttribute("aria-label");
    if (lbl) return lbl.trim().slice(0, 30);
    var ref = el.getAttribute("aria-labelledby");
    if (ref) {
      try {
        var t = document.getElementById(ref);
        if (t && t.textContent) return t.textContent.trim().slice(0, 30);
      } catch (e) { /* */ }
    }
    return null;
  }

  function detectRoleName(el) {
    var role = el.getAttribute("role");
    return (role && ROLE_NAME_MAP[role]) || null;
  }

  function detectComponentName(el) {
    if (!el || el.nodeType !== 1) return null;
    return (
      detectReactComponent(el) ||
      detectVueComponent(el) ||
      detectDataAttr(el) ||
      detectCssModuleClass(el) ||
      detectAriaLabel(el) ||
      detectRoleName(el) ||
      SEMANTIC_TAG_MAP[el.tagName.toLowerCase()] ||
      null
    );
  }

  // ── Selector builder ────────────────────────────────────
  function buildSelector(el) {
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur !== document.body && cur !== document.documentElement && depth < 8) {
      var part = cur.tagName.toLowerCase();
      var id = cur.getAttribute("id");
      if (id) {
        try {
          part = part + "#" + CSS.escape(id);
        } catch (e) {
          part = part + '[id="' + id.replace(/"/g, '\\\\"') + '"]';
        }
        parts.unshift(part);
        break;
      }
      if (cur.classList.length > 0) {
        var cls = null;
        var classes = Array.from(cur.classList);
        for (var i = 0; i < classes.length; i++) {
          var c = classes[i];
          if (c.length > 0 && c.length < 40 &&
              !/^(hover|focus|active|disabled|js-|css-|sc-|chakra-|MuiBox|tw-)/.test(c) &&
              !/^[a-z]+-[0-9]+$/.test(c) &&
              !/^[a-z]+-\\[/.test(c)) {
            cls = c;
            break;
          }
        }
        if (cls) {
          try { part = part + "." + CSS.escape(cls); }
          catch (e) { /* skip class on escape failure */ }
        }
      }
      var parent = cur.parentNode;
      if (parent && parent !== document) {
        var sameTag = [];
        for (var j = 0; j < parent.children.length; j++) {
          if (parent.children[j].tagName === cur.tagName) sameTag.push(parent.children[j]);
        }
        if (sameTag.length > 1) {
          part = part + ":nth-of-type(" + (sameTag.indexOf(cur) + 1) + ")";
        }
      }
      parts.unshift(part);
      cur = cur.parentElement;
      depth += 1;
    }
    return parts.join(" > ") || el.tagName.toLowerCase();
  }

  // ── Computed styles extraction ─────────────────────────
  var STYLE_PROPS = [
    "color","backgroundColor","fontFamily","fontSize","fontWeight",
    "lineHeight","letterSpacing","textAlign","padding","margin",
    "border","borderRadius","display","flexDirection","justifyContent",
    "alignItems","gap","width","height","position","opacity","boxShadow"
  ];
  function extractComputedStyles(el) {
    try {
      var cs = window.getComputedStyle(el);
      var out = {};
      for (var i = 0; i < STYLE_PROPS.length; i++) {
        var prop = STYLE_PROPS[i];
        var kebab = prop.replace(/[A-Z]/g, function(m) { return "-" + m.toLowerCase(); });
        var v = cs.getPropertyValue(kebab);
        if (v) out[prop] = v.trim();
      }
      return out;
    } catch (e) { return {}; }
  }

  function buildPickPayload(target, point, altKey) {
    var seen = bareStill && bareStill.at.get(target);
    var r = seen ? seen.box : target.getBoundingClientRect();
    var text = textFingerprint(target);
    var around;
    try { around = aroundOf(target, text); } catch (e) { /* the page gets in the way */ }
    return {
      selector: buildSelector(target),
      tag: target.tagName.toLowerCase(),
      componentName: detectComponentName(target),
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height)
      },
      click: { x: Math.round(point.x), y: Math.round(point.y) },
      styles: extractComputedStyles(target),
      devicePixelRatio: window.devicePixelRatio || 1,
      altKey: Boolean(altKey),
      // Inside a shadow tree, or hosting one: page selectors cannot reach the
      // rendered content, so the parent warns that the selector is brittle.
      hasShadowRoot: Boolean(target.shadowRoot) || insideShadowTree(target),
      href: (typeof location !== "undefined") ? location.href : "",
      text: text,
      around: around
    };
  }

  // ── Parent comms ─────────────────────────────────────────
  // Refreshed on each install in case the iframe was detached
  // (which severs the prior window.parent reference).
  var parentWindow = window.parent;
  function postToParent(type, data) {
    try {
      parentWindow.postMessage(Object.assign({ type: MSG_PREFIX + type }, bareStill ? { still: bareStill.still } : {}, data || {}), "*");
    } catch (e) { /* */ }
  }

  // ── Picks ───────────────────────────────────────────────
  // The least-used colour, earliest first: picks 1-8 get the eight colours in
  // order, the ninth repeats the first, and a dropped pick frees its colour.
  // The note's regions hold their colours like picks do.
  function nextColorIndex() {
    var counts = [];
    for (var c = 0; c < PICK_COLORS.length; c++) counts.push(0);
    for (var i = 0; i < picks.length; i++) {
      counts[((picks[i].colorIndex % PICK_COLORS.length) + PICK_COLORS.length) % PICK_COLORS.length] += 1;
    }
    for (var r = 0; r < regionColors.length; r++) {
      counts[((regionColors[r] % PICK_COLORS.length) + PICK_COLORS.length) % PICK_COLORS.length] += 1;
    }
    var best = 0;
    for (var k = 1; k < counts.length; k++) {
      if (counts[k] < counts[best]) best = k;
    }
    return best;
  }

  function pickIndexOf(el) {
    for (var i = 0; i < picks.length; i++) {
      if (picks[i].el === el) return i;
    }
    return -1;
  }

  // What the parent holds is also what finds the part again.
  function describePick(p) {
    p.payload = buildPickPayload(p.el, p.click, false);
    p.selector = p.payload.selector;
    p.tag = p.payload.tag;
    p.text = p.payload.text;
    p.around = p.payload.around;
    p.version = pageVersion;
  }

  // Its place, without the classes that a page switches as it likes.
  function placeOnly(selector) {
    return selector.replace(/\\.(?:\\\\.|[^\\s>:#.\\\\])+/g, "");
  }

  function setPickElement(p, el) {
    p.el = el;
    describePick(p);
    p.missing = false;
    p.lastTry = 0;
    p.misses = 0;
  }

  function addPick(el, point, colorIndex) {
    if (picks.length >= MAX_PICKS) return false;
    var p = {
      el: null,
      click: { x: point.x, y: point.y },
      colorIndex: colorIndex,
      mark: ++lastMark,
      payload: null,
      selector: "",
      tag: "",
      text: "",
      around: null,
      version: 0,
      missing: false,
      lastTry: 0,
      misses: 0,
      box: null
    };
    setPickElement(p, el);
    picks.push(p);
    activePick = picks.length - 1;
    return true;
  }

  function removePickAt(index) {
    if (index < 0 || index >= picks.length) return;
    removeLayer(picks[index].box);
    picks.splice(index, 1);
    if (litPick === index) litPick = -1;
    else if (litPick > index) litPick -= 1;
    if (activePick >= index) activePick -= 1;
    if (activePick < 0 || activePick >= picks.length) activePick = picks.length - 1;
  }

  function clearPicks() {
    for (var i = 0; i < picks.length; i++) removeLayer(picks[i].box);
    picks = [];
    activePick = -1;
    litPick = -1;
    shiftDirty = false;
  }

  function pickPayload(p) {
    if (!p.missing && p.el && p.el.isConnected) {
      try { describePick(p); } catch (e) { /* keep last */ }
    }
    var out = Object.assign({}, p.payload);
    out.colorIndex = p.colorIndex;
    out.mark = p.mark;
    out.missing = Boolean(p.missing);
    return out;
  }

  // picks-changed is a full snapshot, so bursts (held arrow keys, hot reload)
  // coalesce into one trailing message.
  var picksPostTimer = null;
  var picksPostReason = "";
  function postPicks(reason) {
    picksPostReason = reason;
    if (picksPostTimer) return;
    picksPostTimer = setTimeout(flushPicksPost, PICKS_POST_MS);
  }

  function flushPicksPost() {
    if (!picksPostTimer) return;
    clearTimeout(picksPostTimer);
    picksPostTimer = null;
    if (!active) return;
    postToParent("picks-changed", {
      picks: picks.map(pickPayload),
      reason: picksPostReason,
      active: activePick,
      page: location.href
    });
  }

  // Picking moves keyboard focus out of a page field (as a real click
  // elsewhere would) so Space, arrows and ↵ return to Annotate.
  function releasePageField() {
    var focused = deepActiveElement();
    if (pageOwnsTyping(focused)) {
      try { focused.blur(); } catch (e) { /* */ }
    }
    try { window.focus(); } catch (e) { /* */ }
  }

  function selectOnly(el, point) {
    clearPicks();
    addPick(el, point, nextColorIndex());
  }

  // ⇧ click: add the element, or drop it when it is already picked.
  function togglePick(el, point) {
    var index = pickIndexOf(el);
    if (index !== -1) {
      removePickAt(index);
      return true;
    }
    return addPick(el, point, nextColorIndex());
  }

  function commitPick(target, point, shift, alt) {
    if (!target || isOwnNode(target) || !target.isConnected) return;
    lastMousePos.x = point.x;
    lastMousePos.y = point.y;
    releasePageField();
    if (shift) {
      if (togglePick(target, point)) {
        shiftDirty = true;
        postPicks("toggle");
        scheduleRender();
      }
      return;
    }
    // ⌥ click on a loopback page goes straight to the chat and leaves the
    // picks alone. Elsewhere the parent reviews it like a plain click, so it
    // becomes the pick that review shows.
    if (!(alt && isLocalDevPage())) {
      selectOnly(target, point);
      postPicks("click");
    }
    flushPicksPost();
    var payload = buildPickPayload(target, point, alt);
    if (!alt || !isLocalDevPage()) {
      payload.colorIndex = picks.length > 0 ? picks[0].colorIndex : 0;
      if (picks.length > 0) payload.mark = picks[0].mark;
    }
    postToParent("single-selected", { payload: payload });
    scheduleRender();
  }

  // ↑/↓ on a pick replaces its element (colour kept); with add, the related
  // element joins as a new pick in the next colour. Without picks the hover
  // moves. Returns whether the key belongs to Annotate.
  function stepSelection(direction, add, index, fromShiftKey) {
    if (picks.length > 0) {
      var i = index >= 0 && index < picks.length ? index : activePick;
      if (i < 0 || i >= picks.length) i = picks.length - 1;
      var p = picks[i];
      if (p.missing) return true;
      var next = relatedElement(p.el, direction);
      // Nothing above the root or below a leaf, and never a second copy of
      // an element that is already picked.
      if (!next || pickIndexOf(next) !== -1) return true;
      if (add) {
        if (!addPick(next, p.click, nextColorIndex())) return true;
      } else {
        setPickElement(p, next);
        activePick = i;
      }
      if (fromShiftKey) shiftDirty = true;
      postPicks(add ? "add-related" : "move");
      scheduleRender();
      return true;
    }
    if (hoverEl && hoverEl.isConnected && !spaceHeld) {
      var related = relatedElement(hoverEl, direction);
      if (related) {
        hoverEl = related;
        hoverFromKeys = true;
        hoverFrame = null;
        scheduleRender();
      }
      return true;
    }
    return false;
  }

  function flushBatch() {
    if (!active || !shiftDirty) return;
    shiftDirty = false;
    flushPicksPost();
    if (picks.length === 0) return;
    postToParent("batch-selected", {
      elements: picks.map(pickPayload),
      click: { x: lastMousePos.x, y: lastMousePos.y },
      page: location.href
    });
  }

  // A reload or re-render can replace a picked node. Until it is found again
  // it is reported missing and not drawn.
  function refreshPick(p, now) {
    if (p.el && p.el.isConnected) {
      if (!p.missing) {
        // The page may have put something before it.
        if (p.version === pageVersion) return false;
        p.version = pageVersion;
        return placeOnly(buildSelector(p.el)) !== placeOnly(p.selector);
      }
      p.missing = false;
      return true;
    }
    if (p.missing && now - p.lastTry < retryDelay(p.misses)) return false;
    p.lastTry = now;
    var found = findAgain(p);
    if (found && pickIndexOf(found) === -1) {
      p.el = found;
      p.missing = false;
      p.misses = 0;
      return true;
    }
    p.misses += 1;
    if (p.missing) return false;
    p.missing = true;
    return true;
  }

  function readAround(value) {
    return typeof value === "string" && value.length <= AROUND_MAX ? value : null;
  }

  // The page loaded again: what was picked before is found like a re-rendered
  // element. In any case the parent hears which are here.
  function setPicks(list) {
    clearPicks();
    var now = Date.now();
    for (var i = 0; Array.isArray(list) && i < list.length && picks.length < MAX_PICKS; i++) {
      var raw = list[i];
      if (!raw || typeof raw.selector !== "string" || raw.selector.length > 8192 || !raw.click) continue;
      var mark = Number.isSafeInteger(raw.mark) && raw.mark > 0 ? raw.mark : ++lastMark;
      lastMark = Math.max(lastMark, mark);
      picks.push({
        el: null,
        click: { x: Number(raw.click.x) || 0, y: Number(raw.click.y) || 0 },
        colorIndex: Math.floor(Number(raw.colorIndex)) || 0,
        mark: mark,
        payload: raw,
        selector: raw.selector,
        tag: typeof raw.tag === "string" ? raw.tag : "",
        text: typeof raw.text === "string" ? raw.text.slice(0, FINGERPRINT_MAX) : "",
        around: readAround(raw.around),
        version: 0,
        missing: true,
        lastTry: 0,
        misses: 0,
        box: null
      });
      refreshPick(picks[picks.length - 1], now);
    }
    activePick = picks.length - 1;
    postPicks("resolved");
    scheduleRender();
  }

  // ── Frame shields ───────────────────────────────────────
  // The picker only runs in the top document, so a click inside an embedded
  // frame would reach that frame instead. While picking, a transparent shield
  // covers each frame; hovering it says why it can't be picked.
  var shields = [];
  function createShield() {
    var rec = {
      node: makeLayer({
        "z-index": "1",
        "pointer-events": "auto",
        "cursor": "not-allowed",
        "background": "transparent"
      }),
      frame: null
    };
    if (!rec.node) return null;
    rec.node.addEventListener("mousemove", function() {
      if (!active || spaceHeld || !rec.frame) return;
      hoverEl = null;
      hoverFromKeys = false;
      if (hoverFrame !== rec.frame) {
        hoverFrame = rec.frame;
        scheduleRender();
      }
    });
    rec.node.addEventListener("mouseleave", function() {
      if (hoverFrame === rec.frame) {
        hoverFrame = null;
        scheduleRender();
      }
    });
    return rec;
  }

  // The part of an element that its clipping ancestors (scroll panes,
  // overflow:hidden boxes) leave on screen, or null when none is. An absolute
  // element escapes the ancestors below its containing block and a fixed one
  // escapes them all, as in layout. place: where it and they stood on a picture.
  var CLIP_DEPTH_MAX = 64;
  function clippedRect(el, r, place) {
    var left = r.left;
    var top = r.top;
    var right = r.left + r.width;
    var bottom = r.top + r.height;
    var own = "static";
    try { own = window.getComputedStyle(el).position || "static"; } catch (e) { own = "static"; }
    if (own === "fixed") return r;
    var needsPositioned = own === "absolute";
    var cur = el;
    for (var depth = 0; depth < CLIP_DEPTH_MAX; depth++) {
      if (place) place = place.up;
      cur = place === undefined ? parentOf(cur) : place && place.el;
      if (!cur || cur === document.body || cur === document.documentElement) break;
      var cs;
      try { cs = window.getComputedStyle(cur); } catch (e) { break; }
      var position = cs.position || "static";
      var transform = cs.transform || "none";
      var containing = position !== "static" || transform !== "none";
      if (!needsPositioned || containing) {
        var clipX = (cs.overflowX || "visible") !== "visible";
        var clipY = (cs.overflowY || "visible") !== "visible";
        if (clipX || clipY) {
          var a = place ? place.box : cur.getBoundingClientRect();
          if (clipX) { left = Math.max(left, a.left); right = Math.min(right, a.right); }
          if (clipY) { top = Math.max(top, a.top); bottom = Math.min(bottom, a.bottom); }
        }
      }
      if (containing) {
        if (position === "fixed") break;
        needsPositioned = position === "absolute";
      }
    }
    if (right - left < 1 || bottom - top < 1) return null;
    return { left: left, top: top, width: right - left, height: bottom - top };
  }

  function syncShields() {
    var used = 0;
    if (!spaceHeld) {
      var frames = [];
      try { frames = document.querySelectorAll("iframe, frame"); } catch (e) { frames = []; }
      for (var i = 0; i < frames.length && used < FRAME_SHIELD_MAX; i++) {
        var r = visibleRect(frames[i]);
        if (!r || r.width < 1 || r.height < 1) continue;
        // A frame scrolled out of its pane must not block what is there now.
        r = clippedRect(frames[i], r);
        if (!r) continue;
        var rec = shields[used];
        if (!rec || !ownLayer(rec.node)) {
          rec = createShield();
          if (!rec) break;
          shields[used] = rec;
        }
        rec.frame = frames[i];
        placeLayer(rec.node, r, 0);
        used += 1;
      }
    }
    for (var j = used; j < shields.length; j++) {
      shields[j].frame = null;
      hideLayer(shields[j].node);
    }
  }

  // ── Pins ────────────────────────────────────────────────
  function readPins(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length && out.length < PIN_MAX; i++) {
      var raw = list[i];
      if (!raw || typeof raw !== "object") continue;
      if (typeof raw.id !== "string" || !raw.id || raw.id.length > 128) continue;
      var number = Number(raw.number);
      if (!isFinite(number) || number < 1 || number > 9999) continue;
      var targets = [];
      if (Array.isArray(raw.targets)) {
        for (var j = 0; j < raw.targets.length && targets.length < PIN_TARGET_MAX; j++) {
          var t = raw.targets[j];
          if (!t || typeof t.selector !== "string" || t.selector.length > 8192) continue;
          targets.push({
            selector: t.selector,
            tag: typeof t.tag === "string" && t.tag.length <= 128 ? t.tag.toLowerCase() : "",
            text: typeof t.text === "string" ? t.text.slice(0, FINGERPRINT_MAX) : "",
            around: readAround(t.around)
          });
        }
      }
      var rect = null;
      var rr = raw.rect;
      if (rr && typeof rr === "object" &&
          isFinite(rr.x) && isFinite(rr.y) && isFinite(rr.width) && isFinite(rr.height) &&
          rr.width >= 0 && rr.height >= 0) {
        rect = { x: Number(rr.x), y: Number(rr.y), width: Number(rr.width), height: Number(rr.height) };
      }
      if (targets.length === 0 && !rect) continue;
      out.push({
        id: raw.id,
        number: Math.floor(number),
        targets: targets,
        rect: rect,
        quiet: raw.quiet === true,
        places: [],
        version: -1,
        els: [],
        lastTry: 0,
        misses: 0,
        node: null
      });
    }
    return out;
  }

  function clearPinLayers() {
    for (var i = 0; i < pins.length; i++) removeLayer(pins[i].node);
    for (var j = 0; j < pinHighlights.length; j++) removeLayer(pinHighlights[j]);
    pinHighlights = [];
  }

  function ensurePinNode(pin) {
    if (ownLayer(pin.node)) return pin.node;
    var n = makeLayer({
      "z-index": "6",
      "min-width": "20px",
      "height": "20px",
      "padding": "0 5px",
      "border-radius": "999px",
      "background": PICK_COLORS[0],
      "color": "#fff",
      "font": "600 11px/20px " + FONT,
      "text-align": "center",
      "box-shadow": "0 0 0 2px #fff, 0 2px 6px rgba(0,0,0,0.25)",
      "pointer-events": "auto",
      "cursor": "pointer"
    });
    if (!n) return null;
    n.textContent = String(pin.number);
    // A press on a pin is the pin's: no pick and no region.
    n.addEventListener("mousedown", function() {
      pointerStart = null;
    });
    n.addEventListener("mouseenter", function() {
      if (active && !spaceHeld) postToParent("pin-hover", { id: pin.id, rect: pinRect(n) });
    });
    n.addEventListener("mouseleave", function() {
      if (active) postToParent("pin-hover", { id: null });
    });
    n.addEventListener("click", function(e) {
      e.preventDefault();
      e.stopPropagation();
      if (active && !spaceHeld) postToParent("pin-click", { id: pin.id, rect: pinRect(n) });
    });
    pin.node = n;
    return n;
  }

  // Where the pin sits in the viewport, so the parent can place the note
  // next to it.
  function pinRect(node) {
    try {
      var r = node.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    } catch (e) {
      return null;
    }
  }

  var pinHighlights = [];
  function highlightLayer(index) {
    var layer = pinHighlights[index];
    if (ownLayer(layer)) return layer;
    layer = makeLayer({
      "z-index": "3",
      "border": "1.5px dashed " + PICK_COLORS[0],
      "border-radius": "0",
      "background": tint(PICK_COLORS[0], 0.1)
    });
    pinHighlights[index] = layer;
    return layer;
  }

  function renderPins(now) {
    var status = [];
    var used = 0;
    for (var i = 0; i < pins.length; i++) {
      var pin = pins[i];
      var rects = [];
      var found = false;
      if (pin.rect) {
        found = true;
        rects.push({
          left: pin.rect.x - window.scrollX,
          top: pin.rect.y - window.scrollY,
          width: pin.rect.width,
          height: pin.rect.height
        });
      } else {
        var retry = now - pin.lastTry >= retryDelay(pin.misses);
        var tried = false;
        for (var j = 0; j < pin.targets.length; j++) {
          var el = pin.els[j];
          if ((!el || !el.isConnected) && retry) {
            el = findAgain(pin.targets[j]);
            pin.els[j] = el;
            tried = true;
          }
          if (el && el.isConnected) {
            found = true;
            var r = visibleRect(el);
            if (r) rects.push(r);
          }
        }
        if (tried) {
          pin.lastTry = now;
          pin.misses = found ? 0 : pin.misses + 1;
        }
        if (tried || pin.version !== pageVersion) {
          pin.version = pageVersion;
          pin.places = pin.targets.map(function(t, index) {
            var part = pin.els[index];
            if (!part || !part.isConnected) return null;
            return (t.selector = buildSelector(part));
          });
        }
      }
      status.push({ id: pin.id, found: found, places: pin.places });
      // Only the parent asks where these are.
      if (pin.quiet) continue;
      var node = ensurePinNode(pin);
      if (node) {
        if (rects.length === 0) {
          hideLayer(node);
        } else {
          applyStyles(node, {
            "display": "block",
            "pointer-events": spaceHeld ? "none" : "auto",
            "left": Math.max(0, rects[0].left + window.scrollX - 15) + "px",
            "top": Math.max(0, rects[0].top + window.scrollY - 15) + "px"
          });
        }
      }
      if (pin.id === pinHighlightId) {
        for (var k = 0; k < rects.length; k++) {
          var layer = highlightLayer(used);
          if (layer) placeLayer(layer, rects[k], 3);
          used += 1;
        }
      }
    }
    for (var h = used; h < pinHighlights.length; h++) hideLayer(pinHighlights[h]);
    var key = JSON.stringify(status);
    if (key !== lastPinStatus) {
      lastPinStatus = key;
      postToParent("pins-status", { pins: status, page: location.href });
    }
  }

  // ── Render ──────────────────────────────────────────────
  var renderQueued = false;
  function scheduleRender() {
    if (renderQueued || !active) return;
    renderQueued = true;
    var run = function() {
      renderQueued = false;
      if (active) render();
    };
    if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(run);
    else setTimeout(run, 16);
  }

  // As the parent paints it (annotate-region-layer.tsx), in the colour that
  // the region will have.
  function renderDrag() {
    if (!dragSizeLook || !regionDrag) { hideLayer(dragBox); return; }
    if (!ownLayer(dragBox)) {
      dragBox = makeLayer({ "z-index": "4" });
      if (!dragBox) return;
      var text = document.createElement("div");
      applyStyles(text, dragSizeLook);
      applyStyles(text, { "position": "absolute", "right": "0", "margin": "0" });
      dragBox.appendChild(text);
    }
    var c = pickColor(nextColorIndex());
    var r = regionDragRect();
    var inside = r.y + r.height + 24 > viewportSize().height;
    applyStyles(dragBox, { "border": "2px dashed " + c, "background": tint(c, 0.06) });
    applyStyles(dragBox.firstChild, inside
      ? { "top": "auto", "bottom": "4px", "margin-top": "0" }
      : { "top": "100%", "bottom": "auto", "margin-top": "4px" });
    dragBox.firstChild.textContent = r.width + " × " + r.height;
    placeLayer(dragBox, { left: r.x, top: r.y, width: r.width, height: r.height }, 0);
  }

  function renderHover() {
    ensureHoverLayers();
    if (spaceHeld || regionDrag) { hideHover(); return; }
    var target = hoverFrame || hoverEl;
    if (!target || (!hoverFrame && pickIndexOf(target) !== -1)) { hideHover(); return; }
    var r = visibleRect(target);
    if (!r) { hideHover(); return; }
    if (hoverBox) placeLayer(hoverBox, r, 3);
    placeHoverTab(hoverFrame ? frameLabel(hoverFrame) : pickLabel(target), r);
  }

  function render() {
    if (!ensureRoot()) return;
    var now = Date.now();
    var changed = false;
    for (var i = 0; i < picks.length; i++) {
      if (refreshPick(picks[i], now)) changed = true;
    }
    if (changed) postPicks("resolved");
    for (var j = 0; j < picks.length; j++) {
      var p = picks[j];
      if (!ownLayer(p.box)) p.box = makeLayer({ "z-index": "2" });
      if (!p.box) continue;
      var r = p.missing ? null : visibleRect(p.el);
      if (!r) { hideLayer(p.box); continue; }
      stylePick(p, j === litPick);
      placeLayer(p.box, r, 3);
    }
    renderHover();
    renderDrag();
    syncShields();
    renderPins(now);
    var sx = window.scrollX || 0;
    var sy = window.scrollY || 0;
    if (sx !== lastScrollX || sy !== lastScrollY) {
      lastScrollX = sx;
      lastScrollY = sy;
      postToParent("page-scroll", { x: sx, y: sy });
    }
  }

  // ── Space: use the page ─────────────────────────────────
  function reducedMotion() {
    try {
      return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (e) {
      return false;
    }
  }

  function showHost(transition) {
    if (!hostEl) return;
    applyStyles(hostEl, { "opacity": bare ? "0" : spaceHeld ? "0.35" : "1", "transition": transition });
  }

  function setSpaceHeld(next) {
    if (spaceHeld === next) return;
    spaceHeld = next;
    pointerStart = null;
    cancelRegionDrag();
    if (spaceHeld) {
      restoreCursor();
      hoverFrame = null;
    } else {
      applyCursor();
    }
    showHost(reducedMotion() ? "none" : "opacity 120ms ease-out");
    scheduleRender();
    postToParent("space-held", { held: spaceHeld });
  }

  // ── Regions ─────────────────────────────────────────────
  // A drag draws a region: the parent paints the box and captures it, so
  // only its geometry is posted here. Every point is clamped to the
  // viewport, which is what a screenshot can hold.
  function viewportSize() {
    var docEl = document.documentElement;
    return {
      width: (docEl && docEl.clientWidth) || window.innerWidth || 0,
      height: (docEl && docEl.clientHeight) || window.innerHeight || 0
    };
  }

  function regionDragRect() {
    var size = viewportSize();
    var x0 = Math.min(Math.max(regionDrag.x0, 0), size.width);
    var y0 = Math.min(Math.max(regionDrag.y0, 0), size.height);
    var x1 = Math.min(Math.max(regionDrag.x1, 0), size.width);
    var y1 = Math.min(Math.max(regionDrag.y1, 0), size.height);
    return {
      x: Math.round(Math.min(x0, x1)),
      y: Math.round(Math.min(y0, y1)),
      width: Math.round(Math.abs(x1 - x0)),
      height: Math.round(Math.abs(y1 - y0))
    };
  }

  function postRegionDrag(phase) {
    if (!regionDrag) return;
    postToParent("region-drag", {
      phase: phase,
      rect: regionDragRect(),
      scroll: { x: window.scrollX || 0, y: window.scrollY || 0 }
    });
  }

  // Moves are posted at most once a frame.
  function queueRegionDragMove() {
    if (regionDragPostQueued) return;
    regionDragPostQueued = true;
    var run = function() {
      regionDragPostQueued = false;
      if (!active || !regionDrag) return;
      renderDrag();
      postRegionDrag("move");
    };
    if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(run);
    else setTimeout(run, 16);
  }

  function startRegionDrag(start, x, y) {
    regionDrag = { x0: start.x, y0: start.y, x1: x, y1: y };
    hoverEl = null;
    hoverFrame = null;
    hoverFromKeys = false;
    scheduleRender();
    renderDrag();
    postRegionDrag("move");
  }

  // A box thinner than the threshold on either side is no region.
  function endRegionDrag() {
    if (!regionDrag) return;
    var r = regionDragRect();
    postRegionDrag(r.width >= DRAG_THRESHOLD && r.height >= DRAG_THRESHOLD ? "end" : "cancel");
    regionDrag = null;
    renderDrag();
  }

  function cancelRegionDrag() {
    if (!regionDrag) return;
    postRegionDrag("cancel");
    regionDrag = null;
    renderDrag();
  }

  function describeElement(el) {
    return {
      selector: buildSelector(el),
      tag: el.tagName.toLowerCase(),
      componentName: detectComponentName(el),
      text: textFingerprint(el),
      hasShadowRoot: Boolean(el.shadowRoot) || insideShadowTree(el)
    };
  }

  // What a region shows: the outermost elements wholly inside it, or, when it
  // sits inside one element, the innermost element around it. Bounded, so a
  // huge page costs no more than REGION_SCAN_MAX boxes.
  function regionElements(r, still) {
    var TOL = 2;
    var boxOf = function(el) {
      if (!still) return visibleRect(el);
      var place = still.at.get(el);
      return place && place.on ? place.box : null;
    };
    var right = r.x + r.width;
    var bottom = r.y + r.height;
    var all = [];
    try { all = document.body ? document.body.getElementsByTagName("*") : []; } catch (e) { all = []; }
    var max = Math.min(all.length, REGION_SCAN_MAX);
    var inside = [];
    var insideSet = new Set();
    for (var i = 0; i < max; i++) {
      var el = all[i];
      if (isOwnNode(el) || SKIP_CHILD_TAGS[el.tagName.toLowerCase()]) continue;
      var b = boxOf(el);
      if (!b || b.width < 1 || b.height < 1) continue;
      if (b.left >= r.x - TOL && b.top >= r.y - TOL &&
          b.left + b.width <= right + TOL && b.top + b.height <= bottom + TOL) {
        inside.push({ el: el, area: b.width * b.height, order: i });
        insideSet.add(el);
      }
    }
    var outer = inside.filter(function(entry) {
      for (var p = parentOf(entry.el), guard = 0; p && guard < 1000; p = parentOf(p), guard++) {
        if (insideSet.has(p)) return false;
      }
      return true;
    });
    if (outer.length > REGION_ELEMENTS_MAX) {
      outer = outer
        .sort(function(a, b) { return b.area - a.area; })
        .slice(0, REGION_ELEMENTS_MAX)
        .sort(function(a, b) { return a.order - b.order; });
    }
    if (outer.length > 0) return outer.map(function(entry) { return describeElement(entry.el); });
    var around = null;
    try {
      around = typeof document.elementFromPoint === "function"
        ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        : null;
    } catch (e) { around = null; }
    for (var guard2 = 0; around && guard2 < 1000; guard2++) {
      if (isOwnNode(around)) { around = null; break; }
      var a = boxOf(around);
      if (a && a.left <= r.x + TOL && a.top <= r.y + TOL &&
          a.left + a.width >= right - TOL && a.top + a.height >= bottom - TOL) break;
      around = parentOf(around);
    }
    return around && around !== document.documentElement ? [describeElement(around)] : [];
  }

  function showOverlaysAfterCapture() {
    if (captureHideTimer) { clearTimeout(captureHideTimer); captureHideTimer = null; }
    captureRequestId = "";
    if (hostEl) hostEl.style.setProperty("visibility", "visible", "important");
  }

  // The parent screenshots the region with Zeros' own boxes and pins out of
  // the way, and names the elements it showed. The answer waits two frames
  // so the hidden overlays are off screen.
  function prepareCapture(requestId, rect, still) {
    if (still) {
      var known = stillAt(still);
      postToParent("capture-ready", { requestId: requestId, elements: known ? regionElements(rect, known) : [] });
      return;
    }
    if (captureHideTimer) clearTimeout(captureHideTimer);
    captureRequestId = requestId;
    if (hostEl) hostEl.style.setProperty("visibility", "hidden", "important");
    captureHideTimer = setTimeout(showOverlaysAfterCapture, CAPTURE_HIDE_MAX_MS);
    var elements = [];
    try { elements = regionElements(rect); } catch (e) { elements = []; }
    var frames = 0;
    var tick = function() {
      frames += 1;
      if (captureRequestId !== requestId) return;
      if (frames < 2) { next(); return; }
      postToParent("capture-ready", { requestId: requestId, elements: elements });
    };
    var next = function() {
      if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(tick);
      else setTimeout(tick, 16);
    };
    next();
  }

  function readRegionColors(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length && out.length < REGION_COLORS_MAX; i++) {
      var c = Number(list[i]);
      if (isFinite(c) && Math.floor(c) === c && c >= 0 && c < PICK_COLORS.length) out.push(c);
    }
    return out;
  }

  // P O R A pick a drawing tool and ⌘Z takes back the last mark, while the
  // parent draws regions here.
  function regionKey(e) {
    var lower = typeof e.key === "string" ? e.key.toLowerCase() : "";
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) return lower === "z" ? "undo" : null;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return null;
    if (lower === "p") return "pen";
    if (lower === "o") return "ellipse";
    if (lower === "r") return "rect";
    if (lower === "a") return "arrow";
    return null;
  }

  // ── Event handlers ──────────────────────────────────────
  // Listeners sit on window in the capture phase so page handlers on window,
  // document or elements never see a pick. Events on Zeros' own pins and
  // shields (retargeted to the host) are left to reach them.
  // A press belongs to whoever had it when it went down: Space pressed or
  // released mid-press must not hand the page a release (or a click) whose
  // press it never saw, nor swallow the release of a press it did see.
  var pressOwner = "";
  function pressIsPage() {
    return pressOwner ? pressOwner === "page" : spaceHeld;
  }

  function onPointerGuard(e) {
    if (!active || e.button !== 0) return;
    if (e.type === "pointerdown") pressOwner = spaceHeld ? "page" : "picker";
    if (pressIsPage()) return;
    if (e.target === hostEl) return;
    // Not prevented: cancelling pointerdown would suppress the mousedown that
    // blocks focus and text selection below.
    e.stopImmediatePropagation();
  }

  // A drag the picker owns moves nothing on the page either.
  function onMoveGuard(e) {
    if (!active || (!pointerStart && !regionDrag)) return;
    if (e.target === hostEl) return;
    e.stopImmediatePropagation();
  }

  function onMouseDown(e) {
    if (!active || e.button !== 0) return;
    pressOwner = spaceHeld ? "page" : "picker";
    if (spaceHeld) return;
    e.preventDefault();
    if (e.target !== hostEl) {
      e.stopPropagation();
      e.stopImmediatePropagation();
    }
    cancelRegionDrag();
    // A press on a frame shield can still drag a region (it picks nothing);
    // one on a pin is the pin's, whose own listener clears this below.
    var target = targetFromEvent(e);
    pointerStart = target || e.target === hostEl
      ? { x: e.clientX, y: e.clientY, target: target }
      : null;
  }

  function onMouseUp(e) {
    if (!active || e.button !== 0 || pressIsPage()) return;
    if (e.target !== hostEl) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }
    var start = pointerStart;
    pointerStart = null;
    if (!start || spaceHeld) return;
    var dx = e.clientX - start.x;
    var dy = e.clientY - start.y;
    // A real drag is a region capture, never a pick.
    if (regionDrag || Math.sqrt(dx * dx + dy * dy) >= DRAG_THRESHOLD) {
      if (!regionDrag) startRegionDrag(start, e.clientX, e.clientY);
      regionDrag.x1 = e.clientX;
      regionDrag.y1 = e.clientY;
      endRegionDrag();
      scheduleRender();
      return;
    }
    if (!start.target) return;
    var target = hoverFromKeys && hoverEl && hoverEl.isConnected ? hoverEl : start.target;
    commitPick(target, { x: e.clientX, y: e.clientY }, e.shiftKey, e.altKey);
  }

  // ── A picture in this page's place ──────────────────────
  // The parent may show a picture of this page while the page goes on. Where
  // everything stands is noted with each one, so that a press on it picks what
  // stood there, however much moves or changes inside that, or nothing.
  var STILLS_KEPT = 3;
  // What isn't reached by then isn't noted, and so isn't picked.
  var NOTE_MS = 12;
  var MARKS_MAX = 400;
  var MARK_LOOK = [
    "zIndex", "border", "borderRadius", "background", "color", "font", "padding",
    "textAlign", "whiteSpace", "overflow", "textOverflow", "boxShadow"
  ];
  // The newest first: { still, bare, at: Map(element, place), pins: Map(id, box) }.
  // A place is { el, up, box, end, on, clear }: the place of the box around it,
  // its box before that picture was taken and after, whether it could be
  // pressed, and whether it was fully see-through.
  var stills = [];
  // The newest that the parent has without the marks: it cuts from that one.
  var bareStill = null;
  // The marks are off the page, and the parent shows them over its picture.
  var bare = false;

  function stillAt(number) {
    return stills.filter(function(known) { return known.still === number; })[0] || null;
  }

  function holds(r, p, by) {
    return Boolean(r) && p.x >= r.left - by && p.x < r.left + r.width + by &&
      p.y >= r.top - by && p.y < r.top + r.height + by;
  }

  // As it is drawn: what a shadow tree puts into its slots is inside those.
  function drawnChildren(el) {
    if (el.shadowRoot) return el.shadowRoot.children;
    var put = el.tagName === "SLOT" && el.assignedElements ? el.assignedElements() : [];
    return put.length > 0 ? put : el.children;
  }

  function seeThrough(el) {
    for (var cur = el; cur; cur = parentOf(cur)) {
      if (window.getComputedStyle(cur).opacity === "0") return true;
    }
    return false;
  }

  function takesPress(cs) {
    return cs.visibility !== "hidden" && cs.visibility !== "collapse" && cs.pointerEvents !== "none";
  }

  function notePlaces(still) {
    var size = viewportSize();
    var until = performance.now() + NOTE_MS;
    var note = { still: still, bare: bare, at: new Map(), pins: new Map() };
    var next = document.documentElement ? [{ el: document.documentElement, up: null, late: false }] : [];
    // What is out of sight comes last. It may still hold something that isn't.
    var late = [];
    for (var count = 1; next.length > 0 || late.length > 0; count++) {
      if (count % 64 === 0 && performance.now() > until) break;
      var one = next.pop() || late.pop();
      var el = one.el, up = one.up, r = visibleRect(el);
      if (el === hostEl) continue;
      if (r) {
        var sized = r.width > 0 && r.height > 0;
        var off = r.left >= size.width || r.top >= size.height || r.left + r.width <= 0 || r.top + r.height <= 0;
        if (sized && off && !one.late) { one.late = true; late.push(one); continue; }
        var cs = window.getComputedStyle(el);
        up = {
          el: el, up: up, box: r, end: r, on: sized && !off && takesPress(cs),
          clear: Boolean(up && up.clear) || cs.opacity === "0"
        };
        note.at.set(el, up);
      }
      var inside = drawnChildren(el);
      for (var i = inside.length - 1; i >= 0; i--) next.push({ el: inside[i], up: up, late: false });
    }
    for (var j = 0; j < pins.length; j++) {
      var box = pins[j].node && visibleRect(pins[j].node);
      if (box) note.pins.set(pins[j].id, box);
    }
    return note;
  }

  function markLook(style) {
    var look = {};
    for (var i = 0; i < MARK_LOOK.length; i++) {
      if (style[MARK_LOOK[i]]) look[MARK_LOOK[i]] = style[MARK_LOOK[i]];
    }
    return look;
  }

  // The marks in sight, for the parent to paint. A frame's shield shows nothing.
  function readMarks() {
    var size = viewportSize();
    var out = [];
    var own = hostRoot ? hostRoot.children : [];
    for (var i = 0; i < own.length && out.length < MARKS_MAX; i++) {
      var el = own[i];
      if (el.style.display === "none" || shields.some(function(shield) { return shield.node === el; })) continue;
      var r = el.getBoundingClientRect();
      if (r.left >= size.width || r.top >= size.height || r.left + r.width <= 0 || r.top + r.height <= 0) continue;
      out.push({
        box: { x: r.left, y: r.top, width: r.width, height: r.height },
        look: markLook(el.style),
        text: el.textContent
      });
    }
    return out;
  }

  function nextFrame(run) {
    if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(run);
    else setTimeout(run, 16);
  }

  function stand(still, off) {
    bare = off;
    if (!still) { stills = []; bareStill = null; }
    showHost("none");
    scheduleRender();
    // Drawn in the next frame, and there with the one after.
    nextFrame(function() {
      var marks = active ? readMarks() : [];
      var scroll = { x: window.scrollX || 0, y: window.scrollY || 0 };
      if (active && still) stills = [notePlaces(still)].concat(stills).slice(0, STILLS_KEPT);
      nextFrame(function() { postToParent("stood", { still: still, scroll: scroll, marks: marks }); });
    });
  }

  function standKept(still) {
    var known = stillAt(still);
    if (!known) return;
    known.at.forEach(function(place) { if (place.on) place.end = visibleRect(place.el); });
    if (known.bare) bareStill = known;
  }

  // In sight there, and not cut off by anything around it.
  function stoodAt(place, box, p, by) {
    return place.on && holds(box, p, by) && holds(clippedRect(place.el, box, place), p, by);
  }

  // Whether this is what stood there on the picture: it did, and nothing that
  // stood there with it has gone since, which could have been over it.
  function stoodThere(el, p, known) {
    var place = known.at.get(el);
    if (!place || !stoodAt(place, place.box, p, 1) || !stoodAt(place, place.end, p, 1)) return false;
    if (place.clear && !seeThrough(el)) return false;
    var around = new Set();
    for (var up = place; up; up = up.up) around.add(up.el);
    var there = true;
    known.at.forEach(function(other, node) {
      if (!there || other.clear || around.has(node)) return;
      if (!stoodAt(other, other.box, p, -1) && !stoodAt(other, other.end, p, -1)) return;
      there = holds(visibleRect(node), p, 1) && takesPress(window.getComputedStyle(node)) && !seeThrough(node);
    });
    return there;
  }

  // The same for a pin, and that no pin which stood there has gone.
  function pinsStoodThere(own, p, known) {
    var there = true;
    known.pins.forEach(function(box, id) {
      var pin = pins.filter(function(one) { return one.id === id; })[0];
      if (holds(box, p, -1) && !(pin && holds(visibleRect(pin.node), p, 1))) there = false;
    });
    return there && (!own || pins.some(function(pin) { return pin.node === own && holds(known.pins.get(pin.id), p, 1); }));
  }

  function pressAt(point, shift, alt, still) {
    var known = stillAt(still);
    var el = document.elementFromPoint(point.x, point.y);
    // A pin hears its own click; a frame's shield picks nothing.
    var own = el && el === hostEl ? hostRoot.elementFromPoint(point.x, point.y) || hostEl : null;
    for (var guard = 0; guard < 32 && el && el.shadowRoot; guard++) {
      var inner = el.shadowRoot.elementFromPoint(point.x, point.y);
      if (!inner || !el.shadowRoot.contains(inner)) break;
      el = inner;
    }
    if (el && known && pinsStoodThere(own, point, known)) {
      if (own) { own.click(); return; }
      if (stoodThere(el, point, known)) { commitPick(el, point, shift, alt); return; }
    }
    // The parent waits for an answer.
    postPicks("resolved");
  }

  function onClick(e) {
    if (!active || e.button !== 0 || pressIsPage()) return;
    if (e.target === hostEl) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onMouseMove(e) {
    if (!active || spaceHeld) return;
    if (pointerStart || regionDrag) {
      // The press ended where this page could not see it (outside the window).
      if ((e.buttons & 1) === 0) {
        if (regionDrag) {
          regionDrag.x1 = e.clientX;
          regionDrag.y1 = e.clientY;
          endRegionDrag();
        }
        pointerStart = null;
      } else if (regionDrag) {
        regionDrag.x1 = e.clientX;
        regionDrag.y1 = e.clientY;
        queueRegionDragMove();
        return;
      } else {
        var mx = e.clientX - pointerStart.x;
        var my = e.clientY - pointerStart.y;
        if (Math.sqrt(mx * mx + my * my) >= DRAG_THRESHOLD) {
          startRegionDrag(pointerStart, e.clientX, e.clientY);
          return;
        }
      }
    }
    // Chromium repeats the last position after a scroll; that must not undo a
    // hover moved with ↑/↓.
    if (hoverFromKeys && e.clientX === lastMousePos.x && e.clientY === lastMousePos.y) return;
    lastMousePos.x = e.clientX;
    lastMousePos.y = e.clientY;
    var target = targetFromEvent(e);
    if (!target) return;
    hoverFromKeys = false;
    if (target === hoverEl && !hoverFrame) return;
    hoverEl = target;
    hoverFrame = null;
    scheduleRender();
  }

  function onMouseOut(e) {
    if (!active || e.relatedTarget) return;
    hoverEl = null;
    hoverFrame = null;
    hoverFromKeys = false;
    scheduleRender();
  }

  function consume(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function isSpace(e) {
    return e.code === "Space" || e.key === " ";
  }

  function onKeyDown(e) {
    if (!active) return;
    // A key that confirms or cancels an input-method composition is the
    // composition's, never Annotate's.
    if (e.isComposing || e.keyCode === 229) return;
    if (isSpace(e)) {
      if (spaceHeld) { consume(e); return; }
      // Chords stay with the page and app; a focused page field types it.
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (pageOwnsTyping(deepActiveElement())) return;
      consume(e);
      setSpaceHeld(true);
      return;
    }
    // While Space is held every other key belongs to the page.
    if (spaceHeld) return;
    // A focused page text field keeps Escape too (it closes the field's own
    // suggestions); picking elsewhere hands the keys back.
    if (pageOwnsTyping(deepActiveElement())) return;
    if (e.key === "Escape") {
      consume(e);
      if (regionDrag) {
        pointerStart = null;
        cancelRegionDrag();
        scheduleRender();
        return;
      }
      // Picks and regions go in one step, then the mode.
      if (picks.length > 0 || regionsLive > 0) {
        if (picks.length > 0) {
          clearPicks();
          postPicks("escape");
          flushPicksPost();
          scheduleRender();
        }
        if (regionsLive > 0) postToParent("regions-escape");
        return;
      }
      deactivate();
      postToParent("exited");
      return;
    }
    if (regionsLive > 0) {
      var tool = regionKey(e);
      if (tool) {
        consume(e);
        postToParent("region-key", { key: tool });
        return;
      }
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      var direction = e.key === "ArrowUp" ? "up" : "down";
      if (stepSelection(direction, e.shiftKey, -1, e.shiftKey)) consume(e);
      return;
    }
    if (e.key === "Enter") {
      var target = hoverFrame ? null : hoverEl;
      if (!target || !target.isConnected) return;
      consume(e);
      var r = target.getBoundingClientRect();
      commitPick(target, { x: r.left + r.width / 2, y: r.top + r.height / 2 }, e.shiftKey, false);
    }
  }

  function onKeyUp(e) {
    if (!active) return;
    if (isSpace(e) && spaceHeld) {
      // Also stops a focused page button from activating on release.
      consume(e);
      setSpaceHeld(false);
      return;
    }
    if (e.key === "Shift") flushBatch();
  }

  // A Space release lost to another window must not leave picking paused.
  function onWindowBlur() {
    if (spaceHeld) setSpaceHeld(false);
  }

  // The keys of "Toggle Design Mode" when the person changed them: a press, or
  // null while it is off. Undefined for the standard ⌘+Shift+D.
  var toggleKeys;

  // That shortcut from inside the iframe — bubble to parent so the
  // global shortcut works when focus is in the page (e.g., user
  // is reading article content). Attached unconditionally so
  // entering Annotate from a cold page works.
  function onToggleRequestKey(e) {
    if (toggleKeys === null) return;
    if (toggleKeys
      ? e.shiftKey !== toggleKeys.shift || e.altKey !== toggleKeys.alt || e.metaKey !== toggleKeys.meta || e.ctrlKey !== toggleKeys.control
      : !e.shiftKey || e.altKey || !(e.metaKey || e.ctrlKey)) return;
    // A page field and an input method keep the chord (D13), as the app's
    // own text fields do.
    if (e.isComposing || e.keyCode === 229) return;
    if (pageOwnsTyping(deepActiveElement())) return;
    var wanted = toggleKeys || { key: "d", code: "KeyD" };
    var matches = /^[a-z]$/i.test(e.key) && /^[a-z]$/i.test(wanted.key)
      ? e.key.toLowerCase() === wanted.key.toLowerCase()
      : e.code === wanted.code && (!!toggleKeys || /^\\p{L}$/u.test(e.key));
    if (!matches) return;
    e.preventDefault();
    e.stopPropagation();
    postToParent("toggle-request");
  }

  // ── Activate / deactivate ──────────────────────────────
  var observer = null;
  var refreshTimer = null;
  var resting = false;
  function onMutations(records) {
    for (var i = 0; i < records.length; i++) {
      if (records[i].target !== hostEl) {
        forgetParts();
        scheduleRender();
        return;
      }
    }
  }

  function activate() {
    if (active) return;
    active = true;
    resting = false;
    forgetParts();
    window.addEventListener("pointerdown", onPointerGuard, true);
    window.addEventListener("pointerup", onPointerGuard, true);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("mouseup", onMouseUp, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("dblclick", onClick, true);
    window.addEventListener("mousemove", onMouseMove, true);
    window.addEventListener("pointermove", onMoveGuard, true);
    window.addEventListener("mousemove", onMoveGuard, true);
    document.addEventListener("mouseout", onMouseOut, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("scroll", scheduleRender, { capture: true, passive: true });
    window.addEventListener("resize", scheduleRender);
    lastScrollX = NaN;
    lastScrollY = NaN;
    applyCursor();
    ensureRoot();
    try {
      observer = new MutationObserver(onMutations);
      observer.observe(document.documentElement, {
        subtree: true, childList: true, attributes: true, characterData: true
      });
    } catch (e) { observer = null; }
    // CSS animations and transitions move elements without a DOM mutation.
    refreshTimer = setInterval(function() {
      if (!document.hidden && !resting && (picks.length > 0 || pins.length > 0)) scheduleRender();
    }, RESOLVE_RETRY_MS);
    scheduleRender();
  }

  // The page's own inline body cursor is restored on exit, not erased.
  var cursorBody = null;
  var savedCursor = "";
  var savedCursorPriority = "";
  function applyCursor() {
    if (cursorBody) return;
    try {
      cursorBody = document.body;
      savedCursor = cursorBody.style.getPropertyValue("cursor");
      savedCursorPriority = cursorBody.style.getPropertyPriority("cursor");
      cursorBody.style.setProperty("cursor", "crosshair", "important");
    } catch (e) { cursorBody = null; }
  }
  function restoreCursor() {
    if (!cursorBody) return;
    try {
      if (savedCursor) cursorBody.style.setProperty("cursor", savedCursor, savedCursorPriority);
      else cursorBody.style.removeProperty("cursor");
    } catch (e) { /* */ }
    cursorBody = null;
  }

  function deactivate() {
    if (!active) return;
    active = false;
    window.removeEventListener("pointerdown", onPointerGuard, true);
    window.removeEventListener("pointerup", onPointerGuard, true);
    window.removeEventListener("mousedown", onMouseDown, true);
    window.removeEventListener("mouseup", onMouseUp, true);
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("dblclick", onClick, true);
    window.removeEventListener("mousemove", onMouseMove, true);
    window.removeEventListener("pointermove", onMoveGuard, true);
    window.removeEventListener("mousemove", onMoveGuard, true);
    document.removeEventListener("mouseout", onMouseOut, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", onWindowBlur);
    window.removeEventListener("scroll", scheduleRender, true);
    window.removeEventListener("resize", scheduleRender);
    if (observer) { try { observer.disconnect(); } catch (e) { /* */ } observer = null; }
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    if (picksPostTimer) { clearTimeout(picksPostTimer); picksPostTimer = null; }
    clearPicks();
    clearPinLayers();
    forgetParts();
    pins = [];
    pinHighlightId = null;
    lastPinStatus = "";
    shields = [];
    hoverBox = null;
    hoverTab = null;
    hoverEl = null;
    hoverFrame = null;
    hoverFromKeys = false;
    pointerStart = null;
    regionDrag = null;
    regionsLive = 0;
    regionColors = [];
    showOverlaysAfterCapture();
    pressOwner = "";
    spaceHeld = false;
    bare = false;
    stills = [];
    bareStill = null;
    showHost("none");
    restoreCursor();
    removeRoot();
  }

  // ── Variant fork snapshot (Tier 2 matched rules + Tier 3 fallback) ──
  var ZEROS_ATTR = "data-Zeros";
  var PICKER_OVERLAY_ID = "__zeros_designmode_overlay__";
  var FORK_CSS_MAX_BYTES = 524288;
  var FORK_CSS_MAX_BYTES_LOCAL = 2097152;
  var FORK_HTML_MAX_BYTES = 4194304;
  var FORK_DOM_NODE_MAX = 10000;
  var FORK_CSS_COLLECT_MAX = FORK_CSS_MAX_BYTES_LOCAL + 1;
  var FORK_MOCK_IMAGE_MAX = 200;
  var FORK_MOCK_TEXT_MAX = 500;
  var FORK_BEHAVIOR_NODE_MAX = 5000;
  var FORK_BEHAVIOR_MAX = 1000;
  var FORK_SCRIPT_MAX = 250;
  var FORK_FALLBACK_PROPS = [
    "color","background-color","font-family","font-size","font-weight",
    "line-height","letter-spacing","text-align","padding","margin",
    "border","border-radius","display","flex-direction","justify-content",
    "align-items","gap","flex","flex-wrap","flex-grow","flex-shrink","flex-basis",
    "grid-template-columns","grid-template-rows","grid-column","grid-row",
    "position","top","left","right","bottom",
    "opacity","box-shadow","background-image","background-size",
    "background-position","background-repeat","overflow","overflow-x","overflow-y",
    "object-fit","aspect-ratio","transform","filter","backdrop-filter",
    "animation","animation-name","transition","clip-path","mask",
    "text-overflow","white-space","word-break","vertical-align"
  ];
  // Never bake fixed dimensions — they lock responsive reflow when
  // the variant iframe width changes.
  var FORK_SKIP_DIMENSION_PROPS = {
    "width": true, "height": true, "min-width": true, "min-height": true,
    "max-width": true, "max-height": true
  };

  function isLocalDevPage() {
    try {
      var h = location.hostname.toLowerCase();
      var ipv4 = h.match(/^127(?:\\.\\d{1,3}){3}$/);
      var validIpv4 = false;
      if (ipv4) {
        validIpv4 = h.split(".").every(function(part) {
          return Number(part) >= 0 && Number(part) <= 255;
        });
      }
      return (
        h === "localhost" ||
        validIpv4 ||
        h === "0.0.0.0" ||
        h === "::1" ||
        h === "[::1]" ||
        h.slice(-10) === ".localhost"
      );
    } catch (e) {
      return false;
    }
  }

  function selectorBaseTargetsSubtree(selector, root, inSubtree) {
    var sel = selector.trim();
    if (!sel || sel.charAt(0) === "@") return false;
    if (/^(html|body|:root|\\*)\\b/.test(sel)) return true;
    // Strip pseudo-classes/elements for matching — keep :hover/:focus rules.
    var base = sel.replace(/::?[a-zA-Z0-9_-]+(?:\\([^)]*\\))?/g, "").trim();
    if (!base) return false;
    try {
      var hits = document.querySelectorAll(base);
      for (var i = 0; i < hits.length; i++) {
        var hit = hits[i];
        if (inSubtree[hit]) return true;
        if (root.contains(hit)) return true;
      }
    } catch (e) { /* invalid selector */ }
    return false;
  }

  function resolveForkTarget(selector, index) {
    if (typeof index === "number" && index >= 0 && index < picks.length) {
      var fromList = picks[index].el;
      if (fromList && fromList.parentNode) return fromList;
    }
    if (selector) {
      try {
        var found = document.querySelector(selector);
        if (found) return found;
      } catch (e) { /* invalid selector */ }
    }
    if (picks.length > 0) {
      var last = picks[picks.length - 1].el;
      if (last && last.parentNode) return last;
    }
    return null;
  }

  function extractMockData(el) {
    var images = [];
    var texts = [];
    var imgs = el.querySelectorAll("img");
    for (var i = 0; i < imgs.length && images.length < FORK_MOCK_IMAGE_MAX; i++) {
      if (imgs[i].src && imgs[i].src.length <= 8192) images.push(imgs[i].src);
    }
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    var node;
    while (texts.length < FORK_MOCK_TEXT_MAX && (node = walker.nextNode())) {
      var t = node.textContent ? node.textContent.trim() : "";
      if (t.length > 0) texts.push(t.slice(0, 8192));
    }
    return { images: images, texts: texts };
  }

  function sanitizeSnapshotHtml(html) {
    var wrap = document.createElement("div");
    wrap.innerHTML = html;
    var scripts = wrap.querySelectorAll("script");
    for (var i = 0; i < scripts.length; i++) scripts[i].remove();
    var all = wrap.querySelectorAll("*");
    for (var j = 0; j < all.length; j++) {
      var el = all[j];
      var attrs = Array.from(el.attributes);
      for (var k = 0; k < attrs.length; k++) {
        if (attrs[k].name.indexOf("on") === 0) el.removeAttribute(attrs[k].name);
      }
    }
    var zerosNodes = wrap.querySelectorAll("[" + ZEROS_ATTR + "]");
    for (var z = 0; z < zerosNodes.length; z++) zerosNodes[z].remove();
    var overlays = wrap.querySelectorAll("#" + PICKER_OVERLAY_ID);
    for (var o = 0; o < overlays.length; o++) overlays[o].remove();
    return wrap.innerHTML;
  }

  function absolutifyUrls(html, baseUrl) {
    var parser = new DOMParser();
    var doc = parser.parseFromString("<body>" + html + "</body>", "text/html");
    var body = doc.body;
    var media = body.querySelectorAll("img[src], video[src], source[src], audio[src], picture source[src]");
    for (var i = 0; i < media.length; i++) {
      var src = media[i].getAttribute("src");
      if (src && src.indexOf("data:") !== 0 && src.indexOf("http") !== 0) {
        try { media[i].setAttribute("src", new URL(src, baseUrl).href); } catch (e) { /* */ }
      }
    }
    var posters = body.querySelectorAll("video[poster]");
    for (var p = 0; p < posters.length; p++) {
      var poster = posters[p].getAttribute("poster");
      if (poster && poster.indexOf("data:") !== 0 && poster.indexOf("http") !== 0) {
        try { posters[p].setAttribute("poster", new URL(poster, baseUrl).href); } catch (e) { /* */ }
      }
    }
    var svgRefs = body.querySelectorAll("image, use");
    for (var r = 0; r < svgRefs.length; r++) {
      var hrefAttr = svgRefs[r].hasAttribute("href") ? "href" : "xlink:href";
      var hrefVal = svgRefs[r].getAttribute(hrefAttr);
      if (hrefVal && !hrefVal.startsWith("#") && hrefVal.indexOf("data:") !== 0 && hrefVal.indexOf("http") !== 0) {
        try { svgRefs[r].setAttribute(hrefAttr, new URL(hrefVal, baseUrl).href); } catch (e) { /* */ }
      }
    }
    var srcsets = body.querySelectorAll("img[srcset]");
    for (var s = 0; s < srcsets.length; s++) {
      var srcset = srcsets[s].getAttribute("srcset");
      if (!srcset) continue;
      var fixed = srcset.replace(/(\\S+)(\\s+\\S+)?/g, function(_, url, descriptor) {
        if (url.indexOf("data:") === 0 || url.indexOf("http") === 0) return _;
        try { return new URL(url, baseUrl).href + (descriptor || ""); } catch (e) { return _; }
      });
      srcsets[s].setAttribute("srcset", fixed);
    }
    var styled = body.querySelectorAll("[style]");
    for (var st = 0; st < styled.length; st++) {
      var style = styled[st].getAttribute("style") || "";
      var fixedStyle = style.replace(/url\\(["']?([^"')]+)["']?\\)/g, function(match, url) {
        if (url.indexOf("data:") === 0 || url.indexOf("http") === 0) return match;
        try { return 'url("' + new URL(url, baseUrl).href + '")'; } catch (e) { return match; }
      });
      styled[st].setAttribute("style", fixedStyle);
    }
    return body.innerHTML;
  }

  function collectSubtreeNodes(root) {
    var nodes = [root];
    var desc = root.querySelectorAll("*");
    for (var i = 0; i < desc.length; i++) nodes.push(desc[i]);
    return nodes;
  }

  function subtreeSetFromRoot(root) {
    var set = Object.create(null);
    var nodes = collectSubtreeNodes(root);
    for (var i = 0; i < nodes.length; i++) set[nodes[i]] = true;
    return set;
  }

  function selectorAffectsSubtree(selector, root, inSubtree) {
    return selectorBaseTargetsSubtree(selector, root, inSubtree);
  }

  function collectMatchedCssRules(root) {
    var inSubtree = subtreeSetFromRoot(root);
    var matched = [];
    var seen = Object.create(null);
    var fontFace = [];
    var keyframes = [];

    function pushUnique(list, text) {
      if (!text || seen[text]) return;
      seen[text] = true;
      list.push(text);
    }

    function walkRules(rules, rootEl) {
      for (var i = 0; i < rules.length; i++) {
        var rule = rules[i];
        if (!rule) continue;
        if (rule.type === CSSRule.STYLE_RULE && rule.selectorText) {
          var parts = rule.selectorText.split(",");
          for (var p = 0; p < parts.length; p++) {
            if (selectorAffectsSubtree(parts[p], rootEl, inSubtree)) {
              pushUnique(matched, rule.cssText);
              break;
            }
          }
        } else if (rule.type === CSSRule.MEDIA_RULE && rule.cssRules) {
          var anyMedia = false;
          for (var j = 0; j < rule.cssRules.length; j++) {
            var mr = rule.cssRules[j];
            if (mr.type === CSSRule.STYLE_RULE && mr.selectorText) {
              var mParts = mr.selectorText.split(",");
              for (var mp = 0; mp < mParts.length; mp++) {
                if (selectorAffectsSubtree(mParts[mp], rootEl, inSubtree)) {
                  anyMedia = true;
                  break;
                }
              }
            }
            if (anyMedia) break;
          }
          // Include the full @media block so sibling rules in the
          // same breakpoint cascade correctly (Tailwind, etc.).
          if (anyMedia) {
            pushUnique(matched, rule.cssText);
          }
        } else if (rule.type === CSSRule.LAYER_RULE && rule.cssRules) {
          walkRules(rule.cssRules, rootEl);
        } else if (rule.type === CSSRule.SUPPORTS_RULE && rule.cssRules) {
          var anySupports = false;
          for (var sj = 0; sj < rule.cssRules.length; sj++) {
            var sr = rule.cssRules[sj];
            if (sr.type === CSSRule.STYLE_RULE && sr.selectorText) {
              var sParts = sr.selectorText.split(",");
              for (var sp = 0; sp < sParts.length; sp++) {
                if (selectorAffectsSubtree(sParts[sp], rootEl, inSubtree)) {
                  anySupports = true;
                  break;
                }
              }
            }
            if (anySupports) break;
          }
          if (anySupports) {
            pushUnique(matched, rule.cssText);
          } else {
            walkRules(rule.cssRules, rootEl);
          }
        } else if (rule.cssRules && rule.type === 18) {
          // CSSContainerRule — include full block when any inner rule hits.
          var anyContainer = false;
          for (var cj = 0; cj < rule.cssRules.length; cj++) {
            var cr = rule.cssRules[cj];
            if (cr.type === CSSRule.STYLE_RULE && cr.selectorText) {
              var cParts = cr.selectorText.split(",");
              for (var cp = 0; cp < cParts.length; cp++) {
                if (selectorAffectsSubtree(cParts[cp], rootEl, inSubtree)) {
                  anyContainer = true;
                  break;
                }
              }
            }
            if (anyContainer) break;
          }
          if (anyContainer) {
            pushUnique(matched, rule.cssText);
          }
        } else if (rule.type === CSSRule.FONT_FACE_RULE) {
          pushUnique(fontFace, rule.cssText);
        } else if (rule.type === CSSRule.KEYFRAMES_RULE) {
          pushUnique(keyframes, rule.cssText);
        }
      }
    }

    for (var s = 0; s < document.styleSheets.length; s++) {
      try {
        walkRules(document.styleSheets[s].cssRules, root);
      } catch (e) { /* cross-origin */ }
    }
    if (document.adoptedStyleSheets && document.adoptedStyleSheets.length > 0) {
      for (var a = 0; a < document.adoptedStyleSheets.length; a++) {
        try {
          walkRules(document.adoptedStyleSheets[a].cssRules, root);
        } catch (e) { /* */ }
      }
    }
    if (matched.length === 0) {
      var styles = document.querySelectorAll("style");
      for (var t = 0; t < styles.length; t++) {
        var text = styles[t].textContent;
        if (text && !styles[t].hasAttribute("data-Zeros-variant-css")) {
          pushUnique(matched, text);
        }
      }
    }
    return fontFace.concat(keyframes).concat(matched).join("\\n");
  }

  function collectRootThemeVariables() {
    try {
      var rootStyle = window.getComputedStyle(document.documentElement);
      var parts = [];
      var byteCount = 0;
      for (var i = 0; i < rootStyle.length && byteCount < 131072; i++) {
        var name = rootStyle[i];
        if (name.indexOf("--") === 0) {
          var val = rootStyle.getPropertyValue(name);
          if (val) {
            var declaration = name + ":" + val;
            var remaining = Math.max(0, 131072 - byteCount);
            var cappedDeclaration = declaration.slice(0, remaining);
            parts.push(cappedDeclaration);
            byteCount += cappedDeclaration.length + 1;
          }
        }
      }
      if (parts.length === 0) return "";
      return ":root{" + parts.join(";") + "}";
    } catch (e) {
      return "";
    }
  }

  function prepareResponsiveClone(cloneRoot) {
    if (!cloneRoot || !cloneRoot.style) return;
    cloneRoot.style.removeProperty("width");
    cloneRoot.style.removeProperty("height");
    cloneRoot.style.removeProperty("max-width");
    cloneRoot.style.removeProperty("min-width");
    cloneRoot.style.width = "100%";
    cloneRoot.style.maxWidth = "100%";
  }

  function wrapWithAncestorContext(el, clone) {
    var current = clone;
    var parent = el.parentElement;
    var depth = 0;
    while (parent && depth < 3 && parent !== document.body && parent !== document.documentElement) {
      var wrapper = document.createElement("div");
      try {
        var cs = window.getComputedStyle(parent);
        var parts = ["width:100%", "box-sizing:border-box"];
        if (cs.display && cs.display !== "inline") {
          parts.push("display:" + cs.display);
        }
        if (cs.display === "flex" || cs.display === "inline-flex") {
          parts.push("flex-direction:" + cs.flexDirection);
          parts.push("align-items:" + cs.alignItems);
          parts.push("justify-content:" + cs.justifyContent);
          parts.push("flex-wrap:" + cs.flexWrap);
          if (cs.gap && cs.gap !== "normal" && cs.gap !== "0px") {
            parts.push("gap:" + cs.gap);
          }
        }
        if (cs.display === "grid" || cs.display === "inline-grid") {
          parts.push("grid-template-columns:" + cs.gridTemplateColumns);
          if (cs.gap && cs.gap !== "normal" && cs.gap !== "0px") {
            parts.push("gap:" + cs.gap);
          }
        }
        wrapper.setAttribute("style", parts.join(";"));
        if (parent.className && typeof parent.className === "string") {
          wrapper.className = parent.className;
        }
      } catch (e) {
        wrapper.setAttribute("style", "width:100%");
      }
      wrapper.appendChild(current);
      current = wrapper;
      parent = parent.parentElement;
      depth++;
    }
    return current;
  }

  function prepareForkTargetAsync(el) {
    return new Promise(function(resolve) {
      try {
        el.scrollIntoView({ block: "center", inline: "nearest" });
      } catch (e) { /* */ }
      var pending = [];
      var imgs = el.querySelectorAll("img");
      for (var i = 0; i < imgs.length && i < FORK_MOCK_IMAGE_MAX; i++) {
        try { imgs[i].loading = "eager"; } catch (e) { /* */ }
        var lazySrc =
          imgs[i].getAttribute("data-src") ||
          imgs[i].getAttribute("data-lazy-src") ||
          imgs[i].getAttribute("data-original");
        if (lazySrc && !imgs[i].getAttribute("src")) {
          imgs[i].setAttribute("src", lazySrc);
        }
        if (!imgs[i].complete) {
          pending.push(new Promise(function(res) {
            imgs[i].addEventListener("load", res, { once: true });
            imgs[i].addEventListener("error", res, { once: true });
          }));
        }
      }
      var videos = el.querySelectorAll("video");
      for (var v = 0; v < videos.length && v < FORK_MOCK_IMAGE_MAX; v++) {
        try {
          videos[v].preload = "auto";
          var playPromise = videos[v].play();
          if (playPromise && playPromise.then) {
            pending.push(playPromise.catch(function() {}));
          }
        } catch (e) { /* autoplay blocked */ }
      }
      var done = function() { resolve(); };
      var timer = setTimeout(done, 3500);
      if (pending.length === 0) {
        clearTimeout(timer);
        setTimeout(done, 80);
        return;
      }
      Promise.all(pending).then(function() {
        clearTimeout(timer);
        setTimeout(done, 120);
      }).catch(function() {
        clearTimeout(timer);
        done();
      });
    });
  }

  // Style the pair while cloning. A shadow wrapper or a replaced canvas
  // can put every following element at a different index in the copy.
  function copyComputedStyle(source, clone, context) {
    var root = source === context.root;
    if (context.localDev && !root && source.classList.length && source.children.length) return;
    var cs = window.getComputedStyle(source);
    var parts = [];
    for (var p = 0; p < FORK_FALLBACK_PROPS.length; p++) {
      var prop = FORK_FALLBACK_PROPS[p];
      if ((root || context.localDev) && FORK_SKIP_DIMENSION_PROPS[prop]) continue;
      var val = cs.getPropertyValue(prop);
      if (!val || val === "none" || val === "normal" || val === "auto" || val === "0px") continue;
      parts.push(prop + ":" + val);
    }
    if (!parts.length) return;
    var existing = clone.getAttribute("style");
    clone.setAttribute("style", (existing ? existing + ";" : "") + parts.join(";"));
  }

  // Normally the copied stylesheet draws these. If a sheet is unreadable,
  // keep generated content in CSS too. A real child changes flex and grid
  // gaps and which element matches :first-child.
  function copyPseudoRules(source, clone, rules) {
    var id = rules.length;
    for (var pseudo of ["::before", "::after"]) {
      var cs = window.getComputedStyle(source, pseudo);
      if (!cs.content || cs.content === "none" || cs.content === "normal") continue;
      var style = document.createElement("span").style;
      for (var prop of FORK_FALLBACK_PROPS.concat(["width", "height", "content"])) {
        style.setProperty(prop, cs.getPropertyValue(prop));
      }
      clone.setAttribute("data-capture-pseudo", id);
      rules.push(":where([data-capture-pseudo='" + id + "'])" + pseudo + "{" + style.cssText + "}");
    }
  }

  function cloneNodeWithShadow(source, context) {
    if (!source || source.nodeType !== 1) {
      return source ? source.cloneNode(true) : null;
    }
    var clone = source.cloneNode(false);
    try {
      copyComputedStyle(source, clone, context);
      if (context.pseudoRules) copyPseudoRules(source, clone, context.pseudoRules);
    } catch (e) { /* keep the original attributes if styles are unavailable */ }
    if (source.shadowRoot) {
      var shadowHost = document.createElement("div");
      shadowHost.setAttribute("data-zeros-shadow-root", "");
      var shadowKids = source.shadowRoot.childNodes;
      for (var s = 0; s < shadowKids.length; s++) {
        var sk = shadowKids[s];
        if (sk.nodeType === 1) {
          shadowHost.appendChild(cloneNodeWithShadow(sk, context));
        } else if (sk.nodeType === 3) {
          shadowHost.appendChild(sk.cloneNode(true));
        }
      }
      clone.appendChild(shadowHost);
    }
    var kids = source.childNodes;
    for (var c = 0; c < kids.length; c++) {
      var child = kids[c];
      if (child.nodeType === 1) {
        clone.appendChild(cloneNodeWithShadow(child, context));
      } else if (child.nodeType === 3) {
        clone.appendChild(child.cloneNode(true));
      }
    }
    return clone;
  }

  function dumpAllRules(rules, out, seen, budget) {
    if (!rules || budget.bytes >= FORK_CSS_COLLECT_MAX) return;
    for (var i = 0; i < rules.length && budget.bytes < FORK_CSS_COLLECT_MAX; i++) {
      var rule = rules[i];
      if (!rule) continue;
      if (rule.cssText && !seen[rule.cssText]) {
        seen[rule.cssText] = true;
        var remaining = FORK_CSS_COLLECT_MAX - budget.bytes;
        var cssText = rule.cssText.slice(0, remaining);
        out.push(cssText);
        budget.bytes += cssText.length + 1;
      }
      if (rule.cssRules) dumpAllRules(rule.cssRules, out, seen, budget);
    }
  }

  function collectFullAccessibleStylesheets() {
    var out = [];
    var seen = Object.create(null);
    var budget = { bytes: 0 };
    for (var s = 0; s < document.styleSheets.length && budget.bytes < FORK_CSS_COLLECT_MAX; s++) {
      try {
        dumpAllRules(document.styleSheets[s].cssRules, out, seen, budget);
      } catch (e) { /* cross-origin */ }
    }
    if (document.adoptedStyleSheets && document.adoptedStyleSheets.length > 0) {
      for (var a = 0; a < document.adoptedStyleSheets.length && budget.bytes < FORK_CSS_COLLECT_MAX; a++) {
        try {
          dumpAllRules(document.adoptedStyleSheets[a].cssRules, out, seen, budget);
        } catch (e) { /* */ }
      }
    }
    var styles = document.querySelectorAll("style");
    for (var t = 0; t < styles.length && budget.bytes < FORK_CSS_COLLECT_MAX; t++) {
      var text = styles[t].textContent;
      if (text && !styles[t].hasAttribute("data-Zeros-variant-css") && !seen[text]) {
        seen[text] = true;
        var remaining = FORK_CSS_COLLECT_MAX - budget.bytes;
        var cappedText = text.slice(0, remaining);
        out.push(cappedText);
        budget.bytes += cappedText.length + 1;
      }
    }
    return out.join("\\n");
  }

  function collectCssForFork(root) {
    var theme = collectRootThemeVariables();
    var body = "";
    if (isLocalDevPage()) {
      body = collectFullAccessibleStylesheets();
    } else {
      body = collectMatchedCssRules(root);
    }
    if (theme && body) return theme + "\\n" + body;
    return theme || body;
  }

  function capCssPayload(css, localDev) {
    var max = localDev ? FORK_CSS_MAX_BYTES_LOCAL : FORK_CSS_MAX_BYTES;
    if (css.length <= max) {
      return { css: css, truncated: false };
    }
    return {
      css: css.slice(0, max) + "\\n/* Zeros: CSS truncated at " + max + " bytes */",
      truncated: true
    };
  }

  function collectExternalStylesheetLinks() {
    var links = [];
    var els = document.querySelectorAll('link[rel="stylesheet"]');
    for (var i = 0; i < els.length && links.length < 100; i++) {
      var href = els[i].getAttribute("href");
      if (href) {
        try {
          var absolute = new URL(href, location.href).href;
          if (absolute.length <= 8192) links.push(absolute);
        } catch (e) {
          if (href.length <= 8192) links.push(href);
        }
      }
    }
    return links;
  }

  function inlineRasterMedia(originalRoot, cloneRoot) {
    var origCanvases = originalRoot.querySelectorAll("canvas");
    var cloneCanvases = cloneRoot.querySelectorAll("canvas");
    for (var i = 0; i < origCanvases.length && i < cloneCanvases.length; i++) {
      try {
        var dataUrl = origCanvases[i].toDataURL("image/png");
        var img = document.createElement("img");
        img.src = dataUrl;
        var style = cloneCanvases[i].getAttribute("style");
        if (style) img.setAttribute("style", style);
        if (cloneCanvases[i].className) img.className = cloneCanvases[i].className;
        if (cloneCanvases[i].width) img.width = cloneCanvases[i].width;
        if (cloneCanvases[i].height) img.height = cloneCanvases[i].height;
        if (cloneCanvases[i].parentNode) {
          cloneCanvases[i].parentNode.replaceChild(img, cloneCanvases[i]);
        }
      } catch (e) { /* tainted canvas / WebGL */ }
    }
    var origVideos = originalRoot.querySelectorAll("video");
    var cloneVideos = cloneRoot.querySelectorAll("video");
    for (var v = 0; v < origVideos.length && v < cloneVideos.length; v++) {
      try {
        var video = origVideos[v];
        if (video.readyState < 2) continue;
        var c = document.createElement("canvas");
        c.width = video.videoWidth || video.clientWidth;
        c.height = video.videoHeight || video.clientHeight;
        if (c.width === 0 || c.height === 0) continue;
        c.getContext("2d").drawImage(video, 0, 0);
        cloneVideos[v].setAttribute("poster", c.toDataURL("image/png"));
        cloneVideos[v].removeAttribute("autoplay");
        cloneVideos[v].removeAttribute("loop");
      } catch (e) { /* cross-origin video */ }
    }
  }

  function inferScriptKind(url) {
    var u = url.toLowerCase();
    if (u.indexOf("gsap") >= 0) return "gsap";
    if (u.indexOf("framer") >= 0 || u.indexOf("motion") >= 0) return "framer-motion";
    if (u.indexOf("three") >= 0) return "three";
    if (u.indexOf("lottie") >= 0) return "lottie";
    if (u.indexOf("react") >= 0) return "react";
    return "unknown";
  }

  function extractBehaviorManifest(root) {
    var behaviors = [];
    var scriptRefs = [];
    var platformHints = [];
    var seenScript = Object.create(null);
    var behSeen = Object.create(null);

    if (document.querySelector("[data-framer-component-type], [data-framer-name], [data-framer-root]")) {
      platformHints.push("framer");
    }
    if (document.querySelector("[data-reactroot], [data-react-root]") || document.getElementById("__next")) {
      platformHints.push("react");
    }
    try {
      if (/framer\\.(website|app|usercontent)/.test(location.hostname)) {
        platformHints.push("framer-host");
      }
    } catch (e) { /* */ }

    var scripts = document.querySelectorAll("script[src]");
    for (var si = 0; si < scripts.length && scriptRefs.length < FORK_SCRIPT_MAX; si++) {
      var src = scripts[si].getAttribute("src");
      if (!src) continue;
      try { src = new URL(src, location.href).href; } catch (e) { /* keep raw */ }
      if (seenScript[src]) continue;
      seenScript[src] = true;
      scriptRefs.push({
        url: src,
        kind: inferScriptKind(src),
        async: scripts[si].hasAttribute("async"),
        defer: scripts[si].hasAttribute("defer")
      });
    }

    function pushBehavior(entry) {
      if (behaviors.length >= FORK_BEHAVIOR_MAX) return;
      var key = entry.kind + "|" + entry.selector;
      if (behSeen[key]) return;
      behSeen[key] = true;
      behaviors.push(entry);
    }

    var nodes = [root];
    var desc = root.querySelectorAll("*");
    for (var di = 0; di < desc.length && nodes.length < FORK_BEHAVIOR_NODE_MAX; di++) {
      nodes.push(desc[di]);
    }

    for (var ni = 0; ni < nodes.length; ni++) {
      var node = nodes[ni];
      if (!node || node.nodeType !== 1) continue;
      var tag = node.tagName.toLowerCase();
      var sel = buildSelector(node);

      if (tag === "canvas") {
        var glKind = "canvas-2d";
        try {
          var gl = node.getContext("webgl2") || node.getContext("webgl") || node.getContext("experimental-webgl");
          if (gl) glKind = "webgl";
        } catch (e) { /* */ }
        pushBehavior({
          kind: glKind === "webgl" ? "webgl-loop" : "canvas-raster",
          selector: sel,
          confidence: "high",
          detail: glKind,
          frozenSnapshot: "png"
        });
        continue;
      }

      try {
        if (node._gsap || (window.gsap && typeof window.gsap.getTweensOf === "function" && window.gsap.getTweensOf(node).length > 0)) {
          pushBehavior({
            kind: "gsap",
            selector: sel,
            confidence: "high",
            frozenSnapshot: "none"
          });
        }
      } catch (e) { /* */ }

      var framerAttr = node.getAttribute("data-framer-name") || node.getAttribute("data-framer-component-type");
      if (framerAttr || node.hasAttribute("data-projection-id")) {
        pushBehavior({
          kind: "framer-motion",
          selector: sel,
          confidence: framerAttr ? "high" : "medium",
          detail: framerAttr,
          frozenSnapshot: "none"
        });
      }

      if (tag === "lottie-player" || tag === "dotlottie-player" || (node.classList && node.classList.contains("lottie"))) {
        pushBehavior({
          kind: "lottie",
          selector: sel,
          confidence: "high",
          frozenSnapshot: "none"
        });
      }

      if (tag === "animate" || tag === "animatetransform" || tag === "animatemotion") {
        pushBehavior({
          kind: "svg-animation",
          selector: sel,
          confidence: "high",
          frozenSnapshot: "none"
        });
      }

      if (tag === "video") {
        pushBehavior({
          kind: "video-playback",
          selector: sel,
          confidence: "high",
          frozenSnapshot: "poster"
        });
      }

      if (tag === "input" || tag === "select" || tag === "textarea" || tag === "button" ||
          tag === "details" || node.getAttribute("role") === "button" ||
          node.getAttribute("role") === "combobox" || node.hasAttribute("contenteditable")) {
        pushBehavior({
          kind: "interactive-widget",
          selector: sel,
          confidence: "medium",
          detail: tag,
          frozenSnapshot: "none"
        });
      }

      var reactKey = null;
      for (var key in node) {
        if (key.indexOf("__reactFiber") === 0 || key.indexOf("__reactInternalInstance") === 0) {
          reactKey = key;
          break;
        }
      }
      if (reactKey) {
        pushBehavior({
          kind: "react-component",
          selector: sel,
          confidence: "medium",
          frozenSnapshot: "none"
        });
      }
    }

    var liveKinds = ["gsap", "framer-motion", "webgl-loop", "lottie", "svg-animation", "video-playback", "react-component"];
    var needsLive = false;
    for (var li = 0; li < behaviors.length; li++) {
      if (liveKinds.indexOf(behaviors[li].kind) >= 0) {
        needsLive = true;
        break;
      }
    }

    return {
      formatVersion: 1,
      runtimeMode: needsLive ? "static-with-live-layer" : "static",
      behaviors: behaviors,
      scriptRefs: scriptRefs,
      platformHints: platformHints,
      sourceUrl: location.href
    };
  }

  function captureComponentFork(el) {
    if (!el || !el.parentNode) return null;
    var localDev = isLocalDevPage();
    var unreadable = Array.from(document.styleSheets).some(function(sheet) {
      try { return !sheet.cssRules; } catch (e) { return true; }
    });
    var pseudoRules = unreadable ? [] : null;
    var clone = cloneNodeWithShadow(el, { root: el, localDev: localDev && !unreadable, pseudoRules: pseudoRules });
    if (!clone) return null;
    inlineRasterMedia(el, clone);
    if (el === document.body) {
      // Fragment parsing drops a body tag. Keep its computed background and
      // padding inside the frame, and clear the padding on the host below.
      var pageRoot = document.createElement("div");
      pageRoot.style.cssText = clone.style.cssText;
      pageRoot.style.boxSizing = "border-box";
      pageRoot.style.minHeight = el.offsetHeight + "px";
      while (clone.firstChild) pageRoot.appendChild(clone.firstChild);
      clone = pageRoot;
    } else {
      prepareResponsiveClone(clone);
    }
    var wrapped = wrapWithAncestorContext(el, clone);
    var mockData = extractMockData(el);
    var tempDiv = document.createElement("div");
    tempDiv.appendChild(wrapped);
    var rawHtml = sanitizeSnapshotHtml(tempDiv.innerHTML);
    var baseUrl = location.href;
    var html = absolutifyUrls(rawHtml, baseUrl);
    // Prevent a single pathological component from monopolizing the renderer
    // or flooding the cross-frame message bus. The caller surfaces this as a
    // failed capture and leaves the existing variant untouched.
    if (html.length > FORK_HTML_MAX_BYTES) return null;
    var cssBody = collectCssForFork(el);
    if (el === document.body) cssBody += "\\nbody{margin:0!important;padding:0!important}";
    if (pseudoRules && pseudoRules.length) cssBody = pseudoRules.join("\\n") + "\\n" + cssBody;
    var externalLinks = collectExternalStylesheetLinks();
    var linkTags = externalLinks.map(function(href) {
      return '@import url("' + href + '");';
    }).join("\\n");
    var cssRaw = linkTags ? linkTags + "\\n" + cssBody : cssBody;
    var capped = capCssPayload(cssRaw, localDev);
    var contentHeight = el.offsetHeight || el.scrollHeight || 0;
    var contentWidth = el.offsetWidth || el.scrollWidth || 0;
    return {
      html: html,
      css: capped.css,
      cssTruncated: capped.truncated,
      extractionMode: localDev ? "precision-local" : "matched",
      sourceSelector: buildSelector(el),
      sourceOuterHTML: (el.outerHTML || "").slice(0, 1000000),
      contentHeight: contentHeight,
      contentWidth: contentWidth,
      mockData: mockData,
      componentName: detectComponentName(el),
      behaviorManifest: extractBehaviorManifest(el)
    };
  }

  function runPrecisionForkCapture(selector, index) {
    var target = resolveForkTarget(selector, index);
    if (!target) return Promise.resolve(null);
    // Cloning and computing styles are necessarily synchronous DOM work. Reject
    // pathological subtrees before starting so the 20 s parent timeout is a
    // real safety net rather than a timer that cannot fire while JS is blocked.
    if (target.querySelectorAll("*").length > FORK_DOM_NODE_MAX) {
      return Promise.resolve(null);
    }
    return prepareForkTargetAsync(target).then(function() {
      try {
        return captureComponentFork(target);
      } catch (e) {
        return null;
      }
    }).catch(function() {
      return null;
    });
  }

  // ── Parent → picker message bus ─────────────────────────
  function onParentMessage(ev) {
    // Same-origin parent only — postMessage from any frame is
    // technically possible, but our parent IS the picker's owner
    // and the only sender we trust.
    if (ev.source !== parentWindow) return;
    var d = ev.data;
    if (!d || typeof d.type !== "string") return;
    if (d.type.indexOf(MSG_PREFIX) !== 0) return;
    var op = d.type.slice(MSG_PREFIX.length);
    if (op === "activate") {
      if (dragBox) removeLayer(dragBox);
      dragSizeLook = d.dragSize && typeof d.dragSize === "object" ? d.dragSize : null;
      activate();
    }
    else if (op === "rest") {
      resting = d.on === true;
      if (active && !resting) scheduleRender();
      // Nobody heard where they stand while the page was out of sight.
      if (active && !resting && picks.length > 0) postPicks("resolved");
    }
    else if (op === "toggle-keys") toggleKeys = d.keys;
    else if (op === "deactivate") deactivate();
    else if (op === "clear-selections") {
      // The parent dismissed its selection UI; it already knows, so no echo.
      clearPicks();
      scheduleRender();
    }
    else if (op === "remove-selection-at" && typeof d.index === "number") {
      // Picks mirror the parent's selectedElements order.
      removePickAt(Math.floor(d.index));
      scheduleRender();
    }
    else if (op === "set-picks") {
      if (active) setPicks(d.picks);
    }
    else if (op === "flush-batch") {
      // Parent forwarded a Shift release that landed outside the
      // iframe (e.g., focus was in the React chrome when user
      // lifted Shift). Flush any pending batch we accumulated.
      flushBatch();
    }
    else if (op === "press-at") {
      if (!active || spaceHeld || typeof d.x !== "number" || typeof d.y !== "number") return;
      pressAt({ x: d.x, y: d.y }, d.shift === true, d.alt === true, d.still);
    }
    else if (op === "stand") {
      if (typeof d.still === "number") stand(d.still, d.bare === true);
    }
    else if (op === "stand-kept") standKept(d.still);
    else if (op === "move-pick") {
      if (!active || spaceHeld) return;
      if (d.direction !== "up" && d.direction !== "down") return;
      var index = typeof d.index === "number" && isFinite(d.index) ? Math.floor(d.index) : -1;
      stepSelection(d.direction, d.add === true, index, false);
    }
    else if (op === "space-hold") {
      if (active && typeof d.held === "boolean") setSpaceHeld(d.held);
    }
    else if (op === "light-pick") {
      litPick = typeof d.index === "number" && isFinite(d.index) ? Math.floor(d.index) : -1;
      scheduleRender();
    }
    else if (op === "set-pins") {
      clearPinLayers();
      pins = readPins(d.pins);
      lastPinStatus = "";
      scheduleRender();
    }
    else if (op === "highlight-pin") {
      pinHighlightId = typeof d.id === "string" ? d.id : null;
      scheduleRender();
    }
    else if (op === "set-regions") {
      var live = Number(d.live);
      regionsLive = isFinite(live) && live > 0 ? Math.min(Math.floor(live), 1000) : 0;
      regionColors = readRegionColors(d.colors);
    }
    else if (op === "capture-prepare") {
      if (!active) return;
      var captureId = typeof d.requestId === "string" ? d.requestId.slice(0, 128) : "";
      var cr = d.rect;
      if (!captureId || !cr || typeof cr !== "object" ||
          !isFinite(cr.x) || !isFinite(cr.y) || !isFinite(cr.width) || !isFinite(cr.height)) return;
      prepareCapture(captureId, {
        x: Number(cr.x), y: Number(cr.y),
        width: Math.max(0, Number(cr.width)), height: Math.max(0, Number(cr.height))
      }, d.still);
    }
    else if (op === "capture-done") {
      if (typeof d.requestId === "string" && d.requestId === captureRequestId) showOverlaysAfterCapture();
    }
    else if (op === "fork-request") {
      var requestId = typeof d.requestId === "string" ? d.requestId.slice(0, 128) : "";
      if (!requestId) return;
      var target = resolveForkTarget(d.selector, d.index);
      if (!target) {
        postToParent("fork-result", { requestId: requestId, ok: false, error: "element-not-found" });
        return;
      }
      runPrecisionForkCapture(d.selector, d.index).then(function(snapshot) {
        if (!snapshot) {
          postToParent("fork-result", { requestId: requestId, ok: false, error: "capture-failed" });
          return;
        }
        postToParent("fork-result", { requestId: requestId, ok: true, snapshot: snapshot });
      }).catch(function() {
        postToParent("fork-result", { requestId: requestId, ok: false, error: "capture-error" });
      });
    }
  }
  window.addEventListener("message", onParentMessage, true);

  // Always-on toggle-shortcut listener (works even when not active,
  // so user can enter Annotate from a focused page).
  document.addEventListener("keydown", onToggleRequestKey, true);

  // ── Sentinel ────────────────────────────────────────────
  // Stored for idempotent re-install. \`refreshParent\` is called
  // on repeat injection to repoint window.parent in case the
  // iframe was detached/re-attached.
  // Non-enumerable so page code that walks window properties never sees it.
  try {
    Object.defineProperty(window, SENTINEL, {
      configurable: true,
      enumerable: false,
      writable: false,
      value: {
        version: PICKER_VERSION,
        refreshParent: function() { parentWindow = window.parent; },
        destroy: function() {
          deactivate();
          window.removeEventListener("message", onParentMessage, true);
          document.removeEventListener("keydown", onToggleRequestKey, true);
        }
      }
    });
  } catch (e) { /* page locked the name; this install still works */ }

  // Announce ready so the parent knows it can send activate.
  postToParent("ready");
})();
`;
