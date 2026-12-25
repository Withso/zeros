// Static markup for the homepage, mounted by HomePage and brought to life by
// ./runtime. The product previews are aria-hidden mocks; the copy around them
// is ordinary, crawlable HTML.
import { DOCS_URL, DOWNLOAD_URL, GITHUB_URL } from '../lib/site'

export const HOME_HTML = `<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <symbol id="z-mark" viewBox="0 0 128 128"><path d="M62.349 29.2203C62.349 39.8354 53.8386 48.4407 43.3405 48.4407C32.8424 48.4407 24.332 39.8354 24.332 29.2203C24.332 18.6052 32.8424 10 43.3405 10C53.8386 10 62.349 18.6052 62.349 29.2203Z"/><path d="M67.78 98.7797C67.78 109.395 76.2904 118 86.7885 118C97.2866 118 105.797 109.395 105.797 98.7797C105.797 88.1646 97.2866 79.5593 86.7885 79.5593C76.2904 79.5593 67.78 88.1646 67.78 98.7797Z"/><path d="M24.332 70.4068C28.77 61.4319 37.9427 55.7627 47.8663 55.7627C55.0025 55.7627 59.8098 65.0843 58.0282 72.0715C56.312 78.8024 55.9589 87.1165 59.6335 96.0339C63.9396 106.484 56.3466 118 45.1508 118H41.5361C35.3331 118 29.5092 114.817 26.4869 109.339C25.3671 107.31 24.2662 105.202 23.4268 103.356C23.0519 102.531 22.6594 101.584 22.2614 100.565C18.4418 90.7796 19.6794 79.8158 24.332 70.4068Z"/><path d="M102.156 24.2292C97.6668 15.9522 89.2616 10.6133 79.9387 10.1172C78.4733 10.0392 77.0039 10.0823 75.5454 10.2462L74.3441 10.3812C69.0388 10.9772 66.1362 18.0033 68.0898 23.0263C70.7538 29.8759 72.2593 39.4012 67.78 50.2712C63.474 60.7209 71.067 72.2373 82.2627 72.2373H85.0478C92.1313 72.2373 98.52 67.9307 101.244 61.3192L104.634 53.0947C108.229 44.3685 107.706 34.4624 103.21 26.1735L102.156 24.2292Z"/></symbol>
  <symbol id="z-word" viewBox="26 -10 2563.2 730.9"><path d="M34 620 416 80H551L169 620ZM34 700V620L133 595H543V700ZM57 105V0H551V80L451 105Z"/><path d="M854.4 710.9Q775.9 710.9 713.1 675.5Q650.4 640 613.9 577.8Q577.3 515.6 577.3 438.2Q577.3 360.7 613.3 299.1Q649.3 237.5 711 201.5Q772.6 165.5 847.9 165.5Q921 165.5 977.1 199.3Q1033.3 233.1 1065.5 292Q1097.7 350.9 1097.7 426.2Q1097.7 439.3 1096 452.9Q1094.4 466.5 1091.1 482.9H661.3V384.7H1029L984.2 424Q982 376 965.7 343.3Q949.3 310.5 919.3 293.1Q889.3 275.6 845.7 275.6Q799.9 275.6 766 295.3Q732.2 314.9 713.7 350.4Q695.1 385.8 695.1 434.9Q695.1 484 714.8 521.1Q734.4 558.2 770.4 578.4Q806.4 598.5 853.3 598.5Q893.7 598.5 928 584.4Q962.4 570.2 986.4 542.9L1062.8 620.4Q1024.6 665.1 970 688Q915.5 710.9 854.4 710.9Z"/><path d="M1174.6 700V176.4H1294.6V700ZM1294.6 408.7 1253.2 388Q1253.2 288.7 1297.4 227.1Q1341.5 165.5 1431 165.5Q1470.3 165.5 1501.9 179.6Q1533.5 193.8 1560.8 225.5L1482.3 306.2Q1468.1 290.9 1450.6 284.4Q1433.2 277.8 1410.3 277.8Q1360.1 277.8 1327.4 309.5Q1294.6 341.1 1294.6 408.7Z"/><path d="M1852.5 710.9Q1776.1 710.9 1714 674.4Q1651.8 637.8 1615.2 575.6Q1578.7 513.5 1578.7 437.1Q1578.7 360.7 1615.2 299.6Q1651.8 238.5 1714 202Q1776.1 165.5 1852.5 165.5Q1930 165.5 1992.1 201.5Q2054.3 237.5 2090.9 299.1Q2127.4 360.7 2127.4 437.1Q2127.4 513.5 2090.9 575.6Q2054.3 637.8 1992.1 674.4Q1930 710.9 1852.5 710.9ZM1852.5 595.3Q1897.2 595.3 1931.6 575.1Q1966 554.9 1985 518.9Q2004.1 482.9 2004.1 437.1Q2004.1 391.3 1984.5 356.4Q1964.9 321.5 1931 301.3Q1897.2 281.1 1852.5 281.1Q1808.9 281.1 1774.5 301.3Q1740.1 321.5 1721 356.4Q1702 391.3 1702 437.1Q1702 482.9 1721 518.9Q1740.1 554.9 1774.5 575.1Q1808.9 595.3 1852.5 595.3Z"/><path d="M2382.7 710.9Q2339 710.9 2298.7 699.5Q2258.3 688 2224.5 666.7Q2190.7 645.5 2165.6 614.9L2242 538.5Q2269.2 570.2 2304.7 586Q2340.1 601.8 2384.9 601.8Q2425.2 601.8 2446 589.8Q2466.7 577.8 2466.7 554.9Q2466.7 530.9 2447 517.8Q2427.4 504.7 2396.3 495.5Q2365.2 486.2 2330.9 476.4Q2296.5 466.5 2265.4 449.6Q2234.3 432.7 2214.7 403.3Q2195 373.8 2195 326.9Q2195 276.7 2218.5 240.7Q2242 204.7 2285 185.1Q2328.1 165.5 2388.1 165.5Q2451.4 165.5 2500 187.8Q2548.5 210.2 2581.2 254.9L2504.9 331.3Q2482 302.9 2452.5 288.7Q2423 274.5 2384.9 274.5Q2348.9 274.5 2329.2 285.5Q2309.6 296.4 2309.6 317.1Q2309.6 338.9 2329.2 350.9Q2348.9 362.9 2380 371.6Q2411 380.4 2445.4 390.7Q2479.8 401.1 2510.9 419.1Q2542 437.1 2561.6 467.1Q2581.2 497.1 2581.2 545.1Q2581.2 621.5 2527.8 666.2Q2474.3 710.9 2382.7 710.9Z"/></symbol>
  <symbol id="a-claude" viewBox="0 0 24 24"><path fill="#D97757" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></symbol>
  <symbol id="a-codex" viewBox="0 0 24 24"><path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"/></symbol>
  <symbol id="a-cursor" viewBox="0 0 466.73 532.09"><path fill="currentColor" d="M457.43,125.94L244.42,2.96c-6.84-3.95-15.28-3.95-22.12,0L9.3,125.94c-5.75,3.32-9.3,9.46-9.3,16.11v247.99c0,6.65,3.55,12.79,9.3,16.11l213.01,122.98c6.84,3.95,15.28,3.95,22.12,0l213.01-122.98c5.75-3.32,9.3-9.46,9.3-16.11v-247.99c0-6.65-3.55-12.79-9.3-16.11h-.01ZM444.05,151.99l-205.63,356.16c-1.39,2.4-5.06,1.42-5.06-1.36v-233.21c0-4.66-2.49-8.97-6.53-11.31L24.87,145.67c-2.4-1.39-1.42-5.06,1.36-5.06h411.26c5.84,0,9.49,6.33,6.57,11.39h-.01Z"/></symbol>
  <symbol id="i-apple" viewBox="0 0 24 24"><path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/></symbol>
  <symbol id="i-github" viewBox="0 0 24 24"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></symbol>
  <symbol id="i-panel" viewBox="0 0 24 24"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></symbol>
  <symbol id="i-panel-r" viewBox="0 0 24 24"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/></symbol>
  <symbol id="i-left" viewBox="0 0 24 24"><path d="m12 19-7-7 7-7M19 12H5"/></symbol>
  <symbol id="i-right" viewBox="0 0 24 24"><path d="M5 12h14m-7-7 7 7-7 7"/></symbol>
  <symbol id="i-user" viewBox="0 0 24 24"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></symbol>
  <symbol id="i-play" viewBox="0 0 24 24"><polygon points="6 3 20 12 6 21 6 3"/></symbol>
  <symbol id="i-chev" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></symbol>
  <symbol id="i-chev-r" viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></symbol>
  <symbol id="i-home" viewBox="0 0 24 24"><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></symbol>
  <symbol id="i-blocks" viewBox="0 0 24 24"><rect width="7" height="7" x="14" y="3" rx="1"/><path d="M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3"/></symbol>
  <symbol id="i-plus" viewBox="0 0 24 24"><path d="M5 12h14M12 5v14"/></symbol>
  <symbol id="i-filter" viewBox="0 0 24 24"><path d="M3 6h18M7 12h10M10 18h4"/></symbol>
  <symbol id="i-laptop" viewBox="0 0 24 24"><path d="M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2zM20.054 15.987H3.946"/></symbol>
  <symbol id="i-cloud" viewBox="0 0 24 24"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></symbol>
  <symbol id="i-gear" viewBox="0 0 24 24"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></symbol>
  <symbol id="i-dots" viewBox="0 0 24 24"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></symbol>
  <symbol id="i-activity" viewBox="0 0 24 24"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M17 12h-2l-2 5-2-10-2 5H7"/></symbol>
  <symbol id="i-expand" viewBox="0 0 24 24"><path d="m18 8 4 4-4 4M2 12h20M6 8l-4 4 4 4"/></symbol>
  <symbol id="i-folder" viewBox="0 0 24 24"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></symbol>
  <symbol id="i-pr" viewBox="0 0 24 24"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7M6 9v12"/></symbol>
  <symbol id="i-globe" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20"/></symbol>
  <symbol id="i-term" viewBox="0 0 24 24"><path d="m4 17 6-6-6-6M12 19h8"/></symbol>
  <symbol id="i-file" viewBox="0 0 24 24"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></symbol>
  <symbol id="i-branch" viewBox="0 0 24 24"><path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></symbol>
  <symbol id="i-copy" viewBox="0 0 24 24"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></symbol>
  <symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></symbol>
  <symbol id="i-edit" viewBox="0 0 24 24"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/></symbol>
  <symbol id="i-frame" viewBox="0 0 24 24"><path d="M22 6H2M22 18H2M6 2v20M18 2v20"/></symbol>
  <symbol id="i-square" viewBox="0 0 24 24"><rect width="18" height="18" x="3" y="3" rx="2"/></symbol>
  <symbol id="i-type" viewBox="0 0 24 24"><path d="M4 7V4h16v3M9 20h6M12 4v16"/></symbol>
  <symbol id="i-palette" viewBox="0 0 24 24"><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/><circle cx="13.5" cy="6.5" r=".5"/><circle cx="17.5" cy="10.5" r=".5"/><circle cx="8.5" cy="7.5" r=".5"/><circle cx="6.5" cy="12.5" r=".5"/></symbol>
  <symbol id="i-diamond" viewBox="0 0 24 24"><path d="M2.7 10.3a2.41 2.41 0 0 0 0 3.41l7.59 7.59a2.41 2.41 0 0 0 3.41 0l7.59-7.59a2.41 2.41 0 0 0 0-3.41l-7.59-7.59a2.41 2.41 0 0 0-3.41 0Z"/></symbol>
  <symbol id="i-pointer" viewBox="0 0 24 24"><path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z"/></symbol>
  <symbol id="i-check" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></symbol>
  <symbol id="i-x" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></symbol>
  <symbol id="i-moon" viewBox="0 0 24 24"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></symbol>
  <symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></symbol>
  <symbol id="i-bell" viewBox="0 0 24 24"><path d="M10.268 21a2 2 0 0 0 3.464 0M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/></symbol>
  <symbol id="i-cpu" viewBox="0 0 24 24"><rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/></symbol>
  <symbol id="i-mem" viewBox="0 0 24 24"><rect width="20" height="8" x="2" y="8" rx="2"/><path d="M6 12h.01M10 12h.01M14 12h.01M18 12h.01"/></symbol>
  <symbol id="i-disk" viewBox="0 0 24 24"><path d="M22 12H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11zM6 16h.01M10 16h.01"/></symbol>
  <symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></symbol>
  <symbol id="i-pulse" viewBox="0 0 24 24"><path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/></symbol>
  <symbol id="i-wrench" viewBox="0 0 24 24"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></symbol>
  <symbol id="i-dollar" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8M12 18V6"/></symbol>
  <symbol id="i-ext" viewBox="0 0 24 24"><path d="M7 7h10v10M7 17 17 7"/></symbol>
  <symbol id="i-map" viewBox="0 0 24 24"><path d="M14.106 5.553a2 2 0 0 0 1.788 0l3.659-1.83A1 1 0 0 1 21 4.619v12.764a1 1 0 0 1-.553.894l-4.553 2.277a2 2 0 0 1-1.788 0l-4.212-2.106a2 2 0 0 0-1.788 0l-3.659 1.83A1 1 0 0 1 3 19.381V6.618a1 1 0 0 1 .553-.894l4.553-2.277a2 2 0 0 1 1.788 0zM15 5.764v15M9 3.236v15"/></symbol>
  <symbol id="i-up" viewBox="0 0 24 24"><path d="m5 12 7-7 7 7M12 19V5"/></symbol>
  <symbol id="i-code" viewBox="0 0 24 24"><path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/></symbol>
  <symbol id="i-shield" viewBox="0 0 24 24"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></symbol>
  <symbol id="i-key" viewBox="0 0 24 24"><path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4M21 2l-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/></symbol>
  <symbol id="i-archive" viewBox="0 0 24 24"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4"/></symbol>
  <symbol id="i-merge" viewBox="0 0 24 24"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></symbol>
  <symbol id="i-sort" viewBox="0 0 24 24"><path d="m21 16-4 4-4-4M17 20V4M3 8l4-4 4 4M7 4v16"/></symbol>
  <symbol id="i-rows" viewBox="0 0 24 24"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18M3 15h18"/></symbol>
  <symbol id="i-list" viewBox="0 0 24 24"><path d="M3 12h.01M3 18h.01M3 6h.01M8 12h13M8 18h13M8 6h13"/></symbol>
  <symbol id="i-board" viewBox="0 0 24 24"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18M15 3v18"/></symbol>
  <symbol id="i-radius" viewBox="0 0 24 24"><path d="M5 20V11a6 6 0 0 1 6-6h9"/></symbol>
  <symbol id="i-pad" viewBox="0 0 24 24"><rect width="18" height="18" x="3" y="3" rx="2"/><rect width="8" height="8" x="8" y="8" rx="1"/></symbol>
  <symbol id="i-gap" viewBox="0 0 24 24"><path d="M5 4v16M19 4v16M9.5 12h5"/></symbol>
  <symbol id="i-phone" viewBox="0 0 24 24"><rect width="14" height="20" x="5" y="2" rx="2"/><path d="M12 18h.01"/></symbol>
  <symbol id="i-reload" viewBox="0 0 24 24"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5"/></symbol>
  <symbol id="i-link" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></symbol>
  <symbol id="i-align" viewBox="0 0 24 24"><path d="M21 6H3M15 12H3M17 18H3"/></symbol>
  <symbol id="i-lock" viewBox="0 0 24 24"><rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></symbol>
  <symbol id="i-msg" viewBox="0 0 24 24"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></symbol>
  <symbol id="i-enter" viewBox="0 0 24 24"><path d="M20 4v7a4 4 0 0 1-4 4H4M9 10l-5 5 5 5"/></symbol>
  <symbol id="i-sliders" viewBox="0 0 24 24"><path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4"/></symbol>
</svg>

<header class="nav" id="nav">
  <div class="wrap nav-in">
    <a class="brand" href="/" aria-label="Zeros home"><svg class="mark" aria-hidden="true"><use href="#z-mark"/></svg><svg class="word" aria-hidden="true"><use href="#z-word"/></svg></a>
    <a class="btn btn-primary btn-sm" href="${DOWNLOAD_URL}">Download</a>
  </div>
</header>

<main>

<!-- ═════════ Hero ═════════ -->
<section class="hero" id="hero" data-align="center">
  <div class="wrap">
    <div class="hero-copy">
      <h1 id="headline">Design and build with a team of agents.</h1>
      <p class="hero-sub">Zeros is the agentic development environment for Mac. Run Claude Code, Codex and Cursor in parallel, on your Mac or in the cloud, beside a design canvas that edits the same repository.</p>
      <div class="cta">
        <a class="btn btn-primary" href="${DOWNLOAD_URL}"><svg aria-hidden="true"><use href="#i-apple"/></svg>Download for Mac</a>
        <a class="btn btn-secondary" href="${GITHUB_URL}"><svg aria-hidden="true"><use href="#i-github"/></svg>View on GitHub</a>
      </div>
      <p class="meta">Free and open source. macOS on Apple silicon.</p>
    </div>

    <div class="stage hero-stage rv" role="group" aria-label="A live simulation of the Zeros app. Agents keep working; you can join in.">
      <div class="fit"><div class="zw hp" id="heroWin" data-fit="1180" style="width:1180px;height:700px">
        <div class="hp-chrome"><span class="tl"><i></i><i></i><i></i></span><span class="grow"></span><button type="button" class="ib" data-a="sb" aria-label="Toggle sidebar"><svg class="i"><use href="#i-panel"/></svg></button><button type="button" class="ib" id="hpBack" data-a="back" aria-label="Back" disabled><svg class="i"><use href="#i-left"/></svg></button><button type="button" class="ib" id="hpFwd" data-a="fwd" aria-label="Forward" disabled><svg class="i"><use href="#i-right"/></svg></button></div>
        <aside class="sb"><div class="sb-in">
          <div class="sb-nav">
            <div class="sb-item org"><svg class="i"><use href="#i-user"/></svg>Personal<svg class="i"><use href="#i-chev"/></svg></div>
            <button type="button" class="sb-item" data-a="home" data-nav="home"><svg class="i"><use href="#i-home"/></svg>Home</button>
            <button type="button" class="sb-item" data-a="customize" data-nav="customize"><svg class="i"><use href="#i-blocks"/></svg>Customize</button>
            <button type="button" class="sb-item" data-a="create" data-nav="create"><svg class="i"><use href="#i-plus"/></svg>Create</button>
          </div>
          <div class="sb-sep"></div>
          <div class="sb-list" id="hpList"></div>
          <div class="sb-foot"><span class="who">M</span>Maya Chen<span class="grow"></span><span class="ib" style="pointer-events:none"><svg class="i"><use href="#i-gear"/></svg></span></div>
        </div></aside>
        <div class="hp-main">
          <div class="hp-ws" id="hpWs">
            <section class="ch">
              <div class="ch-h" id="hpHead"></div>
              <div class="hp-stack" id="hpChats"></div>
              <div class="isl gone" id="hpIsl"></div>
              <div class="cmp" id="hpCmp">
                <div class="cmp-pills" id="hpPills"></div>
                <textarea id="hpInput" rows="1" placeholder="Build, Design, / for commands, @ for context" aria-label="Message the agent"></textarea>
                <div class="cmp-row"><button type="button" class="ib" data-a="attach" aria-label="Add attachment"><svg class="i"><use href="#i-plus"/></svg></button><button type="button" class="model" id="hpModelBtn" data-a="model" aria-label="Change model"></button><button type="button" class="ib" id="hpPlan" data-a="plan" aria-label="Plan mode"><svg class="i"><use href="#i-map"/></svg></button><span class="grow"></span><button type="button" class="ib" data-a="tools" aria-label="Tools and skills"><svg class="i"><use href="#i-blocks"/></svg></button><span class="gauge" id="hpGauge"></span><button type="button" class="send" id="heroSend" data-a="send" aria-label="Send"><svg class="i"><use href="#i-up"/></svg></button></div>
              </div>
            </section>
            <section class="wb"><div class="wb-in">
              <div class="wb-tabs" id="hpTabs" role="tablist"></div>
              <div class="hp-stack" id="hpPanes"></div>
            </div></section>
          </div>
          <div class="hp-stack gone" id="hpPage"></div>
        </div>
        <canvas class="hp-fx" id="hpFx" aria-hidden="true"></canvas>
      </div></div>
    </div>

    <div class="works">
      <span>Works with the agents you already use</span>
      <div class="works-list">
        <span><svg aria-hidden="true"><use href="#a-claude"/></svg>Claude Code</span>
        <span><svg aria-hidden="true"><use href="#a-codex"/></svg>Codex</span>
        <span><svg aria-hidden="true"><use href="#a-cursor"/></svg>Cursor</span>
      </div>
    </div>
  </div>
</section>

<!-- ═════════ Agents ═════════ -->
<section class="section" id="agents">
  <div class="wrap">
    <div class="section-head rv">
      <h2 class="h2"><span class="soft">One chat is a bottleneck.</span> Run a team of agents instead.</h2>
    </div>
    <div class="stage rv">
      <div class="fit"><div class="zw" id="agWin" data-fit="1120" style="width:1120px;height:600px;grid-template-columns:minmax(0,1fr) 452px">

        <section class="ch">
          <div class="ch-h"><svg class="lg" id="agLogo"><use href="#a-codex"/></svg><span class="ch-t" id="agTitle">Fix flaky auth test</span><span class="grow"></span><span class="ib"><svg class="i"><use href="#i-dots"/></svg></span><span class="ib"><svg class="i"><use href="#i-activity"/></svg></span></div>

          <div class="tx pv on" data-pv="ask">
            <div class="msg-u">The auth test fails about one run in five. Find out why and fix it.</div>
            <div class="tool worked"><svg class="i"><use href="#i-chev-r"/></svg>Worked for 1m 48s<span class="icons"><svg class="i"><use href="#i-search"/></svg><svg class="i"><use href="#i-file"/></svg><svg class="i"><use href="#i-term"/></svg></span></div>
            <p class="say">The test shares one session mock across cases, so the order they run in decides whether it passes. Before I change it, I need one decision.</p>
            <div class="qc">
              <div class="qc-h">How should the test get a session?<svg class="i"><use href="#i-x"/></svg></div>
              <button class="qo on" type="button"><span>1</span>Mock the identity provider<span class="cb"><svg class="i"><use href="#i-check"/></svg></span></button>
              <button class="qo" type="button"><span>2</span>Use the local provider<span class="cb"><svg class="i"><use href="#i-check"/></svg></span></button>
              <div class="qo"><span>0</span><span class="ph">Type something…</span></div>
              <div class="qc-f"><span class="qsend"><svg class="i"><use href="#i-up"/></svg></span></div>
            </div>
          </div>

          <div class="tx pv" data-pv="work">
            <div class="msg-u"><span class="attach"><svg class="i"><use href="#i-frame"/></svg>Checkout</span><br />Build the checkout page from this frame. Reuse our Button and Field components.</div>
            <div class="tool"><svg class="i"><use href="#i-file"/></svg>Read<span class="tchip">checkout.html</span></div>
            <div class="tool"><svg class="i"><use href="#i-search"/></svg>Grep<span class="tchip">PaymentForm</span><small>6 matches</small></div>
            <div class="tool"><svg class="i"><use href="#i-edit"/></svg>Edit<span class="tchip">CheckoutPage.tsx</span><small class="num"><span class="add">+124</span> <span class="del">−38</span></small></div>
            <p class="say">The page is in place. Running the checkout tests before I check it in the browser.</p>
            <div class="tool"><span class="ld"><i></i><i></i><i></i><i></i></span>Bash<span class="tchip">pnpm test checkout</span></div>
            <div class="live"><span class="ld"><i></i><i></i><i></i><i></i></span><span class="num" data-timer="134">2m 14s</span></div>
          </div>

          <div class="tx pv" data-pv="done">
            <div class="msg-u">Add dark mode tokens and switch the settings page over to them.</div>
            <div class="tool worked"><svg class="i"><use href="#i-chev-r"/></svg>Worked for 6m 40s<span class="icons"><svg class="i"><use href="#i-file"/></svg><svg class="i"><use href="#i-edit"/></svg><svg class="i"><use href="#i-term"/></svg></span></div>
            <p class="say">Dark mode tokens are in, and the settings page uses them in both themes. All checks pass and the pull request is open.</p>
            <div class="notif"><svg class="i"><use href="#i-bell"/></svg>Notified you: <b>Ready for review</b></div>
            <div class="turn">6m 40s<span class="ib"><svg class="i"><use href="#i-copy"/></svg></span><span class="ib"><svg class="i"><use href="#i-dots"/></svg></span></div>
            <div class="fc">
              <div class="fc-h"><b>9 Files Changed</b><span>Review</span></div>
              <div class="fc-r"><svg class="i"><use href="#i-file"/></svg>tokens.css<em class="num"><span class="add">+96</span><span class="del">−14</span></em></div>
              <div class="fc-r"><svg class="i"><use href="#i-file"/></svg>SettingsPage.tsx<em class="num"><span class="add">+38</span><span class="del">−21</span></em></div>
              <div class="fc-r"><svg class="i"><use href="#i-dots"/></svg>Show 7 more</div>
            </div>
          </div>

          <div class="cmp">
            <div class="cmp-in"><span class="ph">Build, Design, / for commands, @ for context</span></div>
            <div class="cmp-row"><span class="ib"><svg class="i"><use href="#i-plus"/></svg></span><span class="model"><svg class="lg" id="agModelLogo"><use href="#a-codex"/></svg><span id="agModel">GPT-6.1 Sol</span> <em id="agEffort">High</em></span><span class="ib"><svg class="i"><use href="#i-map"/></svg></span><span class="grow"></span><span class="ib"><svg class="i"><use href="#i-blocks"/></svg></span><span class="gauge"></span><span class="send"><svg class="i"><use href="#i-up"/></svg></span></div>
          </div>
        </section>

        <section class="wb">
          <div class="wb-tabs"><span class="wt">Files</span><span class="wt">Design</span><span class="wt">Changes</span><span class="wt on">Agents</span><span class="wt"><svg class="i"><use href="#i-gear"/></svg>Setup</span><span class="grow"></span><span class="ib"><svg class="i"><use href="#i-panel-r"/></svg></span></div>
          <div class="ag" style="border-right:0" id="agList">
            <div class="agc">
              <div class="agc-h">Needs you <small>2</small><svg class="i"><use href="#i-chev"/></svg></div>
              <button class="agr on" type="button" data-pick="ask" data-title="Fix flaky auth test" data-logo="a-codex" data-model="GPT-6.1 Sol" data-effort="High"><span class="agr-lead"><span class="dot attn"></span></span><span class="agr-b"><b>Fix flaky auth test</b><span class="t-attn">Needs input</span></span><span class="open"></span></button>
              <button class="agr" type="button" data-pick="done" data-title="Dark mode tokens" data-logo="a-cursor" data-model="Composer 2.5" data-effort=""><span class="agr-lead"><span class="dot done"></span></span><span class="agr-b"><b>Dark mode tokens</b><span><svg class="i"><use href="#i-cloud"/></svg><span class="t-done">Done</span></span></span><span class="open"></span></button>
            </div>
            <div class="agc">
              <div class="agc-h">Working <small>2</small><svg class="i"><use href="#i-chev"/></svg></div>
              <button class="agr" type="button" data-pick="work" data-title="Checkout redesign" data-logo="a-claude" data-model="Opus 5.5" data-effort="Medium"><span class="agr-lead"><span class="ld"><i></i><i></i><i></i><i></i></span></span><span class="agr-b"><b>Checkout redesign</b><span class="shimmer" style="align-self:flex-start">Working</span></span><span class="open"></span></button>
              <div class="agr"><span class="agr-lead"><span class="ld"><i></i><i></i><i></i><i></i></span></span><span class="agr-b"><b>Onboarding screens</b><span><svg class="i"><use href="#i-laptop"/></svg><span class="shimmer">Working</span></span></span><span class="open"></span></div>
            </div>
            <div class="agc">
              <div class="agc-h">Idle <small>2</small><svg class="i"><use href="#i-chev"/></svg></div>
              <div class="agr"><span class="agr-lead"><svg class="lg"><use href="#a-claude"/></svg></span><span class="agr-b"><b>Rate limit middleware</b><span><svg class="i"><use href="#i-cloud"/></svg>2h</span></span><span class="open"></span></div>
              <div class="agr"><span class="agr-lead"><svg class="lg" style="color:var(--fg1)"><use href="#a-codex"/></svg></span><span class="agr-b"><b>Upgrade to Node 22</b><span><svg class="i"><use href="#i-laptop"/></svg>1d</span></span><span class="open"></span></div>
            </div>
            <div class="agc"><div class="agc-h">Archived <small>3</small><svg class="i"><use href="#i-chev-r"/></svg></div></div>
          </div>
        </section>
      </div></div>
    </div>
    <div class="points rv">
      <div><h3>A workspace for every task</h3><p>Each task gets its own Git worktree and branch, so agents never touch each other's files or your main checkout.</p></div>
      <div><h3>Bring your own agents</h3><p>Use Claude Code, Codex or Cursor with the accounts you already have, and pick the right one for each task.</p></div>
      <div><h3>Know who needs you</h3><p>One list shows which agents are working, which have a question for you and which are done.</p></div>
    </div>
  </div>
</section>

<!-- ═════════ Design ═════════ -->
<section class="section" id="design">
  <div class="wrap">
    <div class="section-head rv">
      <h2 class="h2"><span class="soft">Design files drift from the code.</span> This canvas lives in your repository.</h2>
    </div>
    <div class="stage rv">
      <div class="fit"><div class="zw" id="dsWin" data-fit="1120" style="width:1120px;height:664px;grid-template-columns:minmax(0,1fr) 264px;grid-template-rows:40px minmax(0,1fr)">
        <div style="grid-column:1/-1;display:flex;align-items:center;gap:6px;padding:0 12px;border-bottom:1px solid var(--border1)">
          <span class="tl"><i></i><i></i><i></i></span>
          <span class="ib" style="background:var(--selected-bg);color:var(--fg1)"><svg class="i"><use href="#i-panel"/></svg></span>
          <span class="wt" style="color:var(--fg1);font-weight:450"><svg class="i" style="color:var(--fg2)"><use href="#i-folder"/></svg>Acme - Design<svg class="i" style="width:12px;height:12px;color:var(--fg3)"><use href="#i-chev"/></svg></span>
        </div>
        <div class="cv" id="dsCanvas">
          <div class="cv-tools"><span class="cvt on"><svg class="i"><use href="#i-pointer"/></svg></span><span class="cvt"><svg class="i"><use href="#i-frame"/></svg></span><span class="cvt"><svg class="i"><use href="#i-square"/></svg></span><span class="cvt"><svg class="i"><use href="#i-type"/></svg></span><span class="cv-sep"></span><span class="cvt"><svg class="i"><use href="#i-palette"/></svg></span><span class="cvt"><svg class="i"><use href="#i-diamond"/></svg></span></div>
          <div class="fr" style="left:76px;top:64px;width:480px;height:262px">
            <span class="fr-n">Checkout<svg class="i play"><use href="#i-play"/></svg></span>
            <div class="ck" style="font-size:9px">
              <div class="ck-top"><span class="ck-logo"></span>Acme<i></i></div>
              <div class="ck-body">
                <div><h4 data-sel="title">Payment</h4>
                  <div class="ck-f"><label>Card number</label><div class="ck-in">1234 5678 9012 3456</div></div>
                  <div class="ck-row"><div class="ck-f"><label>Expiry</label><div class="ck-in">MM / YY</div></div><div class="ck-f"><label>CVC</label><div class="ck-in">123</div></div></div>
                  <div class="ck-btn" data-sel="button">Pay $48.00</div>
                </div>
                <div class="ck-sum" data-sel="card"><b>Order summary</b><div class="ck-li"><span>Pro plan</span><span>$40.00</span></div><div class="ck-li"><span>Seats × 2</span><span>$8.00</span></div><div class="ck-li t"><span>Total</span><span>$48.00</span></div></div>
              </div>
            </div>
          </div>
          <div class="fr" style="left:600px;top:64px;width:150px;height:300px">
            <span class="fr-n">Checkout · Mobile</span>
            <div class="ck m" style="font-size:7.4px">
              <div class="ck-top"><span class="ck-logo"></span>Acme<i></i></div>
              <div class="ck-body">
                <div><h4>Payment</h4>
                  <div class="ck-f"><label>Card number</label><div class="ck-in">1234 5678 9012 3456</div></div>
                  <div class="ck-row"><div class="ck-f"><label>Expiry</label><div class="ck-in">MM / YY</div></div><div class="ck-f"><label>CVC</label><div class="ck-in">123</div></div></div>
                  <div class="ck-btn">Pay $48.00</div>
                </div>
                <div class="ck-sum"><b>Order summary</b><div class="ck-li"><span>Pro plan</span><span>$40.00</span></div><div class="ck-li"><span>Seats × 2</span><span>$8.00</span></div><div class="ck-li t"><span>Total</span><span>$48.00</span></div></div>
              </div>
            </div>
          </div>
          <div class="fr" style="left:76px;top:404px;width:300px;height:112px">
            <span class="fr-n">Button</span>
            <div style="height:100%;display:flex;align-items:center;justify-content:center;gap:12px;font-size:12px;font-weight:500">
              <span style="height:30px;padding:0 14px;border-radius:var(--btn-r,6.3px);display:inline-flex;align-items:center;background:#1f1f1f;color:#fff">Primary</span>
              <span style="height:30px;padding:0 14px;border-radius:var(--btn-r,6.3px);display:inline-flex;align-items:center;background:#f1efeb;color:#1f1f1f">Secondary</span>
              <span style="height:30px;padding:0 14px;border-radius:var(--btn-r,6.3px);display:inline-flex;align-items:center;color:#1f1f1f;box-shadow:inset 0 0 0 1px #dcd8d2">Ghost</span>
            </div>
          </div>
          <div class="fr" style="left:416px;top:404px;width:334px;height:112px">
            <span class="fr-n">Field</span>
            <div style="height:100%;display:flex;flex-direction:column;justify-content:center;padding:0 26px;font-size:11px;color:#7a756f">
              <span style="margin-bottom:5px">Card number</span>
              <span style="height:32px;border:1px solid #e3e0db;border-radius:7px;display:flex;align-items:center;padding:0 10px;color:#a39e97;font-size:12px">1234 5678 9012 3456</span>
            </div>
          </div>
          <div class="selbox" id="dsSel" style="opacity:0"><i></i><i></i><i></i><i></i><b id="dsBadge"></b></div>
        </div>
        <aside class="ins">
          <div class="ins-h"><svg class="i" id="dsKindIcon"><use href="#i-type"/></svg><span class="grow" id="dsName" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Payment</span><span id="dsKind">Text</span></div>
          <div class="ins-bar"><span class="seg" id="dsSeg"><button type="button" class="on" data-view="style">Style</button><button type="button" data-view="css">CSS</button></span><span style="font-size:12px;color:var(--fg2)">38%</span></div>
          <div id="dsStyle">
            <div class="ins-s"><div class="ins-t">Layout<svg class="i"><use href="#i-dots"/></svg></div>
              <div class="ins-l" style="margin-top:0">Size</div>
              <div class="g2"><div class="fld"><span>W</span><b id="dsW" style="font-weight:400">143</b><em id="dsWm">Hug</em></div><div class="fld"><span>H</span><b id="dsH" style="font-weight:400">34</b><em id="dsHm">Hug</em></div></div></div>
            <div class="ins-s"><div class="ins-t">Appearance</div>
              <div class="g2"><div><div class="ins-l" style="margin-top:0">Opacity</div><div class="fld">100<em>%</em></div></div><div><div class="ins-l" style="margin-top:0">Radius</div><div class="fld" id="dsRadiusFld"><span>◜</span><b id="dsRadius" style="font-weight:400">0</b><em>px</em></div></div></div></div>
            <div class="ins-s" id="dsTypo"><div class="ins-t">Typography<svg class="i"><use href="#i-sliders"/></svg></div>
              <div class="fld" style="margin-bottom:8px">Geist<em><svg class="i" style="width:12px;height:12px;display:block"><use href="#i-chev"/></svg></em></div>
              <div class="g2"><div class="fld"><b id="dsWeight" style="font-weight:400">Semibold</b><em><svg class="i" style="width:12px;height:12px;display:block"><use href="#i-chev"/></svg></em></div><div class="fld"><span>Aa</span><b id="dsSize" style="font-weight:400">28</b><em>px</em></div></div></div>
            <div class="ins-s"><div class="ins-t">Fill</div>
              <div class="fld"><i class="sw" id="dsSw" style="background:#1f1f1f"></i><b id="dsFill" style="font-weight:400">--color-text</b><em>100 %</em></div></div>
            <div class="ins-add">Stroke<svg class="i"><use href="#i-plus"/></svg></div>
            <div class="ins-add">Shadow<svg class="i"><use href="#i-plus"/></svg></div>
            <div class="ins-add">Transition<svg class="i"><use href="#i-plus"/></svg></div>
            <div class="ins-add">Motion<svg class="i"><use href="#i-plus"/></svg></div>
          </div>
          <pre class="ins-css gone" id="dsCss"></pre>
          <div class="ins-foot"><svg class="i" style="width:12px;height:12px"><use href="#i-chev-r"/></svg><b>Layers</b><span id="dsCrumb">Checkout › Payment</span></div>
        </aside>
      </div></div>
    </div>
    <div class="points rv">
      <div><h3>Frames are real HTML and CSS</h3><p>Designs are files in your repository, committed with the code. There is nothing to export and nothing to hand off.</p></div>
      <div><h3>Edit by hand or by prompt</h3><p>Move, resize and restyle layers in the inspector, or ask an agent to do it. Both edit the same source.</p></div>
      <div><h3>From frame to feature</h3><p>Attach a frame to a task and the agent builds it in your app, using your own components and tokens.</p></div>
    </div>
  </div>
</section>

<!-- ═════════ Cloud ═════════ -->
<section class="section" id="cloud">
  <div class="wrap">
    <div class="section-head rv">
      <h2 class="h2"><span class="soft">Close your laptop.</span> Your agents keep working.</h2>
    </div>
    <div class="stage rv" id="cloudStage">
      <div class="night" aria-hidden="true">
        <span class="mac"><svg id="macIcon"><use href="#i-moon"/></svg><span id="macState">Your Mac is asleep</span></span>
        <span class="clock" id="cloudClock">11:42 PM</span>
        <span class="hours"><i id="hoursBar"></i></span>
      </div>
      <div class="toast" id="cloudToast" aria-hidden="true"><span class="app"><svg><use href="#z-mark"/></svg></span><span><b>Zeros</b>3 cloud workspaces are ready for review</span></div>
      <div class="fit"><div class="zw" id="cloudWin" data-fit="1120" data-steps="7" style="width:1120px;height:560px;grid-template-columns:236px minmax(0,1fr)" aria-hidden="true">
        <aside class="sb">
          <div class="sb-top"><span class="tl"><i></i><i></i><i></i></span><span class="grow"></span><span class="ib"><svg class="i"><use href="#i-panel"/></svg></span><span class="ib"><svg class="i"><use href="#i-left"/></svg></span><span class="ib"><svg class="i"><use href="#i-right"/></svg></span></div>
          <div class="sb-nav">
            <div class="sb-item org"><svg class="i"><use href="#i-user"/></svg>Acme<svg class="i"><use href="#i-chev"/></svg></div>
            <div class="sb-item"><svg class="i"><use href="#i-home"/></svg>Home</div>
            <div class="sb-item"><svg class="i"><use href="#i-plus"/></svg>Create</div>
          </div>
          <div class="sb-sep"></div>
          <div class="sb-list">
            <div class="sb-sec">My workspaces <small>4</small><span class="grow"></span><svg class="i"><use href="#i-filter"/></svg><svg class="i" style="margin-left:8px"><use href="#i-chev"/></svg></div>
            <div class="sb-grp"><span class="av">A</span>acme-web <small>3</small><span class="grow"></span><svg class="i"><use href="#i-chev"/></svg></div>
            <div class="ws on" data-cw="4:done"><span class="ws-lead"></span><span class="ws-b"><span class="ws-n">migrate-billing-webhooks</span><span class="ws-m"><svg class="i"><use href="#i-cloud"/></svg><span class="st"></span></span></span></div>
            <div class="ws" data-cw="2:done"><span class="ws-lead"></span><span class="ws-b"><span class="ws-n">dark-mode-tokens</span><span class="ws-m"><svg class="i"><use href="#i-cloud"/></svg><span class="st"></span><span class="prm t-open" data-show="2-99"><svg class="i"><use href="#i-pr"/></svg></span></span></span></div>
            <div class="ws" data-cw="3:attn"><span class="ws-lead"></span><span class="ws-b"><span class="ws-n">retry-failed-exports</span><span class="ws-m"><svg class="i"><use href="#i-cloud"/></svg><span class="st"></span></span></span></div>
            <div class="sb-grp"><span class="av">A</span>acme-api <small>1</small><span class="grow"></span><svg class="i"><use href="#i-chev"/></svg></div>
            <div class="ws" data-cw="5:done"><span class="ws-lead"></span><span class="ws-b"><span class="ws-n">rate-limit-middleware</span><span class="ws-m"><svg class="i"><use href="#i-cloud"/></svg><span class="st"></span><span class="prm t-open" data-show="5-99"><svg class="i"><use href="#i-pr"/></svg></span></span></span></div>
          </div>
          <div class="sb-foot"><span class="who">M</span>Maya Chen<span class="grow"></span><span class="ib"><svg class="i"><use href="#i-gear"/></svg></span></div>
        </aside>
        <section class="ch">
          <div class="ch-h"><svg class="i"><use href="#i-cloud"/></svg><span class="ch-t">Migrate billing webhooks</span><span class="grow"></span><span class="ib"><svg class="i"><use href="#i-dots"/></svg></span><span class="ib"><svg class="i"><use href="#i-activity"/></svg></span></div>
          <div class="tx" style="padding-right:348px">
            <div class="msg-u" style="max-width:100%">Move the billing webhooks onto the job queue with retries. Open a pull request when the tests pass.</div>
            <div class="tool worked" data-at="4"><svg class="i"><use href="#i-chev-r"/></svg>Worked for 4h 18m<span class="icons"><svg class="i"><use href="#i-file"/></svg><svg class="i"><use href="#i-edit"/></svg><svg class="i"><use href="#i-term"/></svg><svg class="i"><use href="#i-pr"/></svg></span></div>
            <div class="tool" data-at="0" data-show="0-3"><svg class="i"><use href="#i-file"/></svg>Read<span class="tchip">webhooks/billing.ts</span></div>
            <div class="tool" data-at="1" data-show="0-3"><svg class="i"><use href="#i-edit"/></svg>Edit<span class="tchip">billing.ts</span><small class="num"><span class="add">+212</span> <span class="del">−9</span></small></div>
            <div class="tool" data-at="2" data-show="0-3"><svg class="i"><use href="#i-term"/></svg>Bash<span class="tchip">pnpm test webhooks</span></div>
            <div class="tool" data-at="3" data-show="0-3"><svg class="i"><use href="#i-term"/></svg>Bash<span class="tchip">git push -u origin migrate-billing-webhooks</span></div>
            <div class="live" data-show="0-3"><span class="ld"><i></i><i></i><i></i><i></i></span><span class="num" id="cloudElapsed">12m 04s</span></div>
            <p class="say" data-at="4">The billing webhooks now run on the job queue and retry on failure. Tests pass, and pull request #231 is open.</p>
            <div class="notif" data-at="4"><svg class="i"><use href="#i-bell"/></svg>Notified you: <b>Ready for review</b></div>
            <div class="turn" data-at="4">4h 18m<span class="ib"><svg class="i"><use href="#i-copy"/></svg></span><span class="ib"><svg class="i"><use href="#i-dots"/></svg></span></div>
          </div>
          <div class="pop" style="top:56px;right:16px">
            <div class="pop-t">Migrate billing webhooks</div>
            <div class="pop-r"><svg class="i"><use href="#i-cloud"/></svg>Environment<b>Zeros Cloud</b></div>
            <div class="pop-r"><svg class="i"><use href="#i-folder"/></svg>Repository<b>acme/web</b></div>
            <div class="pop-r"><svg class="i"><use href="#i-pulse"/></svg>Status<b id="cwStatus">Running</b></div>
            <div class="pop-r"><svg class="i"><use href="#i-wrench"/></svg>Setup<b>Succeeded</b></div>
            <div class="pop-r"><svg class="i"><use href="#i-dollar"/></svg>Agent cost<b class="num" id="cwCost">$0.21 · estimated</b></div>
            <div class="pop-r"><svg class="i"><use href="#i-cpu"/></svg>CPU<span class="meter"><i id="cwCpuBar" style="width:62%"></i></span><b class="num" id="cwCpu">4 cores · 62% used</b></div>
            <div class="pop-r"><svg class="i"><use href="#i-mem"/></svg>Memory<span class="meter"><i id="cwMemBar" style="width:41%"></i></span><b class="num" id="cwMem">8 GB · 41% used</b></div>
            <div class="pop-r"><svg class="i"><use href="#i-disk"/></svg>Disk<span class="meter"><i style="width:12%"></i></span><b class="num">64 GB · 12% used</b></div>
            <span class="pop-b">Stop workspace</span>
          </div>
          <div class="cmp">
            <div class="cmp-in"><span class="ph">Build, Design, / for commands, @ for context</span></div>
            <div class="cmp-row"><span class="ib"><svg class="i"><use href="#i-plus"/></svg></span><span class="model"><svg class="lg"><use href="#a-claude"/></svg>Opus 5.5 <em>Medium</em></span><span class="ib"><svg class="i"><use href="#i-map"/></svg></span><span class="grow"></span><span class="ib"><svg class="i"><use href="#i-blocks"/></svg></span><span class="gauge"></span><span class="send"><svg class="i"><use href="#i-up"/></svg></span></div>
          </div>
        </section>
      </div></div>
    </div>
    <div class="points rv">
      <div><h3>A machine for every workspace</h3><p>Each cloud workspace runs on its own machine, so long tasks keep going after you close the lid.</p></div>
      <div><h3>The same Zeros</h3><p>Cloud workspaces use the same agents, chat, files, Git and terminals. Choose Local or Cloud when you create one.</p></div>
      <div><h3>Wake up to finished work</h3><p>Agents tell you when a task is ready for review or needs an answer, so the morning starts with pull requests.</p></div>
    </div>
  </div>
</section>

<!-- ═════════ Review ═════════ -->
<section class="section" id="review">
  <div class="wrap">
    <div class="section-head rv">
      <h2 class="h2"><span class="soft">Agents write the code.</span> You decide what ships.</h2>
    </div>
    <div class="stage rv" id="reviewStage">
      <div class="fit"><div class="zw" id="rvWin" data-fit="1120" style="width:1120px;height:600px;grid-template-columns:372px minmax(0,1fr)">
        <section class="ch">
          <div class="ch-h"><svg class="i"><use href="#i-laptop"/></svg><span class="ch-t">Checkout redesign</span><span class="grow"></span><span class="ib"><svg class="i"><use href="#i-dots"/></svg></span><span class="ib"><svg class="i"><use href="#i-activity"/></svg></span></div>
          <div class="tx" style="padding:16px 18px 0">
            <div class="tool worked"><svg class="i"><use href="#i-chev-r"/></svg>Worked for 3m 12s<span class="icons"><svg class="i"><use href="#i-file"/></svg><svg class="i"><use href="#i-edit"/></svg><svg class="i"><use href="#i-term"/></svg><svg class="i"><use href="#i-globe"/></svg></span></div>
            <p class="say">The checkout page matches the frame and the tests pass. I opened a pull request for review.</p>
            <div class="turn">3m 12s<span class="ib"><svg class="i"><use href="#i-copy"/></svg></span><span class="ib"><svg class="i"><use href="#i-dots"/></svg></span></div>
            <div class="fc">
              <div class="fc-h"><b>4 Files Changed</b><span>Review</span></div>
              <div class="fc-r"><svg class="i"><use href="#i-file"/></svg>CheckoutPage.tsx<em class="num"><span class="add">+124</span><span class="del">−38</span></em></div>
              <div class="fc-r"><svg class="i"><use href="#i-file"/></svg>OrderSummary.tsx<em class="num"><span class="add">+41</span><span class="del">−0</span></em></div>
              <div class="fc-r"><svg class="i"><use href="#i-file"/></svg>checkout.test.ts<em class="num"><span class="add">+36</span><span class="del">−12</span></em></div>
              <div class="fc-r"><svg class="i"><use href="#i-file"/></svg>checkout.css<em class="num"><span class="add">+9</span><span class="del">−6</span></em></div>
            </div>
          </div>
          <div class="cmp" style="margin:12px">
            <div class="cmp-in"><span class="ph">Send follow up</span></div>
            <div class="cmp-row"><span class="ib"><svg class="i"><use href="#i-plus"/></svg></span><span class="model"><svg class="lg"><use href="#a-claude"/></svg>Opus 5.5 <em>Medium</em></span><span class="grow"></span><span class="gauge"></span><span class="send"><svg class="i"><use href="#i-up"/></svg></span></div>
          </div>
        </section>
        <section class="wb">
          <div class="wb-tabs"><span class="wt">Files</span><span class="wt">Design</span><span class="wt">Changes <small>4</small></span><span class="wt on">Review</span><span class="wt">Agents</span><span class="wt"><svg class="i"><use href="#i-gear"/></svg>Setup</span><span class="grow"></span><span class="ib"><svg class="i"><use href="#i-panel-r"/></svg></span></div>
          <div class="pr">
            <span class="pill-open"><svg class="i"><use href="#i-pr"/></svg>Open</span>
            <div class="pr-n">#214</div>
            <div class="pr-t">Checkout redesign</div>
            <div class="pr-m"><span class="pr-av">M</span><span style="color:var(--fg2)">maya-chen</span><span class="br" style="margin-left:8px">main</span><svg class="i" style="width:12px;height:12px;color:var(--fg3)"><use href="#i-left"/></svg><span class="br">checkout-redesign</span><span class="ib" style="width:24px;height:24px"><svg class="i" style="width:12px;height:12px"><use href="#i-copy"/></svg></span></div>
            <div class="pr-s">Opened 2m ago · 4 files<span class="num"><span class="add">+210</span> <span class="del">−56</span></span></div>
            <div class="pr-tabs" id="prTabs"><button type="button" class="wt on" data-tab="overview">Overview</button><span class="wt">Description</span><span class="wt">Activity</span><button type="button" class="wt" data-tab="checks">Checks <small id="prChecksN">4</small></button><span class="wt">Commits</span></div>

            <div id="prOverview">
              <div class="pr-sum">4 files changed <span class="num"><span class="add">+210</span> <span class="del">−56</span></span></div>
              <div class="fcard">
                <div class="fcard-h"><svg class="i"><use href="#i-chev"/></svg>src/pages/<b>CheckoutPage.tsx</b><span class="grow"></span><span class="num" style="font-family:var(--font-sans)"><span class="add">+124</span> <span class="del">−38</span></span><button type="button" class="cb" id="prViewed" aria-label="Viewed"><svg class="i"><use href="#i-check"/></svg></button></div>
                <div class="dl"><i></i><u>8</u><span><span class="kw">import</span> { PaymentForm } <span class="kw">from</span> <span class="st">'../components/PaymentForm'</span></span></div>
                <div class="dl a" style="--i:0"><i></i><u>9</u><span><span class="kw">import</span> { OrderSummary } <span class="kw">from</span> <span class="st">'../components/OrderSummary'</span></span></div>
                <div class="dl a" style="--i:1"><i></i><u>10</u><span><span class="kw">import</span> { useOrder } <span class="kw">from</span> <span class="st">'../lib/order'</span></span></div>
                <div class="dl"><i></i><u>11</u><span> </span></div>
                <div class="dl"><i></i><u>12</u><span><span class="kw">export function</span> <span class="fn">CheckoutPage</span>() {</span></div>
                <div class="dl d" style="--i:2"><i></i><u>13</u><span>  <span class="kw">return</span> &lt;<span class="id">LegacyCheckout</span> /&gt;</span></div>
                <div class="dl a" style="--i:3"><i></i><u>13</u><span>  <span class="kw">const</span> <span class="id">order</span> = <span class="fn">useOrder</span>()</span></div>
                <div class="dl a" style="--i:4"><i></i><u>14</u><span>  <span class="kw">return</span> (</span></div>
                <div class="dl a" style="--i:5"><i></i><u>15</u><span>    &lt;<span class="id">Page</span> title=<span class="st">"Checkout"</span>&gt;</span></div>
                <div class="dl a" style="--i:6"><i></i><u>16</u><span>      &lt;<span class="id">PaymentForm</span> onSubmit={order.pay} /&gt;</span></div>
                <div class="dl a" style="--i:7"><i></i><u>17</u><span>      &lt;<span class="id">OrderSummary</span> items={order.items} /&gt;</span></div>
                <div class="dl a" style="--i:8"><i></i><u>18</u><span>    &lt;/<span class="id">Page</span>&gt;</span></div>
                <div class="dl a" style="--i:9"><i></i><u>19</u><span>  )</span></div>
                <div class="dl"><i></i><u>20</u><span>}</span></div>
              </div>
              <div class="fcard">
                <div class="fcard-h"><svg class="i"><use href="#i-chev"/></svg>src/components/<b>OrderSummary.tsx</b><span class="tag-new">New</span><span class="grow"></span><span class="num" style="font-family:var(--font-sans)"><span class="add">+41</span></span><span class="cb"></span></div>
                <div class="dl a" style="--i:10"><i></i><u>1</u><span><span class="kw">export function</span> <span class="fn">OrderSummary</span>({ items }: <span class="id">Props</span>) {</span></div>
              </div>
            </div>

            <div id="prChecks" class="gone">
              <div class="pr-sum" id="prChecksSum">Running 4 checks</div>
              <div class="fcard" id="prChecksList">
                <div class="chk" data-ms="700"><span class="ld"><i></i><i></i><i></i><i></i></span>Typecheck<small>38s</small></div>
                <div class="chk" data-ms="1300"><span class="ld"><i></i><i></i><i></i><i></i></span>Lint<small>21s</small></div>
                <div class="chk" data-ms="2100"><span class="ld"><i></i><i></i><i></i><i></i></span>Unit tests<small>1m 12s</small></div>
                <div class="chk" data-ms="3000"><span class="ld"><i></i><i></i><i></i><i></i></span>UI smoke<small>2m 05s</small></div>
              </div>
            </div>
          </div>
        </section>
      </div></div>
    </div>
    <div class="points rv">
      <div><h3>Every change, file by file</h3><p>Read all, staged, unstaged and uncommitted changes for each workspace before anything reaches your main branch.</p></div>
      <div><h3>Agents check their own work</h3><p>Agents can use the built-in browser, Mac apps and simulators to click through what they built, then show you the result.</p></div>
      <div><h3>Pull requests without leaving</h3><p>Commit, push, open a pull request and follow its checks from the same window you reviewed the diff in.</p></div>
    </div>
  </div>
</section>

<!-- ═════════ Steps ═════════ -->
<section class="section" id="how">
  <div class="wrap">
    <div class="section-head rv">
      <h2 class="h2"><span class="soft">From a task</span> to a merged pull request.</h2>
    </div>
    <div class="steps rv">
      <div class="step"><span>01</span><h3>Open a repository</h3><p>Point Zeros at a project on your Mac and set its setup and run commands once.</p></div>
      <div class="step"><span>02</span><h3>Hand out tasks</h3><p>Start a workspace for each task, on your Mac or in the cloud, and choose an agent.</p></div>
      <div class="step"><span>03</span><h3>Steer the work</h3><p>Follow each conversation, answer questions, and attach a frame or a page element as context.</p></div>
      <div class="step"><span>04</span><h3>Review and merge</h3><p>Read the diff, check the preview, open the pull request and merge it.</p></div>
    </div>
  </div>
</section>

<!-- ═════════ Trust ═════════ -->
<section class="section" id="trust">
  <div class="wrap">
    <div class="section-head rv">
      <h2 class="h2"><span class="soft">Your code, your keys,</span> your choice of machine.</h2>
    </div>
    <div class="trust rv">
      <div class="trust-card"><svg aria-hidden="true"><use href="#i-code"/></svg><h3>Open source</h3><p>MIT licensed. Read the code, build it yourself or fork it.</p></div>
      <div class="trust-card"><svg aria-hidden="true"><use href="#i-laptop"/></svg><h3>Local first</h3><p>Local workspaces, conversations and settings are stored on your Mac.</p></div>
      <div class="trust-card"><svg aria-hidden="true"><use href="#i-key"/></svg><h3>Direct to your provider</h3><p>On your Mac, your agents talk to the provider you choose directly, not through Zeros.</p></div>
      <div class="trust-card"><svg aria-hidden="true"><use href="#i-shield"/></svg><h3>Private by default</h3><p>Usage analytics hold no code, prompts or file paths, and can be turned off.</p></div>
    </div>
  </div>
</section>

<!-- ═════════ FAQ ═════════ -->
<section class="section" id="faq">
  <div class="wrap faq">
    <h2 class="h2 rv">Questions, answered.</h2>
    <div class="rv">
      <details open><summary>What is Zeros?<svg aria-hidden="true"><use href="#i-plus"/></svg></summary><p>Zeros is an agentic development environment for Mac. It runs coding agents in parallel, each in its own workspace, and puts a design canvas, a browser and code review in the same window.</p></details>
      <details><summary>Which agents does Zeros support?<svg aria-hidden="true"><use href="#i-plus"/></svg></summary><p>Claude Code, Codex and Cursor. You sign in with your own accounts. Zeros does not resell model access.</p></details>
      <details><summary>Can agents keep working when my laptop is closed?<svg aria-hidden="true"><use href="#i-plus"/></svg></summary><p>Yes, in a cloud workspace. It runs on its own machine, so the agent keeps going while your Mac sleeps and the work is waiting when you open it again.</p></details>
      <details><summary>Is Zeros free?<svg aria-hidden="true"><use href="#i-plus"/></svg></summary><p>The Mac app is free and open source under the MIT license. You pay your agent provider as usual.</p></details>
      <details><summary>Does my code leave my machine?<svg aria-hidden="true"><use href="#i-plus"/></svg></summary><p>In a local workspace your code stays on your Mac, and your agents send what they need directly to the provider you choose. Our server gets the beginning of a new chat, to give it a name. Cloud workspaces run your repository on a cloud machine. The privacy page has the details.</p></details>
      <details><summary>How is the design canvas different from Figma?<svg aria-hidden="true"><use href="#i-plus"/></svg></summary><p>Frames are HTML and CSS files stored in your repository. People and agents edit the same source, and a frame can be attached to a task as the reference to build from.</p></details>
      <details><summary>Which platforms are supported?<svg aria-hidden="true"><use href="#i-plus"/></svg></summary><p>macOS on Apple silicon today. Windows and Linux are not available yet.</p></details>
    </div>
  </div>
</section>

<section class="closing">
  <div class="wrap rv">
    <h2>Put your agents to work.</h2>
    <p>Download Zeros and run your first three tasks in parallel.</p>
    <div class="cta">
      <a class="btn btn-primary" href="${DOWNLOAD_URL}"><svg aria-hidden="true"><use href="#i-apple"/></svg>Download for Mac</a>
      <a class="btn btn-secondary" href="${GITHUB_URL}"><svg aria-hidden="true"><use href="#i-github"/></svg>View on GitHub</a>
    </div>
    <p class="meta" style="margin-top:16px;font-size:13.5px">Free and open source. macOS on Apple silicon.</p>
  </div>
</section>

</main>

<footer class="footer">
  <div class="wrap">
    <div class="footer-in">
      <div class="footer-brand">
        <a class="brand" href="/" aria-label="Zeros home"><svg class="mark" aria-hidden="true"><use href="#z-mark"/></svg><svg class="word" aria-hidden="true"><use href="#z-word"/></svg></a>
        <p>The agentic development environment for code and design.</p>
      </div>
      <div><h4>Product</h4><ul><li><a href="#agents">Agents</a></li><li><a href="#design">Design</a></li><li><a href="#cloud">Cloud</a></li><li><a href="#review">Review</a></li><li><a href="${DOWNLOAD_URL}">Download</a></li></ul></div>
      <div><h4>Resources</h4><ul><li><a href="${DOCS_URL}">Docs</a></li><li><a href="/changelog">Changelog</a></li><li><a href="${GITHUB_URL}">GitHub</a></li><li><a href="mailto:hi@zeros.build">Contact</a></li></ul></div>
      <div><h4>Legal</h4><ul><li><a href="/privacy">Privacy</a></li><li><a href="/terms">Terms</a></li></ul></div>
    </div>
    <div class="legal"><span>© 2026 Zeros</span><span>Claude Code, Codex and Cursor are trademarks of their owners.</span></div>
  </div>
</footer>
`

/** Structured data for search: the app and the FAQ on this page. */
export const HOME_JSON_LD: readonly string[] = [
  '{"@context":"https://schema.org","@type":"SoftwareApplication","name":"Zeros","applicationCategory":"DeveloperApplication","operatingSystem":"macOS","description":"An open-source agentic development environment for Mac. Run coding agents in parallel workspaces, locally or in the cloud, beside a design canvas in your repository.","url":"https://zeros.build/","downloadUrl":"https://github.com/Withso/zeros/releases/latest/download/Zeros-arm64.dmg","license":"https://opensource.org/licenses/MIT","offers":{"@type":"Offer","price":"0","priceCurrency":"USD"}}',
  '{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"What is Zeros?","acceptedAnswer":{"@type":"Answer","text":"Zeros is an agentic development environment for Mac. It runs coding agents in parallel, each in its own workspace, and puts a design canvas, a browser and code review in the same window."}},{"@type":"Question","name":"Which agents does Zeros support?","acceptedAnswer":{"@type":"Answer","text":"Claude Code, Codex and Cursor. You sign in with your own accounts. Zeros does not resell model access."}},{"@type":"Question","name":"Can agents keep working when my laptop is closed?","acceptedAnswer":{"@type":"Answer","text":"Yes, in a cloud workspace. It runs on its own machine, so the agent keeps going while your Mac sleeps and the work is waiting when you open it again."}},{"@type":"Question","name":"Is Zeros free?","acceptedAnswer":{"@type":"Answer","text":"The Mac app is free and open source under the MIT license. You pay your agent provider as usual."}},{"@type":"Question","name":"Does my code leave my machine?","acceptedAnswer":{"@type":"Answer","text":"In a local workspace your code stays on your Mac, and your agents send what they need directly to the provider you choose. Our server gets the beginning of a new chat, to give it a name. Cloud workspaces run your repository on a cloud machine. The privacy page has the details."}},{"@type":"Question","name":"How is the design canvas different from Figma?","acceptedAnswer":{"@type":"Answer","text":"Frames are HTML and CSS files stored in your repository. People and agents edit the same source, and a frame can be attached to a task as the reference to build from."}},{"@type":"Question","name":"Which platforms are supported?","acceptedAnswer":{"@type":"Answer","text":"macOS on Apple silicon today. Windows and Linux are not available yet."}}]}',
]
