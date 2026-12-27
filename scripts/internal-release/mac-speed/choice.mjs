// Runs inside the page. Capture the event before the menu unmounts its row.
// Cached text can be usable before the authoritative transcript is confirmed.
export function observeChoices({ ids, texts }) {
  const inputs = '[data-composer-pane] [contenteditable="true"], [data-composer-pane] textarea:not(:disabled):not([readonly])';
  const visible = rect => rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
    rect.right > 0 && rect.left < innerWidth;
  const shown = element => element.checkVisibility({ visibilityProperty: true }) && visible(element.getBoundingClientRect());

  function ready(id, text) {
    if (!document.hasFocus() || window.__ZEROS_TRANSCRIPT_BENCHMARK_NAVIGATION__?.().chatId !== id) return false;
    const active = document.querySelector('.zeros-agent-messages[data-local-transcript-benchmark-active="true"]');
    const root = active?.closest('[data-zeros-root][aria-hidden="false"]');
    const viewport = active?.closest(".zeros-agent-body");
    if (!root || root.closest("[inert]") || !viewport) return false;
    const writer = [...root.querySelectorAll(inputs)].find(input => !input.closest('[inert],[aria-disabled="true"]') && shown(input));
    if (!writer) return false;

    // A retained row can be in the DOM far above the viewport. Check the text itself.
    const walker = document.createTreeWalker(active, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const start = node.data.indexOf(text);
      if (start < 0 || !shown(node.parentElement)) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + text.length);
      const box = range.getBoundingClientRect();
      const clip = viewport.getBoundingClientRect();
      if (visible(box) && box.bottom > clip.top && box.top < Math.min(clip.bottom, writer.getBoundingClientRect().top))
        return true;
    }
    return false;
  }

  document.addEventListener("pointerdown", event => {
    const id = event.target.closest?.("[data-session-row]")?.dataset.sessionRow;
    const index = ids.indexOf(id);
    if (!event.isTrusted || event.button !== 0 || index < 0) return;
    const choice = { id };
    window.__macSpeedChoice = choice;
    const start = event.timeStamp;
    function frame() {
      if (window.__macSpeedChoice !== choice) return;
      if (ready(id, texts[index])) choice.pressMs = performance.now() - start;
      else requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }, true);
}
