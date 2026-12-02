type BrowserIframeResizeFreezeProps = {
  "data-zeros-resize-freeze"?: "";
};

export function browserIframeResizeFreezeProps({
  cloudBrowser,
  live,
}: {
  cloudBrowser: boolean;
  live: boolean;
}): BrowserIframeResizeFreezeProps {
  return cloudBrowser || !live ? { "data-zeros-resize-freeze": "" } : {};
}
