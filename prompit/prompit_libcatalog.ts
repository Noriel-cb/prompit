// prompit_libcatalog.ts
// LIBRARY's recommended libraries (v12.96): the signed catalog, what is already on the shelf, and the download.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.
//
// The operator's ask (4 November 2026): each recommended library gets a DOWNLOAD button; nothing is fetched until the
// operator OKs a popup that says what will happen; files come only from the official source. So:
//  - every figure a download is checked against is pinned HERE, in signed code: the npm tarball's URL, its exact size,
//    npm's own SHA-512 for it, its unpacked size, and each file's path in it, size and SHA-256. Nothing is looked up at
//    run time, and a new library or version arrives only with a new signed release;
//  - the one destination is registry.npmjs.org, where each project publishes its own package (its official GitHub
//    repository's package.json names that exact package; checked for each one when the catalog was built);
//  - the fetch runs in a separate child (prompit_libfetch.ts) that may reach only that host and write only the
//    `.part` files named for it. This server's own --allow-net stays loopback only;
//  - the server checks every written file again, moves it onto the shelf only if nothing is there already, and
//    never seals: a downloaded library is served to pages only after the operator presses SEAL.
//
// How the pins were made (4 November 2026, in the cloud): for each package, the newest stable version no newer than its
// `latest` tag and published on or before 21 October 2026 (at least 14 days old); the tarball downloaded from the
// registry, checked against the registry's own `integrity`, and opened to hash the files below.
// DOMPurify was moved to 3.5.0 on 6 December 2026, the same way (published 22 November, 14 days old; 3.5.0 is the first
// with the fixes for CVE-2026-144292 and CVE-2026-140391; its purify.min.js matches the GitHub tag's byte for byte).
// Seven more were pinned on 8 December 2026, the same way (published on or before 24 November 2026): Tailwind CSS,
// Bootstrap, anime.js, Cytoscape.js, Preact, canvas-confetti and simple-statistics. Each repository's package.json, read
// at the release's tag (simple-statistics: its main branch), names that package and version; where the tag holds the
// built files (anime.js, Bootstrap, Cytoscape.js) the pinned files match them byte for byte. For six, npm's build
// statement for the version also names the project's own GitHub repository and the workflow that published it (read
// from the registry; its signature not verified). anime.js 4.5.0 has none: it came from its author's own npm account.

import { joinPath, lstatSafe, sha256HexBytes } from "./prompit_core.ts";
import { SCRIPT_DIR } from "./prompit_config.ts";
import { safeTarget } from "./prompit_paths.ts";
import { SHELF_DIR, refreshShelf } from "./prompit_shelf.ts";
import { linuxRun } from "./prompit_deploylinux.ts";
import { appendAlert } from "./prompit_state.ts";
import { loopAudit } from "./prompit_record.ts";
import { json } from "./prompit_wire.ts";

export interface LibFile { member: string; name: string; size: number; sha256: string }
export interface LibEntry {
  id: string; label: string; version: string; published: string;
  purpose: string; licence: string; licenceNote?: string;
  pkg: string; repo: string;
  tarball: string; tarSize: number; tarBytes: number; sha512: string;
  files: LibFile[];
}

/** The one host a library comes from. prompit_libfetch.ts refuses any other, and its permission line names only this. */
export const LIB_HOST = "registry.npmjs.org";
export const LIBFETCH_SCRIPT = "prompit_libfetch.ts";

export const LIBRARY_CATALOG: readonly LibEntry[] = [
  {
    id: "dompurify", label: "DOMPurify", version: "3.5.0", published: "2026-11-22",
    purpose: "Cleans HTML before a page shows it. Use it with marked.",
    licence: "MPL-2.0 or Apache-2.0",
    pkg: "dompurify", repo: "https://github.com/cure53/DOMPurify",
    tarball: "https://registry.npmjs.org/dompurify/-/dompurify-3.5.0.tgz", tarSize: 337941, tarBytes: 1648640,
    sha512: "LYC0ZkE8P1V42JsRYTwMdme/2ET8SpOc5AA2eOFjP/IadvRd2fwiT4TVz5vkfy0XUx12aS2UaRkTnfVPNOv9vw==",
    files: [
      { member: "package/dist/purify.min.js", name: "purify.min.js", size: 30839, sha256: "f69a46022ab1f53e969c8ebbca98172c8995785a9b3be72ea4a12d25b1a1bf67" },
    ],
  },
  {
    id: "marked", label: "marked", version: "18.1.1", published: "2026-10-12",
    purpose: "Turns Markdown into HTML for reports and notes. Pass its output through DOMPurify.",
    licence: "MIT",
    pkg: "marked", repo: "https://github.com/markedjs/marked",
    tarball: "https://registry.npmjs.org/marked/-/marked-18.1.1.tgz", tarSize: 131664, tarBytes: 527360,
    sha512: "zEGgrtUG8crk+TrMacJSVABU4DYDDkS8uqgU3ohrn/2fW9C2AEfUrO3m6IhpIpQpl7YcVpiXXC9cSMWDANT3dg==",
    files: [
      { member: "package/lib/marked.umd.js", name: "marked.umd.js", size: 47956, sha256: "b82b9334406d8bdd16b6236c08de1cb65b2a859873ca9503d9cc0b292ca3c12a" },
    ],
  },
  {
    id: "papaparse", label: "Papa Parse", version: "5.7.0", published: "2026-08-24",
    purpose: "Reads and writes CSV files.",
    licence: "MIT",
    pkg: "papaparse", repo: "https://github.com/mholt/PapaParse",
    tarball: "https://registry.npmjs.org/papaparse/-/papaparse-5.7.0.tgz", tarSize: 48656, tarBytes: 290816,
    sha512: "qBGxg/7Q3Kl9Wfhrz2Z74UnvnHTXLNG6jmKJFeBvP2+y4lV7So+7SR62+Zd47JvdrCkX+nDcnr0ObPzek/+6RA==",
    files: [
      { member: "package/papaparse.min.js", name: "papaparse.min.js", size: 18874, sha256: "4d5d2d6e3282b66aafaa5e6de8ca3ae06f8d3440111ae99c6a30f6c00cfac33e" },
    ],
  },
  {
    id: "chartjs", label: "Chart.js", version: "4.5.1", published: "2025-10-13",
    purpose: "Charts and dashboards.",
    licence: "MIT",
    pkg: "chart.js", repo: "https://github.com/chartjs/Chart.js",
    tarball: "https://registry.npmjs.org/chart.js/-/chart.js-4.5.1.tgz", tarSize: 1576314, tarBytes: 6272512,
    sha512: "GIjfiT9dbmHRiYi6Nl2yFCq7kkwdkp1W/lp2J99rX0yo9tgJGn3lKQATztIjb5tVtevcBtIdICNWqlq5+E8/Pw==",
    files: [
      { member: "package/dist/chart.umd.min.js", name: "chart.umd.min.js", size: 208522, sha256: "48444a82d4edcb5bec0f1965faacdde18d9c17db3063d042abada2f705c9f54a" },
    ],
  },
  {
    id: "alpine", label: "Alpine.js", version: "3.17.5", published: "2026-10-20",
    purpose: "Small interactive pages without a build step.",
    licence: "MIT",
    pkg: "alpinejs", repo: "https://github.com/alpinejs/alpine",
    tarball: "https://registry.npmjs.org/alpinejs/-/alpinejs-3.17.5.tgz", tarSize: 177745, tarBytes: 743424,
    sha512: "XewMqRC6zjy8iaUPn86dxjvooAsNai3hUtQbdn0A5H2w7Jt10xHGZ1SczN5+Dvp3UKkuSEt9moy/UaUWOwKdnQ==",
    files: [
      { member: "package/dist/cdn.min.js", name: "alpine.min.js", size: 55935, sha256: "b4036e9e9ac22fa6f6ae1ba292e015e1f3e9c85d0d79e73e4c8eb9bb139b522e" },
    ],
  },
  {
    id: "fuse", label: "Fuse.js", version: "7.5.0", published: "2026-07-13",
    purpose: "Fuzzy search over lists and notes.",
    licence: "Apache-2.0",
    pkg: "fuse.js", repo: "https://github.com/krisk/Fuse",
    tarball: "https://registry.npmjs.org/fuse.js/-/fuse.js-7.5.0.tgz", tarSize: 113150, tarBytes: 433152,
    sha512: "sQtrEfA+ez/3G0cCZecF70oqpCRttCexYUG4mUrtWL49ULUzUyxokt5kyqwtKzj1270RaKih+hcP3qLcumccow==",
    files: [
      { member: "package/dist/fuse.min.mjs", name: "fuse.min.mjs", size: 26095, sha256: "5ab524d12492bb233568e9600046e1aaa9623d36ebe689589144f7dc9b1da6f7" },
    ],
  },
  {
    id: "dayjs", label: "Day.js", version: "1.11.23", published: "2026-08-17",
    purpose: "Dates and times.",
    licence: "MIT",
    pkg: "dayjs", repo: "https://github.com/iamkun/dayjs",
    tarball: "https://registry.npmjs.org/dayjs/-/dayjs-1.11.23.tgz", tarSize: 148204, tarBytes: 1051136,
    sha512: "QDTCU0M0MxR3hQfnlDJfwekQiaanm1ubOD231u73WBckQ/fsamwRLiE2GBz6D3a/xF1NgfiDLJjXBa1hYOYTtQ==",
    files: [
      { member: "package/dayjs.min.js", name: "dayjs.min.js", size: 7161, sha256: "0198dd0b1f760cded169c7e7ff7eaf56bc36c4c22c7c9b7c683e59437ed8700e" },
    ],
  },
  {
    id: "jszip", label: "JSZip", version: "3.10.2", published: "2026-09-08",
    purpose: "Makes and reads .zip files in a page.",
    licence: "MIT or GPL-3.0 (use it under MIT)",
    pkg: "jszip", repo: "https://github.com/Stuk/jszip",
    tarball: "https://registry.npmjs.org/jszip/-/jszip-3.10.2.tgz", tarSize: 179348, tarBytes: 735744,
    sha512: "3l+rb15IOWtUhU0H5MFqES/T6Kh7abYwjosBey/vD6hDt8zoEffkSC5Ws5SGtgVw3gBx2NEbhTeSW1+kWkpyTQ==",
    files: [
      { member: "package/dist/jszip.min.js", name: "jszip.min.js", size: 97781, sha256: "7f839b2d4688b845c105ebf5d2f9803075f91ea0fe72bdaac176c3a04dd3d2c1" },
    ],
  },
  {
    id: "pico", label: "Pico CSS", version: "2.1.1", published: "2025-03-15",
    purpose: "Clean default styling for any page, no classes needed.",
    licence: "MIT",
    pkg: "@picocss/pico", repo: "https://github.com/picocss/pico",
    tarball: "https://registry.npmjs.org/@picocss/pico/-/pico-2.1.1.tgz", tarSize: 2694953, tarBytes: 19779584,
    sha512: "kIDugA7Ps4U+2BHxiNHmvgPIQDWPDU4IeU6TNRdvXQM1uZX+FibqDQT2xUOnnO2yq/LUHcwnGlu1hvf4KfXnMg==",
    files: [
      { member: "package/css/pico.classless.min.css", name: "pico.classless.min.css", size: 71040, sha256: "61207a40ffc02a42d1e50143651c121beab70ed413c934c1ff84fa263ba436b0" },
    ],
  },
  {
    id: "d3", label: "D3", version: "7.9.0", published: "2024-03-12",
    purpose: "Custom data graphics.",
    licence: "ISC",
    pkg: "d3", repo: "https://github.com/d3/d3",
    tarball: "https://registry.npmjs.org/d3/-/d3-7.9.0.tgz", tarSize: 233671, tarBytes: 877056,
    sha512: "e1U46jVP+w7Iut8Jt8ri1YsPOvFpg46k+K8TpCb0P+zjCkjkPnV7WzfDJzMHy1LnA+wj5pLT1wjO901gLXeEhA==",
    files: [
      { member: "package/dist/d3.min.js", name: "d3.min.js", size: 279706, sha256: "f2094bbf6141b359722c4fe454eb6c4b0f0e42cc10cc7af921fc158fceb86539" },
    ],
  },
  {
    id: "uplot", label: "uPlot", version: "1.6.32", published: "2025-03-14",
    purpose: "Fast time-series charts.",
    licence: "MIT",
    pkg: "uplot", repo: "https://github.com/leeoniya/uPlot",
    tarball: "https://registry.npmjs.org/uplot/-/uplot-1.6.32.tgz", tarSize: 164279, tarBytes: 553984,
    sha512: "KIMVnG68zvu5XXUbC4LQEPnhwOxBuLyW1AHtpm6IKTXImkbLgkMy+jabjLgSLMasNuGGzQm/ep3tOkyTxpiQIw==",
    files: [
      { member: "package/dist/uPlot.iife.min.js", name: "uplot.iife.min.js", size: 51081, sha256: "19c8d4c6ad88929a79f4ae49d6f7161566dfd0ba3d15cc495e974f787eb78f1f" },
      { member: "package/dist/uPlot.min.css", name: "uplot.min.css", size: 1857, sha256: "df630c6a8d6f8eeaff264b50f73ce5b114f646ffd9a0bb74f049b0a00135fa04" },
    ],
  },
  {
    id: "mathjs", label: "math.js", version: "15.2.0", published: "2026-04-07",
    purpose: "Maths expressions, units and matrices.",
    licence: "Apache-2.0",
    pkg: "mathjs", repo: "https://github.com/josdejong/mathjs",
    tarball: "https://registry.npmjs.org/mathjs/-/mathjs-15.2.0.tgz", tarSize: 1715036, tarBytes: 11324928,
    sha512: "UAQzSVob9rNLdGpqcFMYmSu9dkuLYy7Lr2hBEQS5SHQdknA9VppJz3cy2KkpMzTODunad6V6cNv+5kOLsePLow==",
    files: [
      { member: "package/lib/browser/math.js", name: "math.js", size: 649724, sha256: "b4de1e31da7797c3daaf7b8dae3b1d8bb0a7296c9cc8590f9359ac0250f8ddd6" },
    ],
  },
  {
    id: "highlightjs", label: "highlight.js", version: "11.12.0", published: "2026-08-12",
    purpose: "Coloured code in pages, with a dark theme.",
    licence: "BSD-3-Clause",
    pkg: "@highlightjs/cdn-assets", repo: "https://github.com/highlightjs/highlight.js",
    tarball: "https://registry.npmjs.org/@highlightjs/cdn-assets/-/cdn-assets-11.12.0.tgz", tarSize: 838107, tarBytes: 5051392,
    sha512: "KvOKXODaiFmId9xaq3xc5xCL66wVLUuOngDbO9B/kewbFTqdGbn2nJxNhN3H5R1cgDTVj6R8vH0zgiNDEGjpDw==",
    files: [
      { member: "package/highlight.min.js", name: "highlight.min.js", size: 129254, sha256: "8ab71eb09c51f501e5e25157d9cff100e46cc29bcbfc744d0b746d451fca7f53" },
      { member: "package/styles/github-dark.min.css", name: "highlight-github-dark.min.css", size: 1315, sha256: "9f208d022102b1d0c7aebfecd8e42ca7997d5de636649d2b31ea63093d809019" },
    ],
  },
  {
    id: "sortable", label: "SortableJS", version: "1.15.7", published: "2026-02-11",
    purpose: "Drag-to-reorder lists and boards.",
    licence: "MIT",
    pkg: "sortablejs", repo: "https://github.com/SortableJS/Sortable",
    tarball: "https://registry.npmjs.org/sortablejs/-/sortablejs-1.15.7.tgz", tarSize: 155441, tarBytes: 651776,
    sha512: "Kk8wLQPlS+yi1ZEf48a4+fzHa4yxjC30M/Sr2AnQu+f/MPwvvX9XjZ6OWejiz8crBsLwSq8GHqaxaET7u6ux0A==",
    files: [
      { member: "package/Sortable.min.js", name: "sortable.min.js", size: 45478, sha256: "bf4241bc73fef7f11c59a283a69fe8051cdd31c6d8ff5a2b9ba219e7831fcf76" },
    ],
  },
  {
    id: "three", label: "three.js", version: "0.186.1", published: "2026-09-24",
    purpose: "3D scenes. Two files: three.module.js loads three.core.js.",
    licence: "MIT",
    pkg: "three", repo: "https://github.com/mrdoob/three.js",
    tarball: "https://registry.npmjs.org/three/-/three-0.186.1.tgz", tarSize: 4648523, tarBytes: 21414400,
    sha512: "blFeqb49wRCSGUGj7gtpfnSGHy2lwDk94RhUmS1c/hTby70kvChbWpkJ4Pm1390LqzzvTmzgXKHPEafJwCb8jA==",
    files: [
      { member: "package/build/three.module.js", name: "three.module.js", size: 662772, sha256: "9052042d676cb0fdc1ddfefe193053f34b7ac0513a616fdac4535d49987812ea" },
      { member: "package/build/three.core.js", name: "three.core.js", size: 1458113, sha256: "9edde002b066a9a05676a6127f67735b62baf399bdea529f2f7e31657da769e6" },
    ],
  },
  {
    id: "matter", label: "Matter.js", version: "0.20.0", published: "2024-06-23",
    purpose: "2D physics.",
    licence: "MIT",
    pkg: "matter-js", repo: "https://github.com/liabru/matter-js",
    tarball: "https://registry.npmjs.org/matter-js/-/matter-js-0.20.0.tgz", tarSize: 196678, tarBytes: 957440,
    sha512: "iC9fYR7zVT3HppNnsFsp9XOoQdQN2tUyfaKg4CHLH8bN+j6GT4Gw7IH2rP0tflAebrHFw730RR3DkVSZRX8hwA==",
    files: [
      { member: "package/build/matter.min.js", name: "matter.min.js", size: 83476, sha256: "72d30be0f579eb02ce1e0b6f9d359a4f392e6837e5a26ba8be5dbee7f88e24ae" },
    ],
  },
  {
    id: "phaser", label: "Phaser", version: "4.2.1", published: "2026-07-09",
    purpose: "2D games.",
    licence: "MIT",
    pkg: "phaser", repo: "https://github.com/phaserjs/phaser",
    tarball: "https://registry.npmjs.org/phaser/-/phaser-4.2.1.tgz", tarSize: 19535072, tarBytes: 115288064,
    sha512: "WUNwCPJpdjvZiuT6SgCfYVW8Qw/3j0jJ4ws7P2QkhFLFu74sbGuyHJcbFueGkY/AYO4Pi47bNQXn1OCJeLX//w==",
    files: [
      { member: "package/dist/phaser.min.js", name: "phaser.min.js", size: 1375976, sha256: "66348b1b5141e49b7d5ebbe688cddcb502eab1cb00f21c538686a5b2c5abe4de" },
    ],
  },
  {
    id: "tone", label: "Tone.js", version: "15.1.22", published: "2025-04-27",
    purpose: "Music and sound synthesis.",
    licence: "MIT",
    pkg: "tone", repo: "https://github.com/Tonejs/Tone.js",
    tarball: "https://registry.npmjs.org/tone/-/tone-15.1.22.tgz", tarSize: 1059682, tarBytes: 6083072,
    sha512: "TCScAGD4sLsama5DjvTUXlLDXSqPealhL64nsdV1hhr6frPWve0DeSo63AKnSJwgfg55fhvxj0iPPRwPN5o0ag==",
    files: [
      { member: "package/build/Tone.js", name: "tone.js", size: 345500, sha256: "e290952fa43d9a7a780182a83c6fccf44d79cb7ae2cba102ef1f2b9d98124e22" },
    ],
  },
  {
    id: "howler", label: "howler.js", version: "2.2.4", published: "2023-09-19",
    purpose: "Sound playback.",
    licence: "MIT",
    pkg: "howler", repo: "https://github.com/goldfire/howler.js",
    tarball: "https://registry.npmjs.org/howler/-/howler-2.2.4.tgz", tarSize: 72709, tarBytes: 326144,
    sha512: "iARIBPgcQrwtEr+tALF+rapJ8qSc+Set2GJQl7xT1MQzWaVkFebdJhR3alVlSiUf5U7nAANKuj3aWpwerocD5w==",
    files: [
      { member: "package/dist/howler.min.js", name: "howler.min.js", size: 36173, sha256: "736c339444c88baad593e24afdf1d6e8f574019b4e37a110ecb453ff745ffd41" },
    ],
  },
  {
    id: "tailwind", label: "Tailwind CSS", version: "4.3.5", published: "2026-11-06",
    purpose: "Styles a page from Tailwind's class names, in the browser, with no build step.",
    licence: "MIT",
    pkg: "@tailwindcss/browser", repo: "https://github.com/tailwindlabs/tailwindcss",
    tarball: "https://registry.npmjs.org/@tailwindcss/browser/-/browser-4.3.5.tgz", tarSize: 77559, tarBytes: 295424,
    sha512: "jm+efl1BzNaCMLSd1gSApQjaXYbuiwUtJLVPA2JVEZqN1MluOlZLR2LVnWvokY9B6Di1uJKq4SGMS/rupr0kbg==",
    files: [
      { member: "package/dist/index.global.js", name: "tailwind.browser.js", size: 287414, sha256: "2d0753619d37bb4452761b874ffc6ae6429e9e051eb26f44c5ac83c7362fc7b1" },
    ],
  },
  {
    id: "bootstrap", label: "Bootstrap", version: "5.3.9", published: "2026-11-11",
    purpose: "Ready-made buttons, forms, grids and dialogs. The .js file is needed only for the parts that open and close.",
    licence: "MIT",
    pkg: "bootstrap", repo: "https://github.com/twbs/bootstrap",
    tarball: "https://registry.npmjs.org/bootstrap/-/bootstrap-5.3.9.tgz", tarSize: 1686773, tarBytes: 9820160,
    sha512: "20cU0rcfw8WdxtVbmfU+xT2EjvVTw9Ror/h1Qvd7DXCujRg8OO9mdBCsmTHdJFf3BuadmBNJtgIuUXsBqSkk/w==",
    files: [
      { member: "package/dist/css/bootstrap.min.css", name: "bootstrap.min.css", size: 232360, sha256: "9caac977a0af0c2229abd397eee3345899c4020da2a1a0b711c1cc543fe3719d" },
      { member: "package/dist/js/bootstrap.bundle.min.js", name: "bootstrap.bundle.min.js", size: 80669, sha256: "4ad2ad30a7df1fa0a615c4cfeb1aeffbe92019a8dff0262c99464acbd56dca5c" },
    ],
  },
  {
    id: "anime", label: "anime.js", version: "4.5.0", published: "2026-06-22",
    purpose: "Animates elements, SVG and values on a timeline.",
    licence: "MIT",
    pkg: "animejs", repo: "https://github.com/juliangarnier/anime",
    tarball: "https://registry.npmjs.org/animejs/-/animejs-4.5.0.tgz", tarSize: 514152, tarBytes: 2298368,
    sha512: "NQimYX+lz8WaXonGS9zVVoviCIAjONeJayxacUditaivYLqyXgGjFKjuyl0aUUhFKm5MriX9ty1TGovNzoJQWA==",
    files: [
      { member: "package/dist/bundles/anime.umd.min.js", name: "anime.umd.min.js", size: 118043, sha256: "8d5b3a58a1f64023a04a4cedeef135a2263b18da04b35177ac13438a0bad033b" },
    ],
  },
  {
    id: "cytoscape", label: "Cytoscape.js", version: "3.35.0", published: "2026-11-10",
    purpose: "Draws networks and flow diagrams of linked nodes, and lays them out.",
    licence: "MIT",
    pkg: "cytoscape", repo: "https://github.com/cytoscape/cytoscape.js",
    tarball: "https://registry.npmjs.org/cytoscape/-/cytoscape-3.35.0.tgz", tarSize: 1406928, tarBytes: 5975040,
    sha512: "sMvBIXiGMnhkCaWz2R06FwF/27MNlS+Tqvi17foO9UhnUg3XGZccKjxsvEqQFAQYMSSZmN5SxYzUYlQ0DOJJ3g==",
    files: [
      { member: "package/dist/cytoscape.min.js", name: "cytoscape.min.js", size: 442752, sha256: "71fa9ebec21a7ca2c40cff6aacc30d1f6464e363662ad4b2c197e1adc770cd94" },
    ],
  },
  {
    id: "preact", label: "Preact", version: "11.2.0", published: "2026-11-06",
    purpose: "Components with no build step, as an ES module. preact-hooks.mjs imports \"preact\", so a page that uses it names preact.mjs in an import map.",
    licence: "MIT",
    pkg: "preact", repo: "https://github.com/preactjs/preact",
    tarball: "https://registry.npmjs.org/preact/-/preact-11.2.0.tgz", tarSize: 171631, tarBytes: 695296,
    sha512: "/HfHI/7N84e6GrWBJ3J280z3mLaRJiDcSvj/A+y/4AbLnND/1UlGHe1sR6oYuTGwId0nP7dqDU9OnLxMPZ7xBg==",
    files: [
      { member: "package/dist/preact.mjs", name: "preact.mjs", size: 11970, sha256: "bdcbd9abdf2c77c5c45326eab42191e949222d479d0d5f69467387a77040cb55" },
      { member: "package/hooks/dist/hooks.mjs", name: "preact-hooks.mjs", size: 3628, sha256: "e862ab2973aa6455eaa0f77c5d832d2157d6be59a17c8ba546550a575b58c6b4" },
    ],
  },
  {
    id: "confetti", label: "canvas-confetti", version: "1.9.4", published: "2025-10-25",
    purpose: "A confetti effect on a canvas.",
    licence: "ISC",
    pkg: "canvas-confetti", repo: "https://github.com/catdad/canvas-confetti",
    tarball: "https://registry.npmjs.org/canvas-confetti/-/canvas-confetti-1.9.4.tgz", tarSize: 20212, tarBytes: 98304,
    sha512: "yxQbJkAVrFXWNbTUjPqjF7G+g6pDotOUHGbkZq2NELZUMDpiJ85rIEazVb8GTaAptNW2miJAXbs1BtioA251Pw==",
    files: [
      { member: "package/dist/confetti.browser.js", name: "confetti.browser.js", size: 24914, sha256: "49f4bcbc56e7ceb5c3d25d13db1d0da965b6cd1c8a54a707bb055be0685b0a95" },
    ],
  },
  {
    id: "simple-statistics", label: "simple-statistics", version: "8.0.0", published: "2026-10-28",
    purpose: "Descriptive statistics, regression and sampling for plain arrays of numbers.",
    licence: "ISC",
    pkg: "simple-statistics", repo: "https://github.com/simple-statistics/simple-statistics",
    tarball: "https://registry.npmjs.org/simple-statistics/-/simple-statistics-8.0.0.tgz", tarSize: 350687, tarBytes: 1570816,
    sha512: "LiiSF7yROeA/ppntYUT4u1BiSgRPyDktmuNXX6fWFGKMgD69BM7lTwfA8IYProO9BBXlNJNxtm++dIYdrO09Uw==",
    files: [
      { member: "package/dist/simple-statistics.min.js", name: "simple-statistics.min.js", size: 28923, sha256: "12ab8ccc137efbbd02b12e8a55ea6434ce8d2ad8b467de476058c0abc0c043a3" },
    ],
  },
];

/** Every way an entry could be unfit, as sentences; empty when the catalog is sound. The suite holds it to empty,
 *  passing the shelf's own name rule and size cap from prompit_sign.ts (not imported here: the server must start
 *  without the signing tool, as prompit_shelf.ts does). */
export function catalogProblems(nameRe: RegExp, maxBytes: number, cat: readonly LibEntry[] = LIBRARY_CATALOG): string[] {
  const bad: string[] = [];
  const ids = new Set<string>(), names = new Set<string>();
  for (const e of cat) {
    if (!/^[a-z0-9-]{1,32}$/.test(e.id) || ids.has(e.id)) bad.push(`${e.id}: id`);
    ids.add(e.id);
    const pkgFile = e.pkg.split("/").pop();
    if (e.tarball !== `https://${LIB_HOST}/${e.pkg}/-/${pkgFile}-${e.version}.tgz`) bad.push(`${e.id}: the tarball is not the registry's own address for ${e.pkg}@${e.version}`);
    if (!/^\d+\.\d+\.\d+$/.test(e.version)) bad.push(`${e.id}: version`);
    if (!/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(e.repo)) bad.push(`${e.id}: repo`);
    if (!/^[A-Za-z0-9+/]{86}==$/.test(e.sha512)) bad.push(`${e.id}: sha512`);
    if (!(e.tarSize > 0 && e.tarBytes >= e.tarSize)) bad.push(`${e.id}: sizes`);
    if (!e.files.length) bad.push(`${e.id}: no files`);
    for (const f of e.files) {
      if (!nameRe.test(f.name)) bad.push(`${e.id}: ${f.name} is not a name the shelf takes`);
      if (names.has(f.name)) bad.push(`${e.id}: ${f.name} is named twice`);
      names.add(f.name);
      if (!(f.size > 0 && f.size <= maxBytes)) bad.push(`${e.id}: ${f.name} size`);
      if (!/^[0-9a-f]{64}$/.test(f.sha256)) bad.push(`${e.id}: ${f.name} sha256`);
      if (!/^package\/[A-Za-z0-9._\/-]+$/.test(f.member) || f.member.includes("..")) bad.push(`${e.id}: ${f.member}`);
    }
  }
  return bad;
}

/** The names on the shelf folder now (files only), for "already have it". */
function shelfNames(): Set<string> {
  try { return new Set([...Deno.readDirSync(SHELF_DIR)].filter((e) => e.isFile).map((e) => e.name)); } catch { return new Set(); }
}

/** What the shelf holds under a pinned file's name (v12.97): nothing, exactly the pinned bytes, or something else: another
 *  version, or a file of the operator's own. A name alone said "already there" for an older copy, so a library PROMPIT
 *  had never fetched left the list as if it had. Reads the file only when the size already agrees. */
function shelfHolds(f: LibFile): "no" | "same" | "other" {
  const p = joinPath(SHELF_DIR, f.name), st = lstatSafe(p);
  if (!st) return "no";
  if (!st.isFile || st.isSymlink || st.size !== f.size) return "other";
  try { return sha256HexBytes(Deno.readFileSync(p)) === f.sha256 ? "same" : "other"; } catch { return "other"; }
}

/** The shelf's own limit, SHELF_MAX_FILES in prompit_sign.ts (not imported here, as above; the suite holds them equal). */
export const LIB_SHELF_MAX = 32;
/** The files on the shelf that a seal counts toward that limit, judged as the seal judges a name by its ending. */
function shelfLibraryCount(): number {
  return [...shelfNames()].filter((n) => /\.(?:js|mjs|css)$/.test(n)).length;
}

/** GET /api/library/catalog: the catalog for the LIBRARY panel, each entry with the files of it already on the shelf
 *  (`have`: the pinned bytes) and any file of its name that is something else (`other`). */
export function libraryCatalogEndpoint(): Response {
  return json({
    ok: true, host: LIB_HOST,
    libraries: LIBRARY_CATALOG.map((e) => ({
      id: e.id, label: e.label, version: e.version, published: e.published, purpose: e.purpose,
      licence: e.licence, licence_note: e.licenceNote ?? null, pkg: e.pkg, repo: e.repo, url: e.tarball,
      files: e.files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 })),
      have: e.files.filter((f) => shelfHolds(f) === "same").map((f) => f.name),
      other: e.files.filter((f) => shelfHolds(f) === "other").map((f) => f.name),
    })),
  });
}

export type LibRunner = (bin: string, args: string[], timeoutMs: number, cwd?: string) => Promise<{ code: number; out: string; err: string }>;

/** The child's permission line and arguments, from the entry and the `.part` paths. Pure, so the suite pins it. */
export function libfetchArgs(e: LibEntry, parts: { file: LibFile; part: string }[]): string[] {
  return [
    // --no-config (v12.97): the child reads no deno.json. It runs from the install's folder, where one sits for lint.
    "run", "--no-prompt", "--no-config", "--no-npm", "--no-remote", "--allow-import=127.0.0.1:1",
    `--allow-net=${LIB_HOST}:443`,
    `--allow-write=${parts.map((p) => p.part).join(",")}`,
    joinPath(SCRIPT_DIR, LIBFETCH_SCRIPT),
    e.tarball, String(e.tarSize), String(e.tarBytes), e.sha512,
    ...parts.flatMap((p) => [p.file.member, String(p.file.size), p.file.sha256, p.part]),
  ];
}

/** Long enough for the largest package on a slow line (128 KB/s), never more than ten minutes. */
export function libfetchTimeout(e: LibEntry): number {
  return Math.min(600_000, 60_000 + Math.ceil(e.tarSize / 131_072) * 1000);
}

let libBusy = false;

/**
 * Download one catalog library onto the shelf. `run` is the process runner (the suite passes its own). Never seals,
 * never overwrites: a file with the pinned bytes is counted as had; a file of that name with any other bytes refuses
 * the whole library, before anything is fetched (v12.97), so one library is never half one version and half another.
 */
export async function libDownload(id: unknown, run: LibRunner = linuxRun): Promise<{ ok: true; added: string[]; had: string[] } | { error: string; status: number }> {
  const e = LIBRARY_CATALOG.find((x) => x.id === id);
  if (!e) return { error: "there is no such library in the catalog", status: 400 };
  if (libBusy) return { error: "another library is downloading; wait for it to finish", status: 409 };
  libBusy = true;
  const parts: { file: LibFile; part: string; target: string }[] = [];
  try {
    try { Deno.mkdirSync(SHELF_DIR, { recursive: true }); } catch (err) { return { error: `could not make the shelf folder: ${(err as Error).message}`, status: 500 }; }
    const other = e.files.filter((f) => shelfHolds(f) === "other").map((f) => f.name);
    if (other.length) return { error: `${other.join(", ")} is on the shelf with other bytes: another version, or a file of your own. PROMPIT never replaces a file, so nothing was downloaded. To take ${e.label} ${e.version}, remove it from the shelf folder first.`, status: 409 };
    const had: string[] = [];
    for (const f of e.files) {
      const target = safeTarget(SHELF_DIR, f.name), part = safeTarget(SHELF_DIR, f.name + ".part");
      if (!target || !part) return { error: `${f.name} cannot be written in the shelf folder`, status: 400 };
      if (shelfHolds(f) === "same") { had.push(f.name); continue; }
      // A `.part` is only ever ours; one left by a stopped download is cleared, but never through a link.
      const old = lstatSafe(part);
      if (old) {
        if (!old.isFile || old.isSymlink) return { error: `${f.name}.part in the shelf folder is not a file; remove it first`, status: 409 };
        Deno.removeSync(part);
      }
      parts.push({ file: f, part, target });
    }
    if (!parts.length) return { ok: true, added: [], had };
    // v12.97: a seal lists at most LIB_SHELF_MAX files and skips the rest, so what it could not hold is not fetched.
    const onShelf = shelfLibraryCount();
    if (onShelf + parts.length > LIB_SHELF_MAX) return { error: `The shelf holds ${onShelf} library files and can seal at most ${LIB_SHELF_MAX}; ${e.label} needs room for ${parts.length}. Nothing was downloaded. Remove some from the shelf folder first.`, status: 409 };
    if (parts.some((p) => p.part.includes(",")))return { error: "the shelf folder's path holds a comma, which a permission line cannot carry", status: 409 };
    loopAudit("_install", "library-download", `${e.label} ${e.version}: started from ${e.tarball}`);
    const r = await run(Deno.execPath(), libfetchArgs(e, parts), libfetchTimeout(e), SCRIPT_DIR);
    let said: { ok?: boolean; error?: string; mismatch?: boolean } = {};
    try { said = JSON.parse(r.out.trim().split(/\r?\n/).pop() || "{}"); } catch { said = {}; }
    if (r.code !== 0 || said.ok !== true) {
      const why = said.error || (r.err || "the download did not finish").slice(0, 300);
      return fail(e, why, !!said.mismatch);
    }
    // The child said yes; check every byte again here before anything reaches the shelf.
    for (const p of parts) {
      const st = lstatSafe(p.part);
      if (!st || !st.isFile || st.isSymlink || st.size !== p.file.size) return fail(e, `${p.file.name} was not written as pinned`, false);
      if (sha256HexBytes(Deno.readFileSync(p.part)) !== p.file.sha256) return fail(e, `${p.file.name} does not match its pinned SHA-256`, true);
    }
    for (const p of parts) {
      if (lstatSafe(p.target)) return fail(e, `${p.file.name} appeared on the shelf during the download; nothing was replaced`, false);
      Deno.renameSync(p.part, p.target);
    }
    const added = parts.map((p) => p.file.name);
    loopAudit("_install", "library-download", `${e.label} ${e.version}: ${added.join(", ")} added to the shelf from ${LIB_HOST}, SHA-256 checked; not sealed`);
    refreshShelf().catch(() => {});
    return { ok: true, added, had };
  } finally {
    for (const p of parts) { const st = lstatSafe(p.part); if (st && st.isFile && !st.isSymlink) { try { Deno.removeSync(p.part); } catch { /* gone */ } } }
    libBusy = false;
  }
}

/** A failed download: audited, and said to the operator, who pressed the button and is looking at the answer. A
 *  fingerprint that does not match is named as such in the audit line, and is an alert too (v12.97): the registry sent
 *  something other than what the signed code pins, which is worth knowing later and elsewhere. Nothing of it was kept. */
function fail(e: LibEntry, why: string, mismatch: boolean): { error: string; status: number } {
  loopAudit("_install", "library-download-failed", `${e.label} ${e.version}: ${mismatch ? "FINGERPRINT MISMATCH, thrown away: " : ""}${why}`);
  if (mismatch) appendAlert("library-mismatch", "_install", `a download of ${e.label} ${e.version} from ${LIB_HOST} did not match the fingerprint in PROMPIT's signed code, and was thrown away: ${why}`, "warn");
  return { error: `${e.label} was not added: ${why}`, status: 502 };
}

/** POST /api/library/get { id }: the DOWNLOAD button, after the operator's OK. */
export async function libraryGetEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const r = await libDownload(body && typeof body === "object" ? body.id : undefined);
  return "error" in r ? json({ error: r.error }, r.status) : json(r);
}
