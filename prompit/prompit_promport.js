/* prompit_promport.js — PROMPORT, the city view (v11.41; isometric in v11.43;
 * dusk, the insides and the music in v11.44).
 *
 * An isometric city drawn on a canvas, over the SAME state the desk reads:
 * one building per folder, its shape set by the folder's mode and provider,
 * residents for what is running. It is a view. Nothing here writes a file,
 * sends a frame or touches a wall: every click is handed back to index.html
 * through `onPick` and `onHit`, and the only thing it stores is where you
 * dragged a building (`onLayout`), into the UI preferences like a panel width.
 *
 * Loaded by index.html the first time VIEW is switched to Promport, as
 * prompit_highlight.js is loaded beside the page: it runs in the app origin,
 * so it is served ungated like the highlighter and SIGNED like it.
 *
 * THE CITY. Flat-shaded vector isometry at dusk: every building is boxes and
 * roof planes in true projection, lit low from the left. Each look is drawn
 * ONCE per zoom into an offscreen canvas and cached; the ground is drawn into
 * a cache a margin larger than the viewport and repainted only when a pan
 * leaves that margin. The backdrop is a sky ABOVE a horizon set behind the
 * island's back corner and a sea below it, both anchored to the map, so
 * nothing in the sky can ever sit under the map.
 *
 * INSIDE. A click on a building opens its inside on a second canvas beside the
 * stream, half and half: a cutaway of the Prop's house, the factory floor,
 * an X-ray of the provider's tower with one floor per folder (scrolled, only
 * the floors on screen drawn), the street a chat walker stands on, and City
 * Hall's six offices, one per rail panel (v11.70). Cartoon shapes, not
 * pixels. The city is not drawn while an inside is open.
 *
 * MUSIC. Two moods synthesised with WebAudio from oscillators and noise: no
 * file, no network. It starts only after a gesture allows it and stops when
 * the view is left.
 *
 * Cost, stated: the frame loop runs only while something is mounted AND the
 * document is visible, at most 30 frames a second, on the page's 2D canvas.
 * The engine is another process on the GPU; this never reaches it.
 *
 * No provider logo appears anywhere; a provider is a TEXT sign and an ink. The
 * colours are the city's own skin, deliberately outside the app palette
 * (§0.7 exempts Promport); they live in this file only.
 *
 * Model, as index.html builds it (see promportModel there):
 *   { entities: [ { key, kind, label, state, ink, note, levels, partner, butler, skills, folder } ] }
 *   kind:  house | factory | tower | walker | cityhall | library | museum | university | police | court | helpstand
 *   state: asleep | working | halted | idle | lit
 *   skills: the university only, the skills' names (a book each, inside).
 *   folder: the court only, the folder whose PROJECT RULES it holds.
 * Footprints: house 2x2; factory, skyscraper, City Hall, the Library, the
 * university, the police station and the court 3x3; the museum 4x4; the
 * help stand 1x1, which starts where the bridge lands (helpCell).
 * Layout: { [key]: { x, y } } anchor cell (the footprint's back corner). */
(function () {
  "use strict";

  /* ------------------------------ palette ------------------------------ */
  const C = {
    text: "#eef0f6", textD: "#aab0bd", red: "#e5484d", mail: "#f3efe4",
    inks: { teal: "#3fb8a5", sky: "#5a9fe0", indigo: "#7b7ee8", orchid: "#b774e0", amber: "#e3a24a", slate: "#94a0ae" },
    skins: ["#f1c9a5", "#e2b08a", "#c68b62", "#94603f", "#f6d9c0"],
    hairs: ["#3b2a1a", "#1f1b1a", "#7a4a26", "#c9a36a", "#6b6f78", "#9a4a2c"],
    pants: "#2f3445", shoe: "#1f1c22",
  };
  const inkOf = (e, dflt) => C.inks[e && e.ink] || C.inks[dflt || "slate"];

  /* ------------------------------ colour ------------------------------- */
  const HX = new Map();
  function hx(hex) {
    let v = HX.get(hex);
    if (!v) { const n = parseInt(hex.slice(1), 16); v = [(n >> 16) & 255, (n >> 8) & 255, n & 255]; HX.set(hex, v); }
    return v;
  }
  const clamp8 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);
  const css = (c, f) => { const k = f === undefined ? 1 : f; return "rgb(" + clamp8(c[0] * k) + "," + clamp8(c[1] * k) + "," + clamp8(c[2] * k) + ")"; };
  const mixc = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const mixHex = (a, b, t) => css(mixc(hx(a), hx(b), t));
  function hash(x, y, k) {
    let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(k | 0, 1597334677);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; }
  /** A small seeded generator, so a building's look is the same every time. */
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const pickOf = (arr, v) => arr[Math.min(arr.length - 1, Math.floor(v * arr.length))];

  /* ------------------------------ geometry ----------------------------- */
  const FOOT = { house: 2, factory: 3, tower: 3, cityhall: 3, library: 3, museum: 4, university: 3, police: 3, court: 3, helpstand: 1 };
  const ZMIN = 0.2, ZMAX = 2.4, ZHOME = 0.8;
  let grid = { w: 48, h: 32 };
  let zoom = ZHOME;
  const cam = { x: 0, y: 0 };
  const sx = (a, b) => cam.x + (a - b) * 32 * zoom;
  const sy = (a, b) => cam.y + (a + b) * 16 * zoom;
  const DPR = () => Math.min(2, globalThis.devicePixelRatio || 1);
  function cellOf(px, py) {
    const wx = (px - cam.x) / (32 * zoom), wy = (py - cam.y) / (16 * zoom);
    return { x: Math.floor((wx + wy) / 2), y: Math.floor((wy - wx) / 2) };
  }
  const inGrid = (x, y) => x >= 0 && y >= 0 && x < grid.w && y < grid.h;
  function inPoly(px, py, pts) {
    let c = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  }

  /* ------------------------------ building kit ------------------------- */
  // A sprite: world (a, b, z) of the footprint's back corner maps to (ox, oy)
  // in the sprite's canvas; a and b in tiles, z in pixels at zoom 1.
  //
  // Turned (v11.95): a building the operator rotated is the same drawing
  // mirrored about the footprint's back corner, which swaps a and b. Every
  // footprint is square, so it covers the same cells either way. Only
  // `spriteFor` sets this, around one generator call; nothing else is ever
  // mirrored. A building's back is never drawn, so there are two facings, not
  // four, and a turned building keeps its own light: it is lit from the other
  // side, all of it at once, rather than walls from one side and roof from the
  // other.
  let mirrorBuild = false;
  function makeSprite(s, maxZ, draw) {
    const Z = zoom, dpr = DPR(), pad = 12;
    const w = Math.ceil(s * 64 * Z + pad * 2), h = Math.ceil((s * 32 + maxZ) * Z + pad * 2);
    const cv = document.createElement("canvas");
    cv.width = Math.ceil(w * dpr); cv.height = Math.ceil(h * dpr);
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.lineJoin = "round"; g.lineCap = "round";
    const ox = s * 32 * Z + pad, oy = maxZ * Z + pad, mirror = mirrorBuild;
    if (mirror) { g.translate(2 * ox, 0); g.scale(-1, 1); }
    const K = { g, Z, mirror, sil: [], anchors: {}, after: [], P: (a, b, z) => [ox + (a - b) * 32 * Z, oy + (a + b) * 16 * Z - z * Z] };
    draw(K);
    // The hour's darkness over the whole building, then what gives light of
    // its own (lit windows, a porch lamp) drawn again on top of it.
    darken(g, cv.width, cv.height);
    for (const fn of K.after) fn();
    // The outline a click is tested against, and the points live effects are
    // drawn at (smoke, a beacon, a flag), were recorded before the mirror: they
    // are turned the same way the pixels were.
    if (mirror) {
      const mx = (p) => [2 * ox - p[0], p[1]];
      K.sil = K.sil.map((poly) => poly.map(mx));
      for (const k of Object.keys(K.anchors)) {
        const v = K.anchors[k];
        K.anchors[k] = typeof v[0] === "number" ? mx(v) : v.map(mx);
      }
    }
    let top = h;
    for (const poly of K.sil) for (const p of poly) if (p[1] < top) top = p[1];
    return { cv, w, h, ox, oy, sil: K.sil, anchors: K.anchors, top };
  }
  function fillPts(g, pts, fill, stroke, lw) {
    g.beginPath(); g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
    g.closePath();
    if (fill) { g.fillStyle = fill; g.fill(); }
    if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw || 1; g.stroke(); }
  }
  // Low sun from the left: the left walls take the light, the right walls
  // fall into shade, harder than at noon.
  const EDGE = "rgba(14,12,24,.34)";
  const SHADE = { L: 0.97, R: 0.7, T: 1.04 };
  const qL = (K, bb, a0, a1, z0, z1) => [K.P(a0, bb, z0), K.P(a1, bb, z0), K.P(a1, bb, z1), K.P(a0, bb, z1)];
  const qR = (K, aa, b0, b1, z0, z1) => [K.P(aa, b1, z0), K.P(aa, b0, z0), K.P(aa, b0, z1), K.P(aa, b1, z1)];
  const qT = (K, a0, a1, b0, b1, z) => [K.P(a0, b0, z), K.P(a1, b0, z), K.P(a1, b1, z), K.P(a0, b1, z)];
  function face(K, pts, col, f, edge) { fillPts(K.g, pts, css(col, f), edge ? EDGE : null, Math.max(0.6, K.Z)); }
  function hex6(K, a0, a1, b0, b1, z0, z1) {
    return [K.P(a0, b1, z0), K.P(a1, b1, z0), K.P(a1, b0, z0), K.P(a1, b0, z1), K.P(a0, b0, z1), K.P(a0, b1, z1)];
  }
  /** A box: the right wall, the left wall, then the top, painter's order. */
  function box(K, a0, a1, b0, b1, z0, z1, col, topCol, noTop) {
    face(K, qR(K, a1, b0, b1, z0, z1), col, SHADE.R, true);
    face(K, qL(K, b1, a0, a1, z0, z1), col, SHADE.L, true);
    if (!noTop) face(K, qT(K, a0, a1, b0, b1, z1), topCol || col, topCol ? 1 : SHADE.T, true);
    K.sil.push(hex6(K, a0, a1, b0, b1, z0, z1));
  }
  /** A horizontal band across both visible walls. */
  function band(K, a0, a1, b0, b1, z0, z1, col) {
    face(K, qR(K, a1, b0, b1, z0, z1), col, SHADE.R);
    face(K, qL(K, b1, a0, a1, z0, z1), col, SHADE.L);
  }
  /** Contact shadow where a wall meets the ground: three thin bands, darker
   *  at the foot, so a building sits ON the street instead of floating. */
  function ao(K, a0, a1, b0, b1, z0) {
    for (const [lo, hi, al] of [[0, 2, 0.26], [2, 5, 0.13], [5, 10, 0.05]]) {
      const c = "rgba(12,10,22," + al + ")";
      fillPts(K.g, qR(K, a1, b0, b1, z0 + lo, z0 + hi), c);
      fillPts(K.g, qL(K, b1, a0, a1, z0 + lo, z0 + hi), c);
    }
  }
  /** Weathering: faint rain streaks down a left wall. */
  function streaks(K, bb, a0, a1, z0, z1, seed, n) {
    const r = rng(seed);
    for (let i = 0; i < (n || 5); i++) {
      const u = a0 + (a1 - a0) * (0.05 + r() * 0.9), wd = 0.012 + r() * 0.02, top = z1 - r() * (z1 - z0) * 0.3;
      fillPts(K.g, qL(K, bb, u, u + wd, z0 + r() * 4, top), "rgba(30,24,20," + (0.04 + r() * 0.05).toFixed(3) + ")");
    }
  }
  /** Lit glass is painted again after the hour's darkness so it glows. Where
   *  part of the building stands in FRONT of it (City Hall's colonnade and
   *  pediment, v11.95), that part has to stay in front: `K.occl`, when a
   *  generator sets it, lists those parts as outlines, and each is cut out of
   *  the redraw in turn, so outlines that overlap one another are still all
   *  cut. Without it the glow was painted straight across the lettering. */
  function afterLit(K, fn) {
    const occ = K.occl;
    if (!occ || !occ.length) { K.after.push(fn); return; }
    K.after.push(() => {
      const g = K.g; g.save();
      for (const poly of occ) {
        g.beginPath(); g.rect(-1e5, -1e5, 2e5, 2e5);
        g.moveTo(poly[0][0], poly[0][1]);
        for (let i = 1; i < poly.length; i++) g.lineTo(poly[i][0], poly[i][1]);
        g.closePath(); g.clip("evenodd");
      }
      fn(); g.restore();
    });
  }
  /** A framed window ON the left wall (plane b = bb); u0..u1 are fractions of
   *  the wall's width from its left end. Dark glass carries a sky reflection;
   *  lit glass does not. A sill under it. */
  function winL(K, bb, a0, a1, u0, u1, z0, z1, frame, glass, mullion, lit) {
    const A = a0 + (a1 - a0) * u0, B = a0 + (a1 - a0) * u1, ins = Math.min(0.03, (B - A) * 0.18);
    face(K, qL(K, bb, A, B, z0, z1), frame, SHADE.L);
    const gq = qL(K, bb, A + ins, B - ins, z0 + 1.3, z1 - 1.3);
    face(K, gq, glass, SHADE.L);
    if (!lit) fillPts(K.g, [K.P(A + ins, bb, z1 - 1.3), K.P(A + (B - A) * 0.55, bb, z1 - 1.3), K.P(A + ins, bb, z0 + (z1 - z0) * 0.35)], "rgba(236,190,160,.2)");
    else afterLit(K, () => { fillPts(K.g, gq, css(glass, SHADE.L)); fillPts(K.g, qL(K, bb, A + ins, B - ins, z0 + 1.3, z0 + 3), "rgba(90,50,20,.18)"); });
    if (mullion) face(K, qL(K, bb, (A + B) / 2 - 0.008, (A + B) / 2 + 0.008, z0 + 1.3, z1 - 1.3), frame, SHADE.L);
    face(K, qL(K, bb, A - 0.012, B + 0.012, z0 - 1.1, z0 + 0.2), frame, 0.86);
  }
  /** The same on the right wall (plane a = aa); u counts from the front
   *  corner toward the back. */
  function winR(K, aa, b0, b1, u0, u1, z0, z1, frame, glass, mullion, lit) {
    const hi = b1 - (b1 - b0) * u0, lo = b1 - (b1 - b0) * u1, ins = Math.min(0.03, (hi - lo) * 0.18);
    face(K, qR(K, aa, lo, hi, z0, z1), frame, SHADE.R);
    const gq = qR(K, aa, lo + ins, hi - ins, z0 + 1.3, z1 - 1.3);
    face(K, gq, glass, lit ? 0.95 : SHADE.R);
    if (lit) afterLit(K, () => fillPts(K.g, gq, css(glass, 0.95)));
    if (!lit) fillPts(K.g, [K.P(aa, hi - ins, z1 - 1.3), K.P(aa, hi - (hi - lo) * 0.55, z1 - 1.3), K.P(aa, hi - ins, z0 + (z1 - z0) * 0.35)], "rgba(236,190,160,.12)");
    if (mullion) face(K, qR(K, aa, (lo + hi) / 2 - 0.008, (lo + hi) / 2 + 0.008, z0 + 1.3, z1 - 1.3), frame, SHADE.R);
    face(K, qR(K, aa, lo - 0.012, hi + 0.012, z0 - 1.1, z0 + 0.2), frame, 0.62);
  }
  /** Text painted on a wall plane: the left wall (side "L", plane b = at) or
   *  the right wall ("R", plane a = at), centred on `along` at height z. */
  function wallText(K, side, at, along, z, text, px, col) {
    const p = side === "L" ? K.P(along, at, z) : K.P(at, along, z), g = K.g;
    g.save(); g.translate(p[0], p[1]);
    if (side === "L") g.transform(0.894, 0.447, 0, 1, 0, 0); else g.transform(0.894, -0.447, 0, 1, 0, 0);
    // On a turned building the wall is mirrored with everything else; the
    // letters are turned back so a name still reads left to right.
    if (K.mirror) g.scale(-1, 1);
    g.font = "800 " + Math.max(4, px * K.Z).toFixed(1) + "px ui-sans-serif, system-ui, sans-serif";
    g.textAlign = "center"; g.textBaseline = "middle"; g.fillStyle = col; g.fillText(text, 0, 0);
    g.restore();
  }
  function dot(K, p, r, col) { K.g.fillStyle = col; K.g.beginPath(); K.g.arc(p[0], p[1], r, 0, Math.PI * 2); K.g.fill(); }
  function seg(g, p, q) { g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.stroke(); }
  const lerp2 = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];

  /* ------------------------------ the buildings ------------------------ */
  // Glass at dusk: dark with the sky in it, warm where someone is home, cool
  // screen-blue where a run is going.
  const GLASS = { dark: hx("#28374a"), warm: hx("#e7b467"), warm2: hx("#f0c982"), screen: hx("#7cc4e2"), screen2: hx("#a6d8ee"), dim: hx("#4b4763") };
  const WALLS = ["#d2c3a6", "#c6b094", "#b9c1c6", "#cfb8a7", "#c8bda8", "#b49f87"];
  const SHUTTERS = ["#3f6650", "#465b74", "#74473a", "#54575c"];
  /** One house's look, from its key: the city sprite and the inside share it,
   *  so the house you open is the house you clicked. */
  function houseLook(e) {
    const h = hashStr((e && e.key) || ""), roofC = mixc(hx(inkOf(e, "teal")), hx("#3e2a22"), 0.5);
    return {
      wall: WALLS[h % WALLS.length], shutter: SHUTTERS[(h >>> 4) % SHUTTERS.length],
      gable: ((h >>> 8) & 1) === 1, solar: ((h >>> 9) & 1) === 1, dish: ((h >>> 11) & 3) === 1, ac: ((h >>> 13) & 1) === 1,
      roofC, roof: css(roofC), seed: h,
    };
  }

  /** A Prop's house: two storeys on a stone footing, shuttered windows with
   *  flower boxes, a hip or gable roof in the Prop's ink, a chimney, a path
   *  to the door. Lit by what the Prop is doing. */
  function genHouse(e, phase) {
    const WALL = 34, RISE = 24, L = houseLook(e);
    return makeSprite(2, WALL + RISE + 16, (K) => {
      const A0 = 0.3, A1 = 1.7, B0 = 0.3, B1 = 1.7, E = 0.12, W = A1 - A0, aOf = (u) => A0 + W * u;
      const wall = hx(L.wall), roof = L.roofC, trim = hx("#6d5646"), stone = hx("#7c776f"), frame = hx("#e3dccd"), shutter = hx(L.shutter);
      const working = e.state === "working", held = e.state === "halted", asleep = e.state === "asleep";
      const night = litNight();
      const gDown = working ? (phase ? GLASS.screen : GLASS.screen2) : held ? (night ? GLASS.dim : GLASS.dark) : (!asleep && night) ? GLASS.warm : GLASS.dark;
      const gUp = asleep ? (night ? GLASS.dim : GLASS.dark) : (working && night) ? GLASS.warm : GLASS.dark;
      const litDown = gDown !== GLASS.dark, litUp = gUp !== GLASS.dark;
      const door = hx("#633f2c"), planter = hx("#62402a");
      const flowers = ["#c8718f", "#d2b24c", "#e2ddd2", "#d17f4f"];
      fillPts(K.g, [K.P(aOf(0.42), B1, 0), K.P(aOf(0.58), B1, 0), K.P(aOf(0.6), 2.0, 0), K.P(aOf(0.4), 2.0, 0)], "#7d776d");
      box(K, A0, A1, B0, B1, 0, WALL, wall, null, true);
      streaks(K, B1, A0, A1, 5, 30, L.seed, 6);
      ao(K, A0, A1, B0, B1, 0);
      band(K, A0, A1, B0, B1, 0, 4, stone);
      band(K, A0, A1, B0, B1, 16.5, 18.2, trim);
      // The front wall: a door between two windows, three shuttered windows above.
      winL(K, B1, A0, A1, 0.08, 0.3, 6, 14, frame, gDown, true, litDown);
      winL(K, B1, A0, A1, 0.7, 0.92, 6, 14, frame, gDown, true, litDown);
      face(K, qL(K, B1, aOf(0.4), aOf(0.6), 0, 14.5), frame, 1);
      face(K, qL(K, B1, aOf(0.42), aOf(0.58), 0, 13.5), door, 1);
      face(K, qL(K, B1, aOf(0.45), aOf(0.55), 9.5, 12.5), night ? GLASS.warm : GLASS.dark, 1);
      face(K, qL(K, B1, aOf(0.53), aOf(0.555), 6, 7.6), hx("#d8b24f"), 1);
      box(K, aOf(0.37), aOf(0.63), B1, B1 + 0.1, 0, 1.6, stone);
      [[0.08, 0.3], [0.39, 0.61], [0.7, 0.92]].forEach(([u0, u1], j) => {
        face(K, qL(K, B1, aOf(u0 - 0.04), aOf(u0 - 0.005), 21, 30.5), shutter, 1);
        face(K, qL(K, B1, aOf(u1 + 0.005), aOf(u1 + 0.04), 21, 30.5), shutter, 1);
        winL(K, B1, A0, A1, u0, u1, 21, 30.5, frame, gUp, true, litUp);
        face(K, qL(K, B1, aOf(u0 - 0.02), aOf(u1 + 0.02), 19.2, 21), planter, 1);
        for (let i = 0; i < 4; i++) dot(K, K.P(aOf(u0 + ((u1 - u0) * (i + 0.5)) / 4), B1, 21.8), Math.max(0.8, 1.2 * K.Z), flowers[(i + j) % 4]);
      });
      for (const [u0, u1] of [[0.1, 0.3], [0.4, 0.6], [0.7, 0.9]]) {
        winR(K, A1, B0, B1, u0, u1, 6, 14, frame, gDown, true, litDown);
        winR(K, A1, B0, B1, u0, u1, 21, 30.5, frame, gUp, true, litUp);
      }
      face(K, qL(K, B1, A1 - 0.035, A1 - 0.01, 1, WALL - 1), hx("#55595d"), SHADE.L);
      const porch = K.P(aOf(0.66), B1, 12);
      if (night) K.after.push(() => dot(K, porch, Math.max(1.2, 1.5 * K.Z), "#ffd78e"));
      else dot(K, porch, Math.max(1, 1.3 * K.Z), "#5f584c");
      if (L.ac) box(K, A1, A1 + 0.09, 0.5, 0.78, 3, 10, hx("#a9adb1"), hx("#c4c8cb"));
      const ra0 = A0 - E, ra1 = A1 + E, rb0 = B0 - E, rb1 = B1 + E, zE = WALL - 1.5, zR = WALL + RISE;
      K.g.strokeStyle = "rgba(0,0,0,.16)"; K.g.lineWidth = Math.max(0.6, 0.8 * K.Z);
      if (!L.gable) {
        // A hip roof with a short ridge running along b.
        const mA = (A0 + A1) / 2, k = ((ra1 - ra0) / 2) * 0.72;
        const R0 = K.P(mA, rb0 + k, zR), R1 = K.P(mA, rb1 - k, zR);
        const e00 = K.P(ra0, rb0, zE), e10 = K.P(ra1, rb0, zE), e11 = K.P(ra1, rb1, zE), e01 = K.P(ra0, rb1, zE);
        face(K, [e00, e01, R1, R0], roof, 1.1, true);
        face(K, [e00, e10, R0], roof, 0.86, true);
        face(K, [e11, e10, R0, R1], roof, 0.7, true);
        face(K, [e01, e11, R1], roof, 0.96, true);
        for (const t of [0.28, 0.56, 0.8]) { seg(K.g, lerp2(e11, R1, t), lerp2(e10, R0, t)); seg(K.g, lerp2(e01, R1, t), lerp2(e11, R1, t)); }
        seg(K.g, R0, R1);
        const zAt = (a) => zR - ((zR - zE) * (a - mA)) / (ra1 - mA);
        const c0 = 1.14, c1 = 1.34, cb0 = 0.9, cb1 = 1.08, cTop = zR + 9, brick = hx("#8c4a36");
        face(K, qR(K, c1, cb0, cb1, zAt(c1), cTop), brick, SHADE.R, true);
        face(K, [K.P(c0, cb1, zAt(c0)), K.P(c1, cb1, zAt(c1)), K.P(c1, cb1, cTop), K.P(c0, cb1, cTop)], brick, 1, true);
        face(K, qT(K, c0, c1, cb0, cb1, cTop), hx("#302626"), 1, true);
        K.anchors.chimney = K.P((c0 + c1) / 2, (cb0 + cb1) / 2, cTop);
        if (L.dish) { const dp = K.P(0.62, 1.3, zAt(1.45) + 2); dot(K, dp, 3.2 * K.Z, "#c9cbcf"); dot(K, [dp[0] + 0.8 * K.Z, dp[1] - 0.4 * K.Z], 2 * K.Z, "#9a9da2"); }
        K.sil.push([K.P(A0, B1, 0), K.P(A1, B1, 0), K.P(A1, B0, 0), e10, R0, e00, e01]);
      } else {
        // A gable roof: the ridge runs along a, the gable end faces right.
        const mid = (B0 + B1) / 2;
        const b00 = K.P(ra0, rb0, zE), b10 = K.P(ra1, rb0, zE), r0 = K.P(ra0, mid, zR), r1 = K.P(ra1, mid, zR);
        const f01 = K.P(ra0, rb1, zE), f11 = K.P(ra1, rb1, zE);
        face(K, [b00, b10, r1, r0], roof, 0.84, true);
        face(K, [K.P(A1, B0, WALL - 1), K.P(A1, B1, WALL - 1), K.P(A1, mid, zR - 2)], wall, SHADE.R, true);
        winR(K, A1, B0, B1, 0.4, 0.6, WALL + 4, WALL + 11, frame, gUp, false, litUp);
        face(K, [f01, f11, r1, r0], roof, 1.02, true);
        for (const t of [0.3, 0.6]) seg(K.g, lerp2(f01, r0, t), lerp2(f11, r1, t));
        seg(K.g, r0, r1);
        if (L.solar) {
          const at = (u, w) => K.P(ra0 + (ra1 - ra0) * u, rb1 - (rb1 - mid) * w, zE + (zR - zE) * w);
          for (let i = 0; i < 4; i++) for (let j = 0; j < 2; j++) {
            const u0 = 0.14 + i * 0.18, u1 = u0 + 0.16, w0 = 0.18 + j * 0.34, w1 = w0 + 0.3;
            fillPts(K.g, [at(u0, w0), at(u1, w0), at(u1, w1), at(u0, w1)], "#24304a", "rgba(140,170,210,.35)", Math.max(0.5, 0.6 * K.Z));
          }
        }
        const zb = zR - 2.4, c0 = 1.2, c1 = 1.38, cb0 = 0.92, cb1 = 1.08, cTop = zR + 10, brick = hx("#8c4a36");
        box(K, c0, c1, cb0, cb1, zb, cTop, brick, hx("#302626"));
        K.anchors.chimney = K.P((c0 + c1) / 2, (cb0 + cb1) / 2, cTop);
        K.sil.push([K.P(A0, B1, 0), K.P(A1, B1, 0), K.P(A1, B0, 0), b10, r1, r0, f01]);
      }
      K.anchors.door = K.P(aOf(0.5), B1, 17);
      K.anchors.mailbox = K.P(A0 - 0.05, B1 + 0.2, 0);
    });
  }

  /** A Pump factory: banded smokestacks and a water tank behind a brick
   *  hall with tall windows, a loading dock with hazard stripes, pipes along
   *  the side and a sawtooth roof whose glazing lights while a run goes. */
  function genFactory(e, phase) {
    const WALL = 40, SAW = 14, ST1 = 118, ST2 = 98;
    return makeSprite(3, ST1 + 8, (K) => {
      const on = e.state === "working", seed = hashStr(e.key || "");
      const brick = hx("#8a4839"), brickD = hx("#733c30"), conc = hx("#76787b"), corn = hx("#b5aa98"), steel = hx("#858d96"), steelD = hx("#5f666e");
      const frame = hx("#4a3229"), glass = on ? (phase ? hx("#efb45c") : hx("#f5cb7f")) : GLASS.dark, roofTop = hx("#50555c");
      const white = hx("#d6d0c6"), red = hx("#a93d35"), dark = hx("#28252a"), plate = hx("#232c35"), letters = hx("#d4c7aa");
      K.anchors.smoke = [];
      // The water tank on four legs, first: it stands furthest back.
      for (const [la, lb] of [[0.18, 2.3], [0.52, 2.3], [0.18, 2.66], [0.52, 2.66]]) box(K, la, la + 0.04, lb, lb + 0.04, 0, 44, steelD);
      box(K, 0.12, 0.62, 2.24, 2.74, 44, 64, hx("#7b6a55"), hx("#5d5043"));
      face(K, [K.P(0.12, 2.74, 64), K.P(0.62, 2.74, 64), K.P(0.37, 2.49, 74)], hx("#5d5043"), 1, true);
      face(K, [K.P(0.62, 2.74, 64), K.P(0.62, 2.24, 64), K.P(0.37, 2.49, 74)], hx("#5d5043"), 0.7, true);
      const stack = (a0, a1, b0, b1, H) => {
        box(K, a0, a1, b0, b1, 0, H, brickD, dark);
        band(K, a0, a1, b0, b1, H - 18, H - 13, white);
        band(K, a0, a1, b0, b1, H - 13, H - 8, red);
        band(K, a0, a1, b0, b1, H - 8, H - 4, white);
        K.anchors.smoke.push(K.P((a0 + a1) / 2, (b0 + b1) / 2, H));
      };
      stack(0.15, 0.55, 0.5, 0.9, ST1);
      stack(0.2, 0.55, 1.5, 1.85, ST2);
      const A0 = 0.85, A1 = 2.8, B0 = 0.2, B1 = 2.7, aOf = (u) => A0 + (A1 - A0) * u;
      box(K, A0, A1, B0, B1, 0, WALL, brick, roofTop);
      K.g.strokeStyle = "rgba(40,14,8,.16)"; K.g.lineWidth = Math.max(0.5, 0.6 * K.Z);
      for (let z = 9; z < WALL - 4; z += 4) { seg(K.g, K.P(A0, B1, z), K.P(A1, B1, z)); seg(K.g, K.P(A1, B1, z), K.P(A1, B0, z)); }
      streaks(K, B1, A0, A1, 6, 36, seed, 9);
      ao(K, A0, A1, B0, B1, 0);
      band(K, A0, A1, B0, B1, 0, 5, conc);
      band(K, A0, A1, B0, B1, WALL - 4, WALL, corn);
      for (let i = 0; i < 4; i++) {
        const u0 = 0.07 + i * 0.235, u1 = u0 + 0.13;
        winR(K, A1, B0, B1, u0, u1, 9, 30, frame, glass, true, on);
        winR(K, A1, B0, B1, u0 + 0.025, u1 - 0.025, 30, 33, frame, frame, false, true);
        face(K, qR(K, A1, B1 - (B1 - B0) * u1, B1 - (B1 - B0) * u0, 19.4, 20.6), frame, SHADE.R);
      }
      // A pipe run along the right wall, down into the ground.
      face(K, qR(K, A1 + 0.03, B0 + 0.1, B1 - 0.2, 35, 37), steel, 0.8);
      face(K, qR(K, A1 + 0.03, B0 + 0.1, B0 + 0.16, 0, 37), steel, 0.75);
      winL(K, B1, A0, A1, 0.05, 0.2, 9, 30, frame, glass, true, on);
      winL(K, B1, A0, A1, 0.8, 0.95, 9, 30, frame, glass, true, on);
      face(K, qL(K, B1, aOf(0.3), aOf(0.7), 0, 24), frame, 1);
      face(K, qL(K, B1, aOf(0.32), aOf(0.68), 0, 22.5), on ? hx("#9aa3ab") : steel, 1);
      for (let z = 3; z < 22; z += 3) face(K, qL(K, B1, aOf(0.32), aOf(0.68), z, z + 0.8), steelD, 1);
      // The loading dock, with hazard stripes along its edge.
      box(K, aOf(0.26), aOf(0.74), B1, B1 + 0.2, 0, 4, conc, hx("#8d8f92"));
      for (let i = 0; i < 10; i++) {
        const a0 = aOf(0.26) + (aOf(0.74) - aOf(0.26)) * (i / 10), a1 = a0 + (aOf(0.74) - aOf(0.26)) / 10;
        face(K, qL(K, B1 + 0.2, a0, a1, 1.2, 3.4), i % 2 ? hx("#d9b73a") : hx("#2a2826"), 1);
      }
      face(K, qL(K, B1, aOf(0.28), aOf(0.72), 26, 34), plate, 1, true);
      wallText(K, "L", B1, aOf(0.5), 30, (e.label || "WORKS").slice(0, 10).toUpperCase(), 4.6, css(letters));
      const w = (A1 - A0) / 3, bL = B0 + 0.15, bR = B1 - 0.15;
      for (let i = 0; i < 3; i++) {
        const ai = A0 + i * w, aj = ai + w;
        face(K, [K.P(ai, bL, WALL), K.P(ai, bR, WALL), K.P(aj, bR, WALL + SAW), K.P(aj, bL, WALL + SAW)], steel, 1.02, true);
        face(K, [K.P(ai, bR, WALL), K.P(aj, bR, WALL), K.P(aj, bR, WALL + SAW)], steelD, 1, true);
        face(K, qR(K, aj, bL, bR, WALL, WALL + SAW), glass, on ? 0.95 : 0.8, true);
        for (let t = 1; t < 6; t++) { const bb = bL + ((bR - bL) * t) / 6; face(K, qR(K, aj, bb - 0.007, bb + 0.007, WALL, WALL + SAW), frame, 0.8); }
      }
      box(K, A0 + 0.2, A0 + 0.42, B1 - 0.5, B1 - 0.28, WALL, WALL + 6, hx("#9a9ea3"), hx("#b3b7bb"));
      K.sil.push(hex6(K, A0, A1, B0, B1, 0, WALL + SAW));
    });
  }

  /** A provider's skyscraper: a stone podium with a warm lobby and an ink
   *  canopy, a tall curtain-wall shaft, a setback with plant on its roof, an
   *  ink crown carrying the company's name, and a spire. Folders are floors:
   *  a working folder's floor glows, a waiting one pulses. */
  function genTower(e, phase) {
    const TOP = 600, P1 = 34, S1 = 430, S2 = 510, CR = 534, FH = 14;
    return makeSprite(3, TOP + 10, (K) => {
      const ink = hx(inkOf(e, "amber")), inkD = mixc(ink, hx("#000000"), 0.4), seed = hashStr(e.key || "");
      const floorOf = new Map();
      (e.levels || []).forEach((l, i) => floorOf.set(2 + i * 3, l.state));
      const stone = hx("#a39c8f"), plaza = hx("#b7b0a2"), lobby = hx("#d9ab6f"), lobbyHi = hx("#f0cf94"), shell = hx("#c2c7cd"), shellTop = hx("#8f98a2");
      const gLo = hx("#1b2b40"), gHi = hx("#2f4b69"), refl = hx("#6a86a4"), warm = hx("#e9bd72");
      const workA = hx("#7ccbeb"), workB = hx("#ace0f3"), litA = hx("#f0bd4a"), litB = hx("#e4724c"), steel = hx("#b3bbc4");
      box(K, 0.15, 2.85, 0.15, 2.85, 0, P1, stone, plaza);
      ao(K, 0.15, 2.85, 0.15, 2.85, 0);
      face(K, qL(K, 2.85, 0.3, 2.7, 5, 26), lobby, SHADE.L);
      face(K, qR(K, 2.85, 0.3, 2.7, 5, 26), lobby, 0.85);
      // The lit doors, except the divider between them, which stays in front.
      K.occl = [qL(K, 2.85, 1.49, 1.51, 0, 21)];
      if (litNight()) afterLit(K, () => { fillPts(K.g, qL(K, 2.85, 1.25, 1.75, 0, 21), css(lobbyHi, SHADE.L)); });
      K.occl = null;
      for (let t = 0.3; t <= 2.71; t += 0.2) {
        face(K, qL(K, 2.85, t - 0.012, t + 0.012, 5, 26), stone, SHADE.L);
        face(K, qR(K, 2.85, t - 0.012, t + 0.012, 5, 26), stone, SHADE.R);
      }
      face(K, qL(K, 2.85, 1.25, 1.75, 0, 21), lobbyHi, SHADE.L);
      face(K, qL(K, 2.85, 1.49, 1.51, 0, 21), stone, SHADE.L);
      face(K, qL(K, 2.85, 0.95, 2.05, 22, 27.5), ink, SHADE.L, true);
      wallText(K, "L", 2.85, 1.5, 24.7, (e.label || "").toUpperCase().slice(0, 12), 4.2, "#fbf6ea");
      band(K, 0.15, 2.85, 0.15, 2.85, 29.5, 31, ink);
      const r = rng(seed);
      const facade = (s0, s1, z0, z1) => {
        box(K, s0, s1, s0, s1, z0, z1, shell, shellTop);
        const cols = Math.max(4, Math.round((s1 - s0) * 4.6)), du = (s1 - s0) / cols;
        for (let z = z0 + 3; z + FH - 3 <= z1; z += FH) {
          const f = Math.floor((z - P1) / FH), st = floorOf.get(f);
          for (let c = 0; c < cols; c++) {
            for (const side of [0, 1]) {
              let col, lit = false;
              if (st === "working") { col = phase ? workA : workB; lit = true; }
              else if (st === "lit") { col = phase ? litA : litB; lit = true; }
              else if (r() < 0.03 + 0.22 * LIGHT.night) { col = warm; lit = true; }
              else if ((c + f * 2 + side * 3) % 11 === 0) col = refl;
              else col = mixc(gLo, gHi, Math.min(1, (z - P1) / (S2 - P1)));
              const u0 = c * du + du * 0.16, u1 = (c + 1) * du - du * 0.16;
              const wq = side === 0 ? qL(K, s1, s0 + u0, s0 + u1, z, z + FH - 5) : qR(K, s1, s1 - u1, s1 - u0, z, z + FH - 5);
              const wf = lit ? (side === 0 ? 1 : 0.9) : (side === 0 ? SHADE.L : SHADE.R);
              face(K, wq, col, wf);
              if (lit) { const wc = css(col, wf); K.after.push(() => fillPts(K.g, wq, wc)); }
            }
          }
        }
        face(K, qL(K, s1, s1 - 0.035, s1, z0, z1), ink, SHADE.L);
        face(K, qR(K, s1, s1 - 0.035, s1, z0, z1), ink, SHADE.R);
      };
      facade(0.55, 2.45, P1, S1);
      // Plant on the setback roof, in front of the upper shaft.
      box(K, 2.18, 2.4, 0.7, 0.98, S1, S1 + 9, hx("#8a9097"), hx("#a3a9af"));
      box(K, 0.7, 0.98, 2.18, 2.4, S1, S1 + 6, hx("#8a9097"), hx("#a3a9af"));
      facade(0.85, 2.15, S1, S2);
      box(K, 1.0, 2.0, 1.0, 2.0, S2, CR, ink, inkD);
      band(K, 1.0, 2.0, 1.0, 2.0, CR - 7, CR - 5.5, hx("#f3efe6"));
      wallText(K, "L", 2.0, 1.5, (S2 + CR) / 2 - 2, (e.label || "").toUpperCase().slice(0, 10), 5.4, "#fbf6ea");
      box(K, 1.45, 1.55, 1.45, 1.55, CR, TOP, steel);
      box(K, 2.45, 2.75, 2.5, 2.75, P1, P1 + 4, hx("#6f5540"), hx("#4f7d42"));
      box(K, 2.5, 2.75, 0.3, 0.55, P1, P1 + 4, hx("#6f5540"), hx("#4f7d42"));
      K.anchors.beacon = K.P(1.5, 1.5, TOP);
    });
  }

  /** An upright cylinder at (a, b), radius r in tiles, from z0 to z1, lit from
   *  the left like every wall here. A circle of radius r on the ground plane
   *  projects to an ellipse of 32√2·r by 16√2·r pixels at zoom 1. */
  function cyl(K, a, b, r, z0, z1, col, noTop) {
    const g = K.g, p0 = K.P(a, b, z0), p1 = K.P(a, b, z1), rx = 32 * Math.SQRT2 * K.Z * r, ry = 16 * Math.SQRT2 * K.Z * r;
    const gr = g.createLinearGradient(p0[0] - rx, 0, p0[0] + rx, 0);
    gr.addColorStop(0, css(col, SHADE.L)); gr.addColorStop(0.55, css(col, 0.86)); gr.addColorStop(1, css(col, SHADE.R));
    g.beginPath(); g.moveTo(p1[0] - rx, p1[1]); g.lineTo(p0[0] - rx, p0[1]);
    g.ellipse(p0[0], p0[1], rx, ry, 0, Math.PI, 0, true);
    g.lineTo(p1[0] + rx, p1[1]);
    g.ellipse(p1[0], p1[1], rx, ry, 0, 0, Math.PI, false);
    g.closePath(); g.fillStyle = gr; g.fill();
    g.strokeStyle = EDGE; g.lineWidth = Math.max(0.6, K.Z); g.stroke();
    if (!noTop) { g.beginPath(); g.ellipse(p1[0], p1[1], rx, ry, 0, 0, Math.PI * 2); g.fillStyle = css(col, SHADE.T); g.fill(); g.stroke(); }
    const sil = [];
    for (let i = 0; i <= 8; i++) { const t = Math.PI - (i / 8) * Math.PI; sil.push([p0[0] + rx * Math.cos(t), p0[1] + ry * Math.sin(t)]); }
    for (let i = 0; i <= 8; i++) { const t = (i / 8) * Math.PI; sil.push([p1[0] + rx * Math.cos(t), p1[1] - ry * Math.sin(t)]); }
    K.sil.push(sil);
    return { p0, p1, rx, ry };
  }
  /** A dome of radius r (tiles) and height H standing at (a, b, z), lit from
   *  the upper left, with ribs down its front half. Returns its crown. */
  function dome(K, a, b, r, z, H, col) {
    const g = K.g, p = K.P(a, b, z), rx = 32 * Math.SQRT2 * K.Z * r, ry = 16 * Math.SQRT2 * K.Z * r, hh = H * K.Z;
    const gr = g.createRadialGradient(p[0] - rx * 0.35, p[1] - hh * 0.6, rx * 0.1, p[0], p[1] - hh * 0.3, rx * 1.2);
    gr.addColorStop(0, css(col, 1.18)); gr.addColorStop(0.55, css(col, 0.92)); gr.addColorStop(1, css(col, 0.62));
    g.beginPath(); g.moveTo(p[0] - rx, p[1]);
    g.ellipse(p[0], p[1], rx, hh, 0, Math.PI, Math.PI * 2, false);
    g.ellipse(p[0], p[1], rx, ry, 0, 0, Math.PI, false);
    g.closePath(); g.fillStyle = gr; g.fill();
    g.strokeStyle = EDGE; g.lineWidth = Math.max(0.6, K.Z); g.stroke();
    g.strokeStyle = "rgba(20,30,28,.28)"; g.lineWidth = Math.max(0.5, 0.7 * K.Z);
    for (let i = 1; i < 8; i++) {
      const t = (i / 8) * Math.PI, bx = p[0] + rx * Math.cos(t), by = p[1] + ry * Math.sin(t);
      g.beginPath(); g.moveTo(bx, by); g.quadraticCurveTo(p[0] + rx * Math.cos(t) * 0.95, p[1] - hh * 0.95 + ry * Math.sin(t) * 0.2, p[0], p[1] - hh); g.stroke();
    }
    const sil = [];
    for (let i = 0; i <= 12; i++) { const t = Math.PI + (i / 12) * Math.PI; sil.push([p[0] + rx * Math.cos(t), p[1] + hh * Math.sin(t)]); }
    for (let i = 1; i < 12; i++) { const t = (i / 12) * Math.PI; sil.push([p[0] + rx * Math.cos(t), p[1] + ry * Math.sin(t)]); }
    K.sil.push(sil);
    return [p[0], p[1] - hh];
  }

  /** CITY HALL (v11.70): the one civic building. Permanent, and not a folder:
   *  inside are the rail's panels, one office each. A limestone hall on a
   *  podium with steps, a colonnade and a pediment in front, a drum and a
   *  verdigris dome with a gilded lantern, and a flagpole whose flag is drawn
   *  live (drawBuilding) so it can wave. Windows light up after dark. */
  function genCityHall(e) {
    const B = 5, HT = B + 40, DZ = HT + 16, DH = 34, TOP = DZ + DH + 40;
    return makeSprite(3, TOP + 8, (K) => {
      const lime = hx("#d9cfbb"), limeT = hx("#e8e0cf"), limeD = hx("#b9ad96"), groove = hx("#9c917c");
      const stone = hx("#a39c8f"), stoneT = hx("#b7b0a2"), roof = hx("#8b8577"), verd = hx("#5f9a88");
      const gold = hx(inkOf(e, "amber")), door = hx("#4a3426"), frame = hx("#efe7d6");
      const night = litNight(), r = rng(hashStr(e.key || "cityhall"));
      const glass = () => (night && r() < 0.75 ? GLASS.warm : GLASS.dark);
      const A0 = 0.42, A1 = 2.58, B0 = 0.42, B1 = 2.05, cA = 1.5, cB = 1.2;
      // The podium, and three steps up to it at the front.
      box(K, 0.12, 2.88, 0.12, 2.5, 0, B, stone, stoneT);
      ao(K, 0.12, 2.88, 0.12, 2.5, 0);
      for (const [bb, z0, z1] of [[2.88, 0, 1.7], [2.75, 1.7, 3.4], [2.62, 3.4, B]]) box(K, 0.85, 2.15, 2.5, bb, z0, z1, stone, stoneT);
      // The hall: a rusticated base, tall windows, a gilded band under the cornice.
      box(K, A0, A1, B0, B1, B, HT, lime, null, true);
      streaks(K, B1, A0, A1, B + 4, HT - 4, 77, 5);
      band(K, A0, A1, B0, B1, B, B + 8, limeD);
      for (const z of [B + 2.7, B + 5.4]) band(K, A0, A1, B0, B1, z, z + 0.5, groove);
      band(K, A0, A1, B0, B1, HT - 5, HT - 3.8, gold);
      band(K, A0, A1, B0, B1, HT - 3.8, HT, limeT);
      for (const [u0, u1] of [[0.08, 0.2], [0.32, 0.44], [0.56, 0.68], [0.8, 0.92]]) { const gg = glass(); winR(K, A1, B0, B1, u0, u1, B + 11, B + 31, frame, gg, true, gg !== GLASS.dark); }
      // The front wall's windows and the fanlight stand behind the portico,
      // drawn further down: its columns, and the entablature with the
      // pediment as one outline. Their glow must not be painted across it.
      const zE = B + 37, zA = zE + 13, zC = B + 29.5;
      K.occl = [
        [K.P(0.66, 2.48, zC), K.P(2.34, 2.48, zC), K.P(2.34, 2.05, zC), K.P(2.34, 2.05, zE), K.P(cA, 2.05, zA), K.P(0.66, 2.05, zE), K.P(0.66, 2.48, zE)],
        ...[0.8, 1.08, 1.36, 1.64, 1.92, 2.2].map((a) => hex6(K, a - 0.08, a + 0.08, 2.26, 2.42, B, zC)),
      ];
      for (const [u0, u1] of [[0.21, 0.28], [0.72, 0.79]]) { const gg = glass(); winL(K, B1, A0, A1, u0, u1, B + 11, B + 31, frame, gg, true, gg !== GLASS.dark); }
      // The doors, behind the colonnade, with a fanlight lit after dark.
      const dA = (u) => A0 + (A1 - A0) * u;
      face(K, qL(K, B1, dA(0.445), dA(0.555), B, B + 27), frame, 1);
      face(K, qL(K, B1, dA(0.455), dA(0.545), B, B + 22), door, 1);
      face(K, qL(K, B1, dA(0.498), dA(0.502), B, B + 22), hx("#2f2219"), 1);
      const fan = qL(K, B1, dA(0.455), dA(0.545), B + 23, B + 26);
      face(K, fan, night ? GLASS.warm : GLASS.dark, 1);
      if (night) afterLit(K, () => fillPts(K.g, fan, css(GLASS.warm)));
      K.occl = null;
      // The roof and its parapet.
      face(K, qT(K, A0, A1, B0, B1, HT), roof, 1, true);
      band(K, A0, A1, B0, B1, HT, HT + 2.5, limeT);
      // The drum: pilasters, and small arched windows between them.
      const dr = cyl(K, cA, cB, 0.5, HT, DZ, lime);
      for (let i = 1; i < 8; i++) {
        const t = (i / 8) * Math.PI, x = dr.p0[0] + dr.rx * Math.cos(t), yb = dr.p0[1] + dr.ry * Math.sin(t), yt = dr.p1[1] + dr.ry * Math.sin(t);
        K.g.strokeStyle = "rgba(255,250,236,.55)"; K.g.lineWidth = Math.max(0.8, 1.3 * K.Z); seg(K.g, [x, yb], [x, yt]);
        if (i === 7) continue;
        const tw = ((i + 0.5) / 8) * Math.PI, wx = dr.p0[0] + dr.rx * Math.cos(tw), wy = dr.p1[1] + dr.ry * Math.sin(tw) + (DZ - HT) * K.Z * 0.28, ww = Math.max(1, 1.6 * K.Z * Math.sin(tw)), wh = (DZ - HT) * K.Z * 0.45;
        const wc = night ? "#f0c982" : "#28374a";
        const pane = () => { K.g.fillStyle = wc; K.g.beginPath(); K.g.rect(wx - ww, wy, ww * 2, wh); K.g.arc(wx, wy, ww, Math.PI, 0); K.g.fill(); };
        pane();
        if (night) K.after.push(pane);
      }
      // The dome, its gilded ring and lantern, and the flagpole.
      const crown = dome(K, cA, cB, 0.47, DZ, DH, verd);
      const ring = K.P(cA, cB, DZ);
      K.g.strokeStyle = css(gold, 0.95); K.g.lineWidth = Math.max(0.8, 1.4 * K.Z);
      K.g.beginPath(); K.g.ellipse(ring[0], ring[1], 32 * Math.SQRT2 * K.Z * 0.47, 16 * Math.SQRT2 * K.Z * 0.47, 0, 0, Math.PI); K.g.stroke();
      cyl(K, cA, cB, 0.1, DZ + DH - 3, DZ + DH + 7, limeT);
      dome(K, cA, cB, 0.1, DZ + DH + 7, 5, gold);
      K.g.strokeStyle = "#8f98a2"; K.g.lineWidth = Math.max(0.8, 1.2 * K.Z);
      seg(K.g, [crown[0], crown[1] - 12 * K.Z], K.P(cA, cB, TOP));
      K.anchors.flag = K.P(cA, cB, TOP);
      // The colonnade: six columns on bases, with capitals.
      for (const a of [0.8, 1.08, 1.36, 1.64, 1.92, 2.2]) {
        box(K, a - 0.075, a + 0.075, 2.265, 2.415, B, B + 1.5, limeT);
        cyl(K, a, 2.34, 0.06, B + 1.5, B + 29.5, limeT, true);
        box(K, a - 0.08, a + 0.08, 2.26, 2.42, B + 29.5, B + 31, limeT);
      }
      // The entablature with the city's name, and the pediment over it.
      box(K, 0.66, 2.34, 2.05, 2.48, B + 31, B + 37, lime, limeT);
      band(K, 0.66, 2.34, 2.05, 2.48, B + 36, B + 37, gold);
      wallText(K, "L", 2.48, cA, B + 33.6, "CITY HALL", 4.6, "#433a30");
      face(K, [K.P(0.66, 2.48, zE), K.P(cA, 2.48, zA), K.P(cA, 2.05, zA), K.P(0.66, 2.05, zE)], roof, 1.08, true);
      face(K, [K.P(cA, 2.48, zA), K.P(2.34, 2.48, zE), K.P(2.34, 2.05, zE), K.P(cA, 2.05, zA)], roof, 0.78, true);
      face(K, [K.P(0.66, 2.48, zE), K.P(2.34, 2.48, zE), K.P(cA, 2.48, zA)], limeT, SHADE.L, true);
      const mc = K.P(cA, 2.48, zE + 4.2);
      dot(K, mc, 3.2 * K.Z, css(gold, 0.9)); dot(K, mc, 2.1 * K.Z, css(limeT));
      K.sil.push([K.P(0.66, 2.48, zE), K.P(cA, 2.48, zA), K.P(cA, 2.05, zA), K.P(2.34, 2.05, zE), K.P(2.34, 2.48, zE)]);
      // Two lamps at the front corners of the podium.
      for (const a of [0.4, 2.6]) {
        const base = K.P(a, 2.36, B), top = K.P(a, 2.36, B + 17);
        K.g.strokeStyle = "#3a3d42"; K.g.lineWidth = Math.max(0.8, 1.3 * K.Z); seg(K.g, base, top);
        if (night) K.after.push(() => { glowDot(K.g, top, 9 * K.Z); dot(K, top, Math.max(1.2, 1.8 * K.Z), "#ffe0a0"); });
        else dot(K, top, Math.max(1, 1.6 * K.Z), "#d9d4c4");
      }
    });
  }
  /** THE LIBRARY (v11.88): the shelf of sealed libraries as a building.
   *  Permanent, and not a folder. Red brick on a stone plinth, tall arched
   *  reading-room windows lit after dark, a slate hip roof, a gabled porch on
   *  two columns, and its name on a plaque over the door. */
  function genLibrary(e) {
    const B = 3, HT = B + 34, RH = 15, TOP = HT + RH + 12;
    return makeSprite(3, TOP + 8, (K) => {
      const brick = hx("#9c4f3c"), trim = hx("#e6dccb"), trimD = hx("#c9bca5"), plinth = hx("#8e877a"), plinthT = hx("#a29b8d");
      const slate = hx("#4f5a66"), slateT = hx("#5f6b78"), door = hx("#3b2a20"), frame = hx("#efe7d6"), plaque = hx("#2f3a44");
      const night = litNight(), r = rng(hashStr(e.key || "library"));
      const glass = () => (night && r() < 0.8 ? GLASS.warm : GLASS.dark);
      const A0 = 0.35, A1 = 2.65, B0 = 0.45, B1 = 2.3, cA = 1.5, inA = 0.42, inB = 0.34;
      box(K, 0.2, 2.8, 0.3, 2.62, 0, B, plinth, plinthT);
      ao(K, 0.2, 2.8, 0.3, 2.62, 0);
      box(K, A0, A1, B0, B1, B, HT, brick, null, true);
      streaks(K, B1, A0, A1, B + 4, HT - 4, 91, 6);
      band(K, A0, A1, B0, B1, B, B + 3, trimD);
      band(K, A0, A1, B0, B1, HT - 3, HT, trim);
      // The porch drawn further down stands in front of the two windows
      // either side of the door; their glow must not be painted across it.
      {
        const p0 = cA - 0.34, p1 = cA + 0.34, pb = B1 + 0.3, zg = B + 23, za = zg + 9;
        K.occl = [
          hex6(K, p0, p1, B1, pb, B + 20, zg),
          [K.P(p0, pb, zg), K.P(cA, pb, za), K.P(p1, pb, zg)],
          [K.P(p1, pb, zg), K.P(cA, pb, za), K.P(cA, B1, za), K.P(p1, B1, zg)],
          ...[p0 + 0.06, p1 - 0.06].map((a) => hex6(K, a - 0.04, a + 0.04, pb - 0.09, pb - 0.01, B, B + 20)),
        ];
      }
      for (const [u0, u1] of [[0.05, 0.17], [0.22, 0.34], [0.66, 0.78], [0.83, 0.95]]) { const gg = glass(); winL(K, B1, A0, A1, u0, u1, B + 7, HT - 7, frame, gg, true, gg !== GLASS.dark); }
      K.occl = null;
      for (const [u0, u1] of [[0.1, 0.3], [0.4, 0.6], [0.7, 0.9]]) { const gg = glass(); winR(K, A1, B0, B1, u0, u1, B + 7, HT - 7, frame, gg, true, gg !== GLASS.dark); }
      // The hip roof: the far slopes first, then the near ones and the top.
      const RZ = HT, TZ = HT + RH;
      face(K, [K.P(A0, B0, RZ), K.P(A1, B0, RZ), K.P(A1 - inA, B0 + inB, TZ), K.P(A0 + inA, B0 + inB, TZ)], slate, 0.9, true);
      face(K, [K.P(A0, B1, RZ), K.P(A0, B0, RZ), K.P(A0 + inA, B0 + inB, TZ), K.P(A0 + inA, B1 - inB, TZ)], slate, 0.95, true);
      face(K, [K.P(A0, B1, RZ), K.P(A1, B1, RZ), K.P(A1 - inA, B1 - inB, TZ), K.P(A0 + inA, B1 - inB, TZ)], slate, SHADE.L, true);
      face(K, [K.P(A1, B1, RZ), K.P(A1, B0, RZ), K.P(A1 - inA, B0 + inB, TZ), K.P(A1 - inA, B1 - inB, TZ)], slate, SHADE.R, true);
      face(K, qT(K, A0 + inA, A1 - inA, B0 + inB, B1 - inB, TZ), slateT, 1, true);
      K.sil.push([K.P(A0, B1, RZ), K.P(A1, B1, RZ), K.P(A1, B0, RZ), K.P(A1 - inA, B0 + inB, TZ), K.P(A0 + inA, B0 + inB, TZ), K.P(A0, B0, RZ)]);
      // The plaque with its name, over the door.
      face(K, qL(K, B1, cA - 0.34, cA + 0.34, B + 25, B + 31), plaque, 1);
      wallText(K, "L", B1, cA, B + 28, "LIBRARY", 4.2, "#f3ead8");
      // The door, then the porch in front of it: two columns, a slab, a gable.
      face(K, qL(K, B1, cA - 0.13, cA + 0.13, B, B + 18), door, 1);
      face(K, qL(K, B1, cA - 0.004, cA + 0.004, B, B + 18), hx("#2a1d15"), 1);
      const p0 = cA - 0.34, p1 = cA + 0.34, pb = B1 + 0.3, zg = B + 23, za = zg + 9;
      for (const a of [p0 + 0.06, p1 - 0.06]) cyl(K, a, pb - 0.05, 0.035, B, B + 20, trim, true);
      box(K, p0, p1, B1, pb, B + 20, zg, trim, trimD);
      face(K, [K.P(p1, pb, zg), K.P(cA, pb, za), K.P(cA, B1, za), K.P(p1, B1, zg)], slate, 0.8, true);
      face(K, [K.P(p0, pb, zg), K.P(cA, pb, za), K.P(p1, pb, zg)], trim, SHADE.L, true);
      K.sil.push([K.P(p0, pb, zg), K.P(cA, pb, za), K.P(p1, pb, zg)]);
      dot(K, K.P(cA, pb, zg + 3.2), 1.6 * K.Z, css(hx(inkOf(e, "teal")), 0.95));
      // Two lamps either side of the steps.
      for (const a of [0.42, 2.58]) {
        const base = K.P(a, 2.5, B), top = K.P(a, 2.5, B + 15);
        K.g.strokeStyle = "#3a3d42"; K.g.lineWidth = Math.max(0.8, 1.3 * K.Z); seg(K.g, base, top);
        if (night) K.after.push(() => { glowDot(K.g, top, 9 * K.Z); dot(K, top, Math.max(1.2, 1.8 * K.Z), "#ffe0a0"); });
        else dot(K, top, Math.max(1, 1.6 * K.Z), "#d9d4c4");
      }
    });
  }
  /* ---- v12.85: the civic quarter. Credits, Skills, Deploy and Project Rules each have a building of their own,
   * and the Guide a stand at the bridge; City Hall keeps Settings. ---- */
  /** A pointed (gothic) window on the left wall: a framed rectangle with a
   *  pointed head, glass inside. */
  function archL(K, bb, A, B, z0, z1, frame, glass, lit) {
    const m = (A + B) / 2, hd = (B - A) * 18;
    face(K, [K.P(A, bb, z0), K.P(B, bb, z0), K.P(B, bb, z1), K.P(m, bb, z1 + hd), K.P(A, bb, z1)], frame, SHADE.L);
    const i = (B - A) * 0.2;
    const gq = [K.P(A + i, bb, z0 + 1.2), K.P(B - i, bb, z0 + 1.2), K.P(B - i, bb, z1), K.P(m, bb, z1 + hd - 1.6), K.P(A + i, bb, z1)];
    face(K, gq, glass, SHADE.L);
    if (lit) afterLit(K, () => fillPts(K.g, gq, css(glass, SHADE.L)));
    face(K, qL(K, bb, m - 0.006, m + 0.006, z0 + 1.2, z1 + hd - 2), frame, SHADE.L);
  }
  function archR(K, aa, lo, hi, z0, z1, frame, glass, lit) {
    const m = (lo + hi) / 2, hd = (hi - lo) * 18;
    face(K, [K.P(aa, hi, z0), K.P(aa, lo, z0), K.P(aa, lo, z1), K.P(aa, m, z1 + hd), K.P(aa, hi, z1)], frame, SHADE.R);
    const i = (hi - lo) * 0.2;
    const gq = [K.P(aa, hi - i, z0 + 1.2), K.P(aa, lo + i, z0 + 1.2), K.P(aa, lo + i, z1), K.P(aa, m, z1 + hd - 1.6), K.P(aa, hi - i, z1)];
    face(K, gq, glass, lit ? 0.95 : SHADE.R);
    if (lit) afterLit(K, () => fillPts(K.g, gq, css(glass, 0.95)));
  }
  /** A four-sided pyramid roof over a box top. */
  function pyramid(K, a0, a1, b0, b1, z, H, col) {
    const ap = K.P((a0 + a1) / 2, (b0 + b1) / 2, z + H);
    face(K, [K.P(a0, b0, z), K.P(a1, b0, z), ap], col, 0.86, true);
    face(K, [K.P(a0, b1, z), K.P(a0, b0, z), ap], col, 0.95, true);
    face(K, [K.P(a1, b1, z), K.P(a1, b0, z), ap], col, SHADE.R, true);
    face(K, [K.P(a0, b1, z), K.P(a1, b1, z), ap], col, SHADE.L, true);
    K.sil.push([K.P(a0, b1, z), K.P(a1, b1, z), K.P(a1, b0, z), ap]);
    return ap;
  }
  function lamp(K, a, b, z, h, night, blue) {
    const base = K.P(a, b, z), top = K.P(a, b, z + h);
    K.g.strokeStyle = "#3a3d42"; K.g.lineWidth = Math.max(0.8, 1.3 * K.Z); seg(K.g, base, top);
    if (night) K.after.push(() => {
      if (blue) { const gl = K.g.createRadialGradient(top[0], top[1], 0, top[0], top[1], 11 * K.Z); gl.addColorStop(0, "rgba(110,170,255,.7)"); gl.addColorStop(1, "rgba(110,170,255,0)"); K.g.fillStyle = gl; K.g.beginPath(); K.g.arc(top[0], top[1], 11 * K.Z, 0, Math.PI * 2); K.g.fill(); dot(K, top, Math.max(1.3, 2 * K.Z), "#cfe2ff"); }
      else { glowDot(K.g, top, 9 * K.Z); dot(K, top, Math.max(1.2, 1.8 * K.Z), "#ffe0a0"); }
    });
    else dot(K, top, Math.max(1, 1.7 * K.Z), blue ? "#4a78c8" : "#d9d4c4");
  }

  /** THE MUSEUM (CREDITS): the biggest civic building, four cells a side.
   *  Two long white travertine gallery wings ribbed with fins, a clerestory
   *  that glows after dark and tall banners in the city's inks (the people
   *  the credits name); in the middle a glass rotunda as tall as a tower
   *  with a skeleton hanging inside it, ringed in white and capped with a
   *  thin white crown; a cantilevered canopy with the name across it; and on
   *  the plaza a dinosaur on a plinth and a round fountain. */
  function genMuseum() {
    const WH = 30, RZ = 66, TOP = RZ + 14;
    return makeSprite(4, TOP + 10, (K) => {
      const trav = hx("#e8e2d6"), travT = hx("#f4f0e8"), travD = hx("#c9c1b2"), plaza = hx("#cfc7b8"), plazaT = hx("#ddd6c8");
      const glassD = hx("#3d566e"), glassN = hx("#e9b866"), roof = hx("#9a958b"), bone = "#efe6d0", boneD = "#b9ad92";
      const night = litNight(), Z = K.Z;
      const A0 = 0.35, A1 = 3.65, B0 = 0.35, B1 = 2.2, cA = 2, cB = 2.2, R = 0.78;
      // The plaza: paving with a darker border and seams.
      box(K, 0.08, 3.92, 0.08, 3.92, 0, 1.2, plaza, plazaT);
      for (let i = 1; i < 8; i++) { const b = B1 + (3.9 - B1) * i / 8; fillPts(K.g, [K.P(0.1, b, 1.2), K.P(3.9, b, 1.2), K.P(3.9, b + 0.012, 1.2), K.P(0.1, b + 0.012, 1.2)], "rgba(0,0,0,.08)"); }
      ao(K, 0.08, 3.92, 0.08, 3.92, 0);
      // The galleries: one long block, ribbed, with a lit clerestory under the cornice.
      box(K, A0, A1, B0, B1, 1.2, WH, trav, null, true);
      band(K, A0, A1, B0, B1, 1.2, 4, travD);
      const cl = night ? glassN : glassD;
      band(K, A0, A1, B0, B1, WH - 7, WH - 4, cl);
      if (night) afterLit(K, () => { fillPts(K.g, qL(K, B1, A0, A1, WH - 7, WH - 4), css(glassN)); fillPts(K.g, qR(K, A1, B0, B1, WH - 7, WH - 4), css(glassN, 0.9)); });
      band(K, A0, A1, B0, B1, WH - 4, WH, travT);
      for (let i = 0; i <= 22; i++) { const a = A0 + (A1 - A0) * i / 22; face(K, qL(K, B1, a - 0.012, a + 0.012, 4, WH - 7), travT, SHADE.L); }
      for (let i = 0; i <= 12; i++) { const b = B0 + (B1 - B0) * i / 12; face(K, qR(K, A1, b - 0.012, b + 0.012, 4, WH - 7), travT, SHADE.R); }
      face(K, qT(K, A0, A1, B0, B1, WH), roof, 1, true);
      band(K, A0, A1, B0, B1, WH, WH + 2, travT);
      wallText(K, "R", A1, (B0 + B1) / 2, 12, "CREDITS · ACKNOWLEDGEMENTS · LICENCES", 2.6, "#7b7262");
      // Banners on the wings' fronts.
      const inks = ["orchid", "teal", "amber", "sky"];
      [0.62, 1.0, 3.0, 3.38].forEach((a, i) => {
        const col = hx(C.inks[inks[i]]), bb = B1 + 0.02, a0 = a - 0.09, a1 = a + 0.09;
        face(K, [K.P(a0, bb, WH - 9), K.P(a1, bb, WH - 9), K.P(a1, bb, 7), K.P(a, bb, 4.5), K.P(a0, bb, 7)], col, 0.95, true);
        face(K, qL(K, bb, a0 + 0.03, a1 - 0.03, WH - 15, WH - 13.6), hx("#fbf6ea"), 1);
        face(K, qL(K, bb, a0 + 0.03, a1 - 0.03, WH - 18, WH - 17), hx("#fbf6ea"), 0.9);
        face(K, qL(K, bb, a0 - 0.01, a1 + 0.01, WH - 9.6, WH - 8.6), travD, 1);
      });
      // The rotunda: glass, ringed in white, with mullions and a skeleton inside.
      const ro = cyl(K, cA, cB, R, 1.2, RZ, night ? glassN : glassD);
      const g = K.g;
      if (night) afterLit(K, () => {
        g.save(); g.beginPath(); g.moveTo(ro.p1[0] - ro.rx, ro.p1[1]); g.lineTo(ro.p0[0] - ro.rx, ro.p0[1]); g.ellipse(ro.p0[0], ro.p0[1], ro.rx, ro.ry, 0, Math.PI, 0, true); g.lineTo(ro.p1[0] + ro.rx, ro.p1[1]); g.ellipse(ro.p1[0], ro.p1[1], ro.rx, ro.ry, 0, 0, Math.PI, false); g.closePath();
        const gr = g.createLinearGradient(ro.p0[0] - ro.rx, 0, ro.p0[0] + ro.rx, 0); gr.addColorStop(0, "rgba(246,206,130,.95)"); gr.addColorStop(1, "rgba(214,160,90,.95)"); g.fillStyle = gr; g.fill(); g.restore();
      });
      const skel = () => {
        // A long-necked skeleton hung inside: spine, ribs, legs, skull.
        const cx = ro.p0[0], top = ro.p1[1] + 14 * Z, s = Z;
        g.strokeStyle = night ? "rgba(70,48,24,.75)" : "rgba(226,220,204,.8)"; g.lineWidth = Math.max(0.8, 1.3 * s);
        g.beginPath(); g.moveTo(cx - 20 * s, top + 22 * s); g.quadraticCurveTo(cx - 4 * s, top + 12 * s, cx + 8 * s, top + 16 * s); g.quadraticCurveTo(cx + 16 * s, top + 4 * s, cx + 18 * s, top - 6 * s); g.stroke();
        for (let i = 0; i < 7; i++) { const x = cx - 12 * s + i * 3 * s, y = top + 17 * s - i * 0.6 * s; g.beginPath(); g.moveTo(x, y); g.lineTo(x + 1 * s, y + 6 * s); g.stroke(); }
        for (const [x, d] of [[-8, -2], [-4, 2], [4, -2], [7, 2]]) { g.beginPath(); g.moveTo(cx + x * s, top + 17 * s); g.lineTo(cx + (x + d) * s, top + 28 * s); g.stroke(); }
        g.beginPath(); g.ellipse(cx + 19.5 * s, top - 7 * s, 2.4 * s, 1.5 * s, -0.3, 0, Math.PI * 2); g.stroke();
        g.strokeStyle = "rgba(120,120,128,.5)"; g.lineWidth = Math.max(0.5, 0.6 * s);
        for (const x of [-10, 10]) { g.beginPath(); g.moveTo(cx + x * s, ro.p1[1] + 2 * s); g.lineTo(cx + x * s, top + 12 * s); g.stroke(); }
      };
      skel(); if (night) K.after.push(skel);
      const rings = () => {
        g.strokeStyle = css(travT); g.lineWidth = Math.max(1, 1.8 * Z);
        for (let z = 12; z < RZ - 2; z += 13) { const p = K.P(cA, cB, z); g.beginPath(); g.ellipse(p[0], p[1], ro.rx, ro.ry, 0, 0, Math.PI); g.stroke(); }
        g.lineWidth = Math.max(0.6, 0.9 * Z);
        for (let i = 1; i < 10; i++) { const t = (i / 10) * Math.PI, x = ro.p0[0] + ro.rx * Math.cos(t); g.beginPath(); g.moveTo(x, ro.p0[1] + ro.ry * Math.sin(t)); g.lineTo(x, ro.p1[1] + ro.ry * Math.sin(t)); g.stroke(); }
      };
      rings(); if (night) K.after.push(rings);
      // The crown: a thin white drum a little wider than the glass, and its roof.
      cyl(K, cA, cB, R + 0.07, RZ, RZ + 5, travT);
      cyl(K, cA, cB, R - 0.12, RZ + 5, RZ + 9, trav);
      // The canopy across the rotunda's foot, with the name.
      const c0 = 1.35, c1 = 2.65, d0 = 2.75, d1 = 3.3;
      for (const a of [c0 + 0.08, c1 - 0.08]) box(K, a - 0.025, a + 0.025, d1 - 0.07, d1 - 0.02, 1.2, 14, travD);
      face(K, qL(K, cB + R - 0.02, cA - 0.28, cA + 0.28, 1.2, 12), night ? glassN : hx("#22323f"), 1);
      box(K, c0, c1, d0, d1, 14, 20, travT, hx("#f8f5ef"));
      wallText(K, "L", d1, cA, 17, "MUSEUM", 4.8, "#3a352d");
      // The dinosaur on its plinth, left of the canopy.
      box(K, 0.45, 1.05, 2.8, 3.25, 1.2, 6, travD, travT);
      { const base = K.P(0.75, 3.02, 6), s = Z * 1.05;
        g.strokeStyle = bone; g.lineWidth = Math.max(1.2, 2.2 * s); g.lineCap = "round";
        g.beginPath(); g.moveTo(base[0] - 24 * s, base[1] - 10 * s); g.quadraticCurveTo(base[0] - 8 * s, base[1] - 22 * s, base[0] + 6 * s, base[1] - 18 * s); g.quadraticCurveTo(base[0] + 14 * s, base[1] - 30 * s, base[0] + 13 * s, base[1] - 44 * s); g.stroke();
        g.lineWidth = Math.max(0.8, 1.3 * s);
        for (let i = 0; i < 6; i++) { const x = base[0] - 9 * s + i * 3 * s, y = base[1] - 20 * s - i * 0.4 * s; g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + 2 * s, y + 5 * s, x + 1 * s, y + 8 * s); g.stroke(); }
        g.lineWidth = Math.max(1, 1.8 * s);
        for (const [x, d] of [[-7, -2], [-3, 1], [4, -1], [7, 2]]) { g.beginPath(); g.moveTo(base[0] + x * s, base[1] - 18 * s); g.lineTo(base[0] + (x + d) * s, base[1]); g.stroke(); }
        g.fillStyle = bone; g.beginPath(); g.ellipse(base[0] + 14.5 * s, base[1] - 45.5 * s, 3.4 * s, 2.1 * s, -0.25, 0, Math.PI * 2); g.fill();
        g.strokeStyle = boneD; g.lineWidth = Math.max(0.5, 0.6 * s); g.stroke();
        K.sil.push([[base[0] - 26 * s, base[1]], [base[0] + 18 * s, base[1]], [base[0] + 18 * s, base[1] - 48 * s], [base[0] - 26 * s, base[1] - 22 * s]]); }
      // The fountain on the right.
      const fa = 3.15, fb = 3.05;
      cyl(K, fa, fb, 0.42, 1.2, 4, travD, true);
      { const p = K.P(fa, fb, 4); g.fillStyle = night ? "#2a4660" : "#5c9fbf"; g.beginPath(); g.ellipse(p[0], p[1], 32 * Math.SQRT2 * Z * 0.36, 16 * Math.SQRT2 * Z * 0.36, 0, 0, Math.PI * 2); g.fill();
        g.strokeStyle = css(travT); g.lineWidth = Math.max(0.8, 1.2 * Z); g.beginPath(); g.ellipse(p[0], p[1], 32 * Math.SQRT2 * Z * 0.42, 16 * Math.SQRT2 * Z * 0.42, 0, 0, Math.PI * 2); g.stroke(); }
      cyl(K, fa, fb, 0.06, 4, 10, travT);
      { const t = K.P(fa, fb, 10); g.strokeStyle = "rgba(200,230,245,.85)"; g.lineWidth = Math.max(0.6, 0.9 * Z);
        for (const d of [-1, 1]) { g.beginPath(); g.moveTo(t[0], t[1]); g.quadraticCurveTo(t[0] + d * 7 * Z, t[1] - 7 * Z, t[0] + d * 11 * Z, t[1] + 8 * Z); g.stroke(); } }
      lamp(K, 1.2, 3.75, 1.2, 15, night); lamp(K, 2.8, 3.75, 1.2, 15, night);
    });
  }

  /** THE UNIVERSITY (SKILLS): collegiate gothic. Two stone wings under steep
   *  slate roofs with pointed windows and ivy, corner pinnacles, and a gate
   *  tower in the middle: an arched gateway with the name over it, a clock,
   *  battlements, and a slate spire with a gilded finial. */
  function genUniversity(e) {
    const WALL = 30, RISE = 20, TW = 66, SP = 30, TOP = TW + SP + 10;
    return makeSprite(3, TOP + 8, (K) => {
      const stone = hx("#b39f80"), stoneT = hx("#d4c6aa"), stoneD = hx("#8f7d62"), slate = hx("#46505e"), frame = hx("#e6dcc6");
      const ivy = "rgba(58,104,52,.82)", ivyD = "rgba(40,78,38,.85)", gold = hx("#d7b04a"), door = hx("#4a3324");
      const night = litNight(), r = rng(hashStr(e.key || "university"));
      const glass = () => (night && r() < 0.7 ? GLASS.warm : GLASS.dark);
      const A0 = 0.25, A1 = 2.75, B0 = 0.5, B1 = 2.05, mid = (B0 + B1) / 2, E = 0.08;
      box(K, A0, A1, B0, B1, 0, WALL, stone, null, true);
      ao(K, A0, A1, B0, B1, 0);
      band(K, A0, A1, B0, B1, 0, 3, stoneD);
      band(K, A0, A1, B0, B1, WALL - 2, WALL, stoneT);
      streaks(K, B1, A0, A1, 4, WALL - 4, 53, 6);
      for (const [u0, u1] of [[0.04, 0.1], [0.15, 0.21], [0.26, 0.32], [0.68, 0.74], [0.79, 0.85], [0.9, 0.96]]) {
        const A = A0 + (A1 - A0) * u0, Bq = A0 + (A1 - A0) * u1;
        let g1 = glass(); archL(K, B1, A, Bq, 17, 25, frame, g1, g1 !== GLASS.dark);
        g1 = glass(); archL(K, B1, A, Bq, 5, 12, frame, g1, g1 !== GLASS.dark);
      }
      for (const [u0, u1] of [[0.08, 0.2], [0.32, 0.44], [0.56, 0.68], [0.8, 0.92]]) {
        const hi = B1 - (B1 - B0) * u0, lo = B1 - (B1 - B0) * u1;
        let g1 = glass(); archR(K, A1, lo, hi, 17, 25, frame, g1, g1 !== GLASS.dark);
        g1 = glass(); archR(K, A1, lo, hi, 5, 12, frame, g1, g1 !== GLASS.dark);
      }
      // Ivy up the lit wall, kept off the windows' middles.
      const iv = rng(7);
      for (const [a, w, h] of [[0.32, 0.22, 22], [0.62, 0.16, 15], [2.32, 0.26, 25], [2.6, 0.12, 12]]) {
        for (let k = 0; k < 16; k++) {
          const aa = a + iv() * w, zz = iv() * h, p = K.P(aa, B1 + 0.005, zz);
          K.g.fillStyle = k % 3 ? ivy : ivyD; K.g.beginPath(); K.g.ellipse(p[0], p[1], (1.6 + iv() * 1.8) * K.Z, (1.2 + iv() * 1.4) * K.Z, 0.4, 0, Math.PI * 2); K.g.fill();
        }
      }
      // The steep slate roof along the wings, a gable at the end.
      const zE = WALL - 1, zR = WALL + RISE;
      face(K, [K.P(A0 - E, B0 - E, zE), K.P(A1 + E, B0 - E, zE), K.P(A1 + E, mid, zR), K.P(A0 - E, mid, zR)], slate, 0.9, true);
      face(K, [K.P(A1, B0, WALL), K.P(A1, B1, WALL), K.P(A1, mid, zR)], stone, SHADE.R, true);
      { const gw = K.P(A1, mid, WALL + 8); dot(K, gw, 3.2 * K.Z, css(frame, 0.7)); dot(K, gw, 2.3 * K.Z, night ? "#f0c982" : "#28374a"); }
      face(K, [K.P(A0 - E, B1 + E, zE), K.P(A1 + E, B1 + E, zE), K.P(A1 + E, mid, zR), K.P(A0 - E, mid, zR)], slate, 1.04, true);
      // Dormers on the front slope.
      for (const a of [0.7, 2.3]) {
        const bz = WALL + 6, bb = B1 - 0.2;
        face(K, qL(K, bb + 0.15, a - 0.1, a + 0.1, bz - 2, bz + 6), stoneT, SHADE.L, true);
        face(K, [K.P(a - 0.12, bb + 0.15, bz + 6), K.P(a + 0.12, bb + 0.15, bz + 6), K.P(a, bb + 0.15, bz + 11)], slate, 1.05, true);
        face(K, qL(K, bb + 0.151, a - 0.05, a + 0.05, bz, bz + 5), night ? GLASS.warm : GLASS.dark, 1);
      }
      K.sil.push(hex6(K, A0 - E, A1 + E, B0 - E, B1 + E, 0, zR));
      // Pinnacles on the front corners.
      for (const a of [A0 + 0.05, A1 - 0.05]) { box(K, a - 0.05, a + 0.05, B1 - 0.05, B1 + 0.05, WALL, WALL + 6, stoneT); pyramid(K, a - 0.05, a + 0.05, B1 - 0.05, B1 + 0.05, WALL + 6, 7, slate); }
      // The gate tower, standing out of the front.
      const t0 = 1.12, t1 = 1.88, u0 = 1.8, u1 = 2.5, cA = 1.5;
      box(K, t0, t1, u0, u1, 0, TW, stone, null, true);
      ao(K, t0, t1, u0, u1, 0);
      band(K, t0, t1, u0, u1, 0, 3, stoneD);
      for (const z of [WALL - 2, TW - 12]) band(K, t0, t1, u0, u1, z, z + 1.6, stoneT);
      // Gateway arch, the name over it, a tall window, the clock.
      face(K, [K.P(cA - 0.2, u1, 0), K.P(cA + 0.2, u1, 0), K.P(cA + 0.2, u1, 14), K.P(cA, u1, 21), K.P(cA - 0.2, u1, 14)], stoneT, 1);
      face(K, [K.P(cA - 0.15, u1, 0), K.P(cA + 0.15, u1, 0), K.P(cA + 0.15, u1, 13), K.P(cA, u1, 18.5), K.P(cA - 0.15, u1, 13)], door, 1);
      face(K, qL(K, u1, t0 + 0.03, t1 - 0.03, 22.5, 28), hx("#2f3a44"), 1);
      wallText(K, "L", u1, cA, 25.3, "UNIVERSITY", 3.9, "#f3ead8");
      { const g1 = glass(); archL(K, u1, cA - 0.1, cA + 0.1, 33, 44, frame, g1, g1 !== GLASS.dark); }
      { const g1 = glass(); archR(K, t1, u0 + 0.22, u0 + 0.48, 33, 44, frame, g1, g1 !== GLASS.dark); }
      const cp = K.P(cA, u1, TW - 6.5);
      dot(K, cp, 5.6 * K.Z, css(gold, 0.9)); dot(K, cp, 4.6 * K.Z, "#efe7d6");
      K.g.strokeStyle = "#3e3226"; K.g.lineWidth = Math.max(0.8, K.Z);
      seg(K.g, cp, [cp[0], cp[1] - 3.4 * K.Z]); seg(K.g, cp, [cp[0] + 2.6 * K.Z, cp[1] + 0.8 * K.Z]);
      if (night) K.after.push(() => { dot(K, cp, 4.6 * K.Z, "#fbe6b0"); K.g.strokeStyle = "#3e3226"; K.g.lineWidth = Math.max(0.8, K.Z); seg(K.g, cp, [cp[0], cp[1] - 3.4 * K.Z]); seg(K.g, cp, [cp[0] + 2.6 * K.Z, cp[1] + 0.8 * K.Z]); });
      // Battlements: merlons round the top.
      face(K, qT(K, t0, t1, u0, u1, TW), stoneD, 1, true);
      const m = 0.095;
      for (let i = 0; i < 4; i++) { const a = t0 + i * (t1 - t0) / 3.5; box(K, Math.min(a, t1 - m), Math.min(a + m, t1), u1 - m, u1, TW, TW + 4, stoneT); }
      for (let i = 0; i < 4; i++) { const b = u0 + i * (u1 - u0) / 3.5; box(K, t1 - m, t1, Math.min(b, u1 - m), Math.min(b + m, u1), TW, TW + 4, stoneT); }
      // The spire and its gilded finial.
      const ap = pyramid(K, t0 + 0.1, t1 - 0.1, u0 + 0.1, u1 - 0.1, TW, SP, slate);
      dot(K, ap, Math.max(1.2, 2 * K.Z), css(gold));
      K.g.strokeStyle = css(gold); K.g.lineWidth = Math.max(0.8, 1.1 * K.Z); seg(K.g, ap, [ap[0], ap[1] - 7 * K.Z]);
      lamp(K, 0.95, 2.45, 0, 15, night); lamp(K, 2.05, 2.45, 0, 15, night);
    });
  }

  /** PROMPORT PD (DEPLOY): a modern station. White render with navy bands,
   *  a blue-and-white check band all round, ribbon windows, an entrance
   *  canopy with the classic blue lamp, the name on the parapet, a badge on
   *  the side, a taller radio block with a lattice mast and a red light, and
   *  two patrol cars on the forecourt. */
  function genPolice(e) {
    const HT = 32, HT2 = 46, MAST = 34, TOP = HT2 + MAST + 6;
    return makeSprite(3, TOP + 8, (K) => {
      const white = hx("#e3e6ea"), whiteT = hx("#eef0f2"), navy = hx("#1f3866"), navyD = hx("#162a4e"), grey = hx("#8d939b"), pave = hx("#9a978f");
      const night = litNight(), r = rng(hashStr(e.key || "police"));
      const glass = () => (night && r() < 0.65 ? GLASS.warm : GLASS.dark);
      const A0 = 0.3, A1 = 2.7, B0 = 0.4, B1 = 1.95, cA = 1.5;
      // The forecourt.
      face(K, qT(K, 0.15, 2.85, B1, 2.88, 0.3), pave, 1);
      // The radio block at the back right, taller.
      const R0 = 1.95, R1 = 2.6, Q0 = 0.45, Q1 = 1.1;
      box(K, R0, R1, Q0, Q1, HT, HT2, white, whiteT);
      band(K, R0, R1, Q0, Q1, HT2 - 4, HT2, navy);
      winR(K, R1, Q0, Q1, 0.25, 0.75, HT + 3, HT2 - 6, whiteT, glass(), false, false);
      // The main block.
      box(K, A0, A1, B0, B1, 0, HT, white, null, true);
      ao(K, A0, A1, B0, B1, 0);
      band(K, A0, A1, B0, B1, 0, 3.5, navyD);
      // The check band: two rows of navy and white squares.
      const sq = 0.1;
      for (let row = 0; row < 2; row++) {
        const z0 = 13 + row * 2.2, z1 = z0 + 2.2;
        for (let i = 0, a = A0; a < A1 - 0.001; i++, a += sq) if ((i + row) % 2 === 0) face(K, qL(K, B1, a, Math.min(a + sq, A1), z0, z1), navy, SHADE.L);
        for (let i = 0, b = B0; b < B1 - 0.001; i++, b += sq) if ((i + row) % 2 === 0) face(K, qR(K, A1, b, Math.min(b + sq, B1), z0, z1), navy, SHADE.R);
      }
      // Ribbon windows above and below the band.
      for (const [z0, z1] of [[4.5, 11.5], [19, 27]]) {
        for (const [u0, u1] of [[0.03, 0.33], [0.67, 0.97]]) { const g1 = glass(); winL(K, B1, A0, A1, u0, u1, z0, z1, whiteT, g1, true, g1 !== GLASS.dark); }
        for (const [u0, u1] of [[0.05, 0.45], [0.55, 0.95]]) { const g1 = glass(); winR(K, A1, B0, B1, u0, u1, z0, z1, whiteT, g1, true, g1 !== GLASS.dark); }
      }
      { const g1 = glass(); winL(K, B1, A0, A1, 0.4, 0.6, 19, 27, whiteT, g1, true, g1 !== GLASS.dark); }
      // The parapet with the name, and the roof.
      band(K, A0, A1, B0, B1, HT - 4, HT, navy);
      face(K, qT(K, A0, A1, B0, B1, HT), grey, 1, true);
      wallText(K, "L", B1, cA, HT - 2, "PROMPORT PD", 3.9, "#f2f5fa");
      // The badge on the side: a gold star on a navy disc.
      { const bp = K.P(A1, (B0 + B1) / 2, 23); dot(K, bp, 4.4 * K.Z, css(navy, 0.85)); dot(K, bp, 3.6 * K.Z, "#d7b04a");
        K.g.fillStyle = css(navy, 0.85); K.g.beginPath();
        for (let i = 0; i < 10; i++) { const ang = -Math.PI / 2 + i * Math.PI / 5, rr = (i % 2 ? 1.1 : 2.6) * K.Z; const x = bp[0] + Math.cos(ang) * rr, y = bp[1] + Math.sin(ang) * rr; i ? K.g.lineTo(x, y) : K.g.moveTo(x, y); }
        K.g.closePath(); K.g.fill(); }
      // Glass doors under a navy canopy on two posts; the blue lamp beside them.
      face(K, qL(K, B1, cA - 0.22, cA + 0.22, 0, 11), night ? GLASS.warm : GLASS.dark, 1);
      if (night) afterLit(K, () => fillPts(K.g, qL(K, B1, cA - 0.22, cA + 0.22, 0, 11), css(GLASS.warm)));
      face(K, qL(K, B1, cA - 0.004, cA + 0.004, 0, 11), whiteT, 1);
      for (const a of [cA - 0.3, cA + 0.3]) box(K, a - 0.02, a + 0.02, 2.3, 2.34, 0, 12, grey);
      box(K, cA - 0.36, cA + 0.36, B1, 2.38, 12, 13.6, navy, hx("#2a4a80"));
      lamp(K, cA + 0.36, 2.36, 13.6, 4, night, true);
      // The mast on the radio block, with its red light.
      const mb = K.P((R0 + R1) / 2, (Q0 + Q1) / 2, HT2), mt = K.P((R0 + R1) / 2, (Q0 + Q1) / 2, HT2 + MAST);
      K.g.strokeStyle = "#5d636c"; K.g.lineWidth = Math.max(0.7, 0.9 * K.Z);
      seg(K.g, [mb[0] - 2.4 * K.Z, mb[1]], mt); seg(K.g, [mb[0] + 2.4 * K.Z, mb[1]], mt);
      for (let i = 1; i < 6; i++) { const t = i / 6, w = 2.4 * (1 - t) * K.Z, y = mb[1] + (mt[1] - mb[1]) * t; seg(K.g, [mb[0] - w, y], [mb[0] + w, y + (mt[1] - mb[1]) / 6]); }
      if (night) K.after.push(() => { const gl = K.g.createRadialGradient(mt[0], mt[1], 0, mt[0], mt[1], 8 * K.Z); gl.addColorStop(0, "rgba(255,80,80,.7)"); gl.addColorStop(1, "rgba(255,80,80,0)"); K.g.fillStyle = gl; K.g.beginPath(); K.g.arc(mt[0], mt[1], 8 * K.Z, 0, Math.PI * 2); K.g.fill(); });
      dot(K, mt, Math.max(1.2, 1.8 * K.Z), "#e5484d");
      K.sil.push([[mb[0] - 3 * K.Z, mb[1]], [mb[0] + 3 * K.Z, mb[1]], mt]);
      // Two patrol cars on the forecourt.
      for (const [a, b] of [[0.55, 2.42], [2.0, 2.42]]) {
        const l = 0.42, w = 0.2;
        box(K, a, a + l, b, b + w, 0.3, 4, hx("#f2f3f5"));
        face(K, qL(K, b + w, a + 0.1, a + 0.32, 0.3, 4), navy, SHADE.L);
        face(K, qR(K, a + l, b, b + w, 1.2, 2.6), hx("#2a2f3a"), SHADE.R);
        box(K, a + 0.1, a + 0.3, b + 0.02, b + w - 0.02, 4, 6.4, hx("#2a2f3a"), hx("#1b1f27"));
        box(K, a + 0.15, a + 0.2, b + 0.03, b + w - 0.03, 6.4, 7.6, hx("#d8393f"));
        box(K, a + 0.2, a + 0.25, b + 0.03, b + w - 0.03, 6.4, 7.6, hx("#3a6ee0"));
        for (const aa of [a + 0.08, a + l - 0.08]) dot(K, K.P(aa, b + w, 0.8), Math.max(0.8, 1.2 * K.Z), "#141418");
      }
    });
  }

  /** THE COURT (PROJECT RULES): a granite courthouse. A wide flight of
   *  steps, four massive square pillars, the name cut in the entablature, a
   *  stepped attic with the scales of justice in gold, narrow tall windows
   *  down the side, and two bronze lamps. */
  function genCourt(e) {
    const B = 6, HT = B + 40, AT1 = HT + 8, AT2 = AT1 + 7, TOP = AT2 + 10;
    return makeSprite(3, TOP + 8, (K) => {
      const gran = hx("#a7a9b0"), granT = hx("#c6c8ce"), granD = hx("#7f828a"), roof = hx("#6f727a"), gold = hx("#d4ac48"), door = hx("#3c2c22"), frame = hx("#d9dbe0");
      const night = litNight(), r = rng(hashStr(e.key || "court"));
      const glass = () => (night && r() < 0.7 ? GLASS.warm : GLASS.dark);
      const A0 = 0.4, A1 = 2.6, B0 = 0.35, B1 = 1.85, cA = 1.5;
      // The plinth and five steps up the whole front.
      box(K, 0.12, 2.88, 0.12, 2.15, 0, B, granD, granT);
      ao(K, 0.12, 2.88, 0.12, 2.15, 0);
      for (let i = 0; i < 5; i++) box(K, 0.3 + i * 0.04, 2.7 - i * 0.04, 2.15, 2.9 - i * 0.15, i * B / 5, (i + 1) * B / 5, granD, granT);
      // The hall.
      box(K, A0, A1, B0, B1, B, HT, gran, null, true);
      streaks(K, B1, A0, A1, B + 6, HT - 6, 19, 5);
      band(K, A0, A1, B0, B1, B, B + 5, granD);
      band(K, A0, A1, B0, B1, HT - 3, HT, granT);
      for (const [u0, u1] of [[0.08, 0.16], [0.26, 0.34], [0.44, 0.52], [0.62, 0.7], [0.8, 0.88]]) { const g1 = glass(); winR(K, A1, B0, B1, u0, u1, B + 8, HT - 7, frame, g1, true, g1 !== GLASS.dark); }
      // The portico stands in front of the front wall's windows and doors.
      const zC = B + 31, zE = B + 39;
      K.occl = [hex6(K, 0.55, 2.45, B1, 2.3, zC, zE), ...[0.82, 1.28, 1.72, 2.18].map((a) => hex6(K, a - 0.1, a + 0.1, 2.08, 2.26, B, zC))];
      for (const [u0, u1] of [[0.05, 0.12], [0.88, 0.95]]) { const g1 = glass(); winL(K, B1, A0, A1, u0, u1, B + 8, HT - 7, frame, g1, true, g1 !== GLASS.dark); }
      for (const u of [0.33, 0.67]) { const g1 = glass(); winL(K, B1, A0, A1, u - 0.035, u + 0.035, B + 10, B + 27, frame, g1, true, g1 !== GLASS.dark); }
      face(K, qL(K, B1, cA - 0.17, cA + 0.17, B, B + 24), granT, 1);
      face(K, qL(K, B1, cA - 0.12, cA + 0.12, B, B + 20), door, 1);
      face(K, qL(K, B1, cA - 0.004, cA + 0.004, B, B + 20), hx("#271c15"), 1);
      K.occl = null;
      // The roof and the stepped attic.
      face(K, qT(K, A0, A1, B0, B1, HT), roof, 1, true);
      box(K, 0.7, 2.3, 0.6, 1.75, HT, AT1, gran, granT);
      band(K, 0.7, 2.3, 0.6, 1.75, AT1 - 1.5, AT1, granT);
      box(K, 1.05, 1.95, 0.85, 1.6, AT1, AT2, gran, granT);
      // The scales of justice, gold, on the attic's front.
      { const p = K.P(cA, 1.75, HT + 4), Z = K.Z; K.g.strokeStyle = css(gold); K.g.fillStyle = css(gold); K.g.lineWidth = Math.max(0.8, 1.1 * Z);
        const top = [p[0], p[1] - 9 * Z]; seg(K.g, [p[0], p[1] + 2 * Z], top);
        seg(K.g, [p[0] - 7 * Z, top[1] + 1.5 * Z], [p[0] + 7 * Z, top[1] - 1.5 * Z]);
        for (const [x, y] of [[p[0] - 7 * Z, top[1] + 1.5 * Z], [p[0] + 7 * Z, top[1] - 1.5 * Z]]) {
          seg(K.g, [x, y], [x - 2.4 * Z, y + 5 * Z]); seg(K.g, [x, y], [x + 2.4 * Z, y + 5 * Z]);
          K.g.beginPath(); K.g.ellipse(x, y + 5.2 * Z, 3 * Z, 1.2 * Z, 0, 0, Math.PI); K.g.fill();
        }
        dot(K, top, Math.max(0.9, 1.4 * Z), css(gold, 1.1));
        K.g.fillRect(p[0] - 3 * Z, p[1] + 1.4 * Z, 6 * Z, 1.4 * Z); }
      // The portico: four square pillars, the entablature with the name.
      for (const a of [0.82, 1.28, 1.72, 2.18]) {
        box(K, a - 0.11, a + 0.11, 2.07, 2.27, B, B + 2, granT);
        box(K, a - 0.09, a + 0.09, 2.09, 2.25, B + 2, zC, granT);
        face(K, qL(K, 2.25, a - 0.02, a + 0.02, B + 4, zC - 2), granD, 0.9);
      }
      box(K, 0.55, 2.45, B1, 2.3, zC, zE, gran, granT);
      band(K, 0.55, 2.45, B1, 2.3, zE - 1.4, zE, granT);
      wallText(K, "L", 2.3, cA, zC + 4, "COURT", 5, "#2e3138");
      // Two bronze lamps at the foot of the steps.
      for (const a of [0.42, 2.58]) {
        const base = K.P(a, 2.62, 0), top = K.P(a, 2.62, 20);
        K.g.strokeStyle = "#5a4630"; K.g.lineWidth = Math.max(1, 1.6 * K.Z); seg(K.g, base, top);
        if (night) K.after.push(() => { glowDot(K.g, top, 10 * K.Z); dot(K, top, Math.max(1.4, 2.2 * K.Z), "#ffe0a0"); });
        else dot(K, top, Math.max(1.2, 2 * K.Z), "#c9b98f");
      }
    });
  }

  /** THE HELP STAND (GUIDE): a small kiosk at the end of the bridge, where
   *  everyone comes in. A teal booth with a white counter and a striped
   *  awning, "HELP" on its fascia, a map board beside it, and a round "?"
   *  sign on a pole that glows after dark. It cannot be moved. */
  function genHelpStand() {
    const H = 15, POLE = 40, TOP = POLE + 12;
    return makeSprite(1, TOP + 6, (K) => {
      const teal = hx("#2f9b8e"), tealD = hx("#237569"), white = hx("#eef0ec"), stripe = hx("#2f9b8e"), wood = hx("#8a6a4a");
      const night = litNight();
      const A0 = 0.22, A1 = 0.74, B0 = 0.2, B1 = 0.68;
      // The map board, behind the booth on the right.
      box(K, 0.78, 0.82, 0.24, 0.27, 0, 10, wood);
      box(K, 0.78, 0.82, 0.55, 0.58, 0, 10, wood);
      face(K, qR(K, 0.83, 0.22, 0.6, 7, 17), hx("#f3efe2"), 0.95, true);
      for (let i = 0; i < 5; i++) { const p = K.P(0.83, 0.28 + i * 0.065, 9 + (i % 3) * 2.5); dot(K, p, Math.max(0.6, 0.9 * K.Z), ["#3a6ee0", "#d8393f", "#2f9b8e", "#e3a24a", "#7b7ee8"][i]); }
      K.g.strokeStyle = "rgba(60,70,60,.5)"; K.g.lineWidth = Math.max(0.5, 0.6 * K.Z); seg(K.g, K.P(0.83, 0.25, 9), K.P(0.83, 0.57, 15));
      K.sil.push([K.P(0.83, 0.6, 0), K.P(0.83, 0.22, 0), K.P(0.83, 0.22, 17), K.P(0.83, 0.6, 17)]);
      // The booth.
      box(K, A0, A1, B0, B1, 0, H, teal, null, true);
      ao(K, A0, A1, B0, B1, 0);
      face(K, qL(K, B1, A0 + 0.08, A1 - 0.08, 6, 12), night ? GLASS.warm : hx("#203038"), 1);
      if (night) afterLit(K, () => fillPts(K.g, qL(K, B1, A0 + 0.08, A1 - 0.08, 6, 12), css(GLASS.warm)));
      box(K, A0 + 0.06, A1 - 0.06, B1, B1 + 0.07, 5.2, 6.2, white);
      for (let i = 0; i < 3; i++) dot(K, K.P(A0 + 0.15 + i * 0.1, B1 + 0.03, 6.8), Math.max(0.6, 0.9 * K.Z), ["#e3a24a", "#f3efe4", "#b774e0"][i]);
      winR(K, A1, B0, B1, 0.25, 0.75, 6, 12, white, night ? GLASS.warm : GLASS.dark, false, night);
      // The fascia with its word, the roof, the awning.
      band(K, A0, A1, B0, B1, H - 3.5, H, white);
      wallText(K, "L", B1, (A0 + A1) / 2, H - 1.7, "HELP", 2.9, "#1f6b61");
      box(K, A0 - 0.03, A1 + 0.03, B0 - 0.03, B1 + 0.03, H, H + 1.4, tealD, hx("#2a8679"));
      for (let i = 0; i < 6; i++) {
        const a0 = A0 + 0.02 + i * (A1 - A0 - 0.04) / 6, a1 = a0 + (A1 - A0 - 0.04) / 6;
        face(K, [K.P(a0, B1, 13), K.P(a1, B1, 13), K.P(a1, B1 + 0.18, 10), K.P(a0, B1 + 0.18, 10)], i % 2 ? white : stripe, 1, true);
      }
      // The pole and its round "?" sign.
      const pb = K.P(0.48, 0.44, H + 1.4), sp = K.P(0.48, 0.44, POLE);
      K.g.strokeStyle = "#4a4d54"; K.g.lineWidth = Math.max(0.9, 1.3 * K.Z); seg(K.g, pb, sp);
      const R = 6.2 * K.Z;
      const sign = () => {
        if (night) { const gl = K.g.createRadialGradient(sp[0], sp[1], 0, sp[0], sp[1], R * 2.4); gl.addColorStop(0, "rgba(140,240,210,.45)"); gl.addColorStop(1, "rgba(140,240,210,0)"); K.g.fillStyle = gl; K.g.beginPath(); K.g.arc(sp[0], sp[1], R * 2.4, 0, Math.PI * 2); K.g.fill(); }
        dot(K, sp, R, "#1f6b61"); dot(K, sp, R * 0.82, night ? "#f4fff9" : "#eef0ec");
        K.g.font = "900 " + (R * 1.35).toFixed(1) + "px ui-sans-serif, system-ui, sans-serif"; K.g.textAlign = "center"; K.g.textBaseline = "middle";
        K.g.fillStyle = "#1f6b61"; K.g.fillText("?", sp[0], sp[1] + R * 0.06);
      };
      sign();
      if (night) K.after.push(sign);
      K.sil.push([[sp[0] - R, sp[1] - R], [sp[0] + R, sp[1] - R], [sp[0] + R, pb[1]], [sp[0] - R, pb[1]]]);
    });
  }
  /** A soft warm glow round a lamp, for sprites. */
  function glowDot(g, p, r) {
    const gl = g.createRadialGradient(p[0], p[1], 0, p[0], p[1], r);
    gl.addColorStop(0, "rgba(255,214,150,.55)"); gl.addColorStop(1, "rgba(255,214,150,0)");
    g.fillStyle = gl; g.beginPath(); g.arc(p[0], p[1], r, 0, Math.PI * 2); g.fill();
  }

  /* ------------------------------ time of day -------------------------- */
  // The city follows this computer's clock unless a time is pinned (v11.45).
  // One model, interpolated between keyframes, feeds everything the hour
  // changes: the sky and the sea, the darkness laid over the ground, the
  // buildings and the trees, the street lamps, which windows are lit, and the
  // views through the insides' windows. Caches are keyed on a coarse `key`, so
  // the slow drift of a real evening repaints them a few times an hour, not
  // every frame.
  const PIN_HOURS = { dawn: 6.4, day: 12.5, sunset: 18.1, night: 23 };
  let timeMode = "clock";
  const K3 = (a, b, c) => [hx(a), hx(b), hx(c)];
  const LKEYS = [
    { h: 0, sky: K3("#05080f", "#0c1328", "#1a2340"), sea: K3("#141c2c", "#0b121c", "#060a11"), tint: [6, 10, 30, 0.58], night: 1, sun: 0, stars: 1, cloud: K3("#1b1f33", "#2c3350", "#3a4262") },
    { h: 5, sky: K3("#05080f", "#0c1328", "#1a2340"), sea: K3("#141c2c", "#0b121c", "#060a11"), tint: [6, 10, 30, 0.58], night: 1, sun: 0, stars: 1, cloud: K3("#1b1f33", "#2c3350", "#3a4262") },
    { h: 6.3, sky: K3("#28305a", "#8a6b8c", "#f0b089"), sea: K3("#6a6078", "#2d3548", "#141c28"), tint: [70, 44, 70, 0.26], night: 0.55, sun: 0.15, stars: 0.2, cloud: K3("#6e5f80", "#a88597", "#f2b494") },
    { h: 8.2, sky: K3("#4d86c0", "#93bddc", "#dbe7ec"), sea: K3("#7497ad", "#40667f", "#233f52"), tint: [0, 0, 0, 0], night: 0, sun: 1, stars: 0, cloud: K3("#b9c3cf", "#e6ebf1", "#fbfcfd") },
    { h: 16.2, sky: K3("#4d86c0", "#93bddc", "#dbe7ec"), sea: K3("#7497ad", "#40667f", "#233f52"), tint: [0, 0, 0, 0], night: 0, sun: 1, stars: 0, cloud: K3("#b9c3cf", "#e6ebf1", "#fbfcfd") },
    { h: 18.1, sky: K3("#131a2e", "#3b3a5c", "#d99a6c"), sea: K3("#4c4a60", "#2a3a4e", "#0f1c28"), tint: [60, 30, 50, 0.1], night: 0.35, sun: 0.15, stars: 0.3, cloud: K3("#34304e", "#605478", "#ec966c") },
    { h: 19.4, sky: K3("#0b1126", "#222850", "#634a6c"), sea: K3("#2c3044", "#18222f", "#0b131c"), tint: [18, 20, 56, 0.4], night: 0.8, sun: 0, stars: 0.75, cloud: K3("#222640", "#383c5c", "#6a5070") },
    { h: 21, sky: K3("#05080f", "#0c1328", "#1a2340"), sea: K3("#141c2c", "#0b121c", "#060a11"), tint: [6, 10, 30, 0.58], night: 1, sun: 0, stars: 1, cloud: K3("#1b1f33", "#2c3350", "#3a4262") },
    { h: 24, sky: K3("#05080f", "#0c1328", "#1a2340"), sea: K3("#141c2c", "#0b121c", "#060a11"), tint: [6, 10, 30, 0.58], night: 1, sun: 0, stars: 1, cloud: K3("#1b1f33", "#2c3350", "#3a4262") },
  ];
  const lerp = (a, b, t) => a + (b - a) * t;
  function lightAt(h) {
    h = ((h % 24) + 24) % 24;
    let i = 0;
    while (i < LKEYS.length - 2 && LKEYS[i + 1].h <= h) i++;
    const A = LKEYS[i], B = LKEYS[i + 1], t = B.h > A.h ? (h - A.h) / (B.h - A.h) : 0;
    const mix3 = (p, q) => p.map((c, k) => mixc(c, q[k], t));
    return {
      h, sky: mix3(A.sky, B.sky), sea: mix3(A.sea, B.sea), cloud: mix3(A.cloud, B.cloud),
      tint: A.tint.map((v, k) => lerp(v, B.tint[k], t)),
      night: lerp(A.night, B.night, t), sun: lerp(A.sun, B.sun, t), stars: lerp(A.stars, B.stars, t),
    };
  }
  function hoursNow() {
    if (PIN_HOURS[timeMode] !== undefined) return PIN_HOURS[timeMode];
    const d = new Date();
    return d.getHours() + d.getMinutes() / 60;
  }
  let LIGHT = null;
  /** Recompute the light; true when the coarse key changed and caches must go. */
  function updateLight() {
    const L = lightAt(hoursNow()), tn = L.tint;
    L.key = [Math.round(tn[0] / 4), Math.round(tn[1] / 4), Math.round(tn[2] / 4), Math.round(tn[3] * 25), Math.round(L.night * 8)].join(",");
    L.lamps = Math.max(0, Math.min(1, (L.night - 0.25) / 0.45));
    const changed = !LIGHT || LIGHT.key !== L.key;
    LIGHT = L;
    return changed;
  }
  updateLight();
  const litNight = () => LIGHT.night >= 0.5;
  /** Where the sun and the moon are at an hour, for EVERY scene (v11.77). The
   *  city and each inside ask this one function, so a room's sky can never
   *  disagree with the street's: both bodies keep to the right, rise at the
   *  right and set nearer the middle, and both show at dawn and dusk. */
  function skyPhase(h) {
    return {
      sunUp: h > 5.6 && h < 18.6, moonUp: !(h > 6.4 && h < 17.6),
      sa: ((h - 6) / 12) * Math.PI, ma: ((((h - 18) % 24) + 24) % 24 / 12) * Math.PI,
    };
  }
  /** A soft round glow as ONE cached sprite per colour (v11.77), stretched to
   *  the radius asked for. It replaces a radial gradient built per lamp per
   *  frame: the same falloff, from `a` at the centre to nothing at `r`. */
  const GLOWS = new Map();
  function glowSprite(rgb) {
    let s = GLOWS.get(rgb);
    if (!s) {
      s = document.createElement("canvas"); s.width = s.height = 128;
      const g = s.getContext("2d"), gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
      gr.addColorStop(0, "rgba(" + rgb + ",1)"); gr.addColorStop(1, "rgba(" + rgb + ",0)");
      g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
      if (GLOWS.size > 40) GLOWS.clear();
      GLOWS.set(rgb, s);
    }
    return s;
  }
  function glowSpot(c, x, y, r, rgb, a) {
    if (!(a > 0) || !(r > 0)) return;
    const ga = c.globalAlpha; c.globalAlpha = ga * Math.min(1, a);
    c.drawImage(glowSprite(rgb), x - r, y - r, r * 2, r * 2);
    c.globalAlpha = ga;
  }
  /** Distant windows (a skyline through glass) come on at one hour everywhere. */
  const farLit = () => LIGHT.night > 0.3;
  const tintCss = () => { const t = LIGHT.tint; return "rgba(" + (t[0] | 0) + "," + (t[1] | 0) + "," + (t[2] | 0) + "," + t[3].toFixed(3) + ")"; };
  /** Lay the hour's darkness over whatever is already on `g`, keeping its
   *  transparency: `source-atop` touches only pixels that are there. */
  function darken(g, w, h) {
    if (LIGHT.tint[3] <= 0.004) return;
    g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = "source-atop";
    g.fillStyle = tintCss(); g.fillRect(0, 0, w, h); g.restore();
  }
  /** A colour as the hour shows it, for things drawn fresh every frame. */
  const TC = new Map();
  function tinted(hex) {
    const k = hex + "|" + LIGHT.key;
    let v = TC.get(k);
    if (!v) { if (TC.size > 400) TC.clear(); const t = LIGHT.tint; v = css(mixc(hx(hex), [t[0], t[1], t[2]], t[3])); TC.set(k, v); }
    return v;
  }

  /* ------------------------------ the map ------------------------------ */
  // One city: a ring road, avenues cutting the land into blocks, and a lake in
  // the south-east with a park around its shore. Derived from the grid, never
  // stored, so there is nothing to keep in step with the scene.
  let terrain = "";
  const tAt = (x, y) => (inGrid(x, y) ? terrain[y * grid.w + x] || "g" : "w");
  function cityLake() {
    const W = grid.w, H = grid.h;
    const roadX = new Set([0, Math.round(W * 0.25), Math.round(W * 0.5), W - 1]);
    const roadY = new Set([0, Math.round(H * 0.34), Math.round(H * 0.66), H - 1]);
    const cx = W * 0.76, cy = H * 0.62, rx = W * 0.14, ry = H * 0.2;
    let s = "";
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const inner = x > 0 && y > 0 && x < W - 1 && y < H - 1;
        const d = ((x + 0.5 - cx) / rx) ** 2 + ((y + 0.5 - cy) / ry) ** 2;
        if (inner && d <= 1) s += "w";
        else if (inner && d <= 1.6) s += "p";
        else if (roadX.has(x) || roadY.has(y)) s += "r";
        else s += "g";
      }
    }
    return s;
  }

  /* ------------------------------ the ground --------------------------- */
  const GC = {
    grass: "#56733f", grassHi: "#62804a", grassLo: "#4a6537", tuft: "#3f5a31", park: "#5b7d44",
    road: "#3e434b", patch: "#454a52", walk: "#8a867e", walkLine: "rgba(0,0,0,.14)", kerb: "#6a6660", mark: "#cfc8ad",
    water: "#2c6580", shallow: "#3a7890", sand: "#ae9c77", quayL: "#766e64", quayR: "#5d574f", copeL: "#999186", copeR: "#7d766c", cliff: "#5b5148", lip: "#3f5a31",
    flowers: ["#c8718f", "#d2b24c", "#dcd6ca"], sea: "#1c3244", foam: "rgba(206,222,228,.34)",
  };
  function gpoly(g, pts, fill) {
    g.beginPath(); g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
    g.closePath(); g.fillStyle = fill; g.fill();
  }
  /** A rectangle in a cell's (u, v) space, grown a hair so neighbours never
   *  show an antialiasing seam. */
  function cellPts(x, y, u0, u1, v0, v1, grow) {
    const pts = [[x + u0, y + v0], [x + u1, y + v0], [x + u1, y + v1], [x + u0, y + v1]].map(([a, b]) => [sx(a, b), sy(a, b)]);
    if (grow) {
      const cx = (pts[0][0] + pts[2][0]) / 2, cy = (pts[0][1] + pts[2][1]) / 2;
      for (const p of pts) { p[0] += Math.sign(Math.round(p[0] - cx)) * grow; p[1] += Math.sign(Math.round(p[1] - cy)) * grow * 0.5; }
    }
    return pts;
  }
  /** A road in the city, or the bridge's first span off the ring road. */
  const isRoad = (x, y) => tAt(x, y) === "r" || (x === -1 && y === bridgeRow());
  const roadCount = (x, y) => isRoad(x - 1, y) + isRoad(x + 1, y) + isRoad(x, y - 1) + isRoad(x, y + 1);
  const SW = 0.2;
  function tileRoad(g, x, y, rd = isRoad) {
    gpoly(g, cellPts(x, y, 0, 1, 0, 1, 0.8), GC.road);
    const n = [rd(x - 1, y), rd(x + 1, y), rd(x, y - 1), rd(x, y + 1)], Z = zoom;
    const rc = (xx, yy) => rd(xx - 1, yy) + rd(xx + 1, yy) + rd(xx, yy - 1) + rd(xx, yy + 1);
    // Wear: a patched square of newer asphalt, and now and then a manhole.
    if (hash(x, y, 120) < 0.3) { const u = 0.25 + hash(x, y, 121) * 0.3, v = 0.25 + hash(x, y, 122) * 0.3; gpoly(g, cellPts(x, y, u, u + 0.28, v, v + 0.22), GC.patch); }
    if (hash(x, y, 123) < 0.12) { g.fillStyle = "#2c3036"; g.beginPath(); g.ellipse(sx(x + 0.5, y + 0.5), sy(x + 0.5, y + 0.5), 4.2 * Z, 2.1 * Z, 0, 0, Math.PI * 2); g.fill(); }
    if (!n[0]) gpoly(g, cellPts(x, y, 0, SW, 0, 1, 0.4), GC.walk);
    if (!n[1]) gpoly(g, cellPts(x, y, 1 - SW, 1, 0, 1, 0.4), GC.walk);
    if (!n[2]) gpoly(g, cellPts(x, y, 0, 1, 0, SW, 0.4), GC.walk);
    if (!n[3]) gpoly(g, cellPts(x, y, 0, 1, 1 - SW, 1, 0.4), GC.walk);
    // Inner corners where two streets meet around a block.
    if (n[0] && n[2] && !rd(x - 1, y - 1)) gpoly(g, cellPts(x, y, 0, SW, 0, SW, 0.3), GC.walk);
    if (n[1] && n[2] && !rd(x + 1, y - 1)) gpoly(g, cellPts(x, y, 1 - SW, 1, 0, SW, 0.3), GC.walk);
    if (n[0] && n[3] && !rd(x - 1, y + 1)) gpoly(g, cellPts(x, y, 0, SW, 1 - SW, 1, 0.3), GC.walk);
    if (n[1] && n[3] && !rd(x + 1, y + 1)) gpoly(g, cellPts(x, y, 1 - SW, 1, 1 - SW, 1, 0.3), GC.walk);
    const line = (a0, b0, a1, b1) => seg(g, [sx(a0, b0), sy(a0, b0)], [sx(a1, b1), sy(a1, b1)]);
    // Paving joints across the sidewalks.
    g.strokeStyle = GC.walkLine; g.lineWidth = Math.max(0.6, 0.7 * Z);
    for (const t of [0.33, 0.66]) {
      if (!n[0] || !n[1]) { if (!n[0]) line(x, y + t, x + SW, y + t); if (!n[1]) line(x + 1 - SW, y + t, x + 1, y + t); }
      if (!n[2] || !n[3]) { if (!n[2]) line(x + t, y, x + t, y + SW); if (!n[3]) line(x + t, y + 1 - SW, x + t, y + 1); }
    }
    g.strokeStyle = GC.kerb; g.lineWidth = Math.max(1, 1.3 * Z);
    if (!n[0]) line(x + SW, y + (n[2] ? 0 : SW), x + SW, y + (n[3] ? 1 : 1 - SW));
    if (!n[1]) line(x + 1 - SW, y + (n[2] ? 0 : SW), x + 1 - SW, y + (n[3] ? 1 : 1 - SW));
    if (!n[2]) line(x + (n[0] ? 0 : SW), y + SW, x + (n[1] ? 1 : 1 - SW), y + SW);
    if (!n[3]) line(x + (n[0] ? 0 : SW), y + 1 - SW, x + (n[1] ? 1 : 1 - SW), y + 1 - SW);
    const along = n[0] && n[1] && !n[2] && !n[3], down = n[2] && n[3] && !n[0] && !n[1];
    if (!along && !down) return;
    const inter = (xx, yy) => rd(xx, yy) && rc(xx, yy) >= 3;
    const zebra = (lo, hi) => {
      const gap = (1 - 2 * SW) / 6;
      for (let k = 0; k < 6; k++) {
        const w0 = SW + k * gap + gap * 0.22, w1 = w0 + gap * 0.56;
        gpoly(g, along ? cellPts(x, y, lo, hi, w0, w1) : cellPts(x, y, w0, w1, lo, hi), GC.mark);
      }
    };
    g.strokeStyle = GC.mark; g.lineWidth = Math.max(1, 1.3 * Z);
    if (along) {
      if (inter(x + 1, y)) zebra(0.62, 0.9);
      else if (inter(x - 1, y)) zebra(0.1, 0.38);
      else line(x + 0.3, y + 0.5, x + 0.7, y + 0.5);
    } else {
      if (inter(x, y + 1)) zebra(0.62, 0.9);
      else if (inter(x, y - 1)) zebra(0.1, 0.38);
      else line(x + 0.5, y + 0.3, x + 0.5, y + 0.7);
    }
  }
  function tileWater(g, x, y) {
    gpoly(g, cellPts(x, y, 0, 1, 0, 1, 0.8), GC.water);
    const land = (xx, yy) => inGrid(xx, yy) && tAt(xx, yy) !== "w";
    const n = [land(x - 1, y), land(x + 1, y), land(x, y - 1), land(x, y + 1)];
    for (const [w, col] of [[0.24, GC.shallow], [0.09, GC.sand]]) {
      if (n[0]) gpoly(g, cellPts(x, y, 0, w, 0, 1, 0.3), col);
      if (n[1]) gpoly(g, cellPts(x, y, 1 - w, 1, 0, 1, 0.3), col);
      if (n[2]) gpoly(g, cellPts(x, y, 0, 1, 0, w, 0.3), col);
      if (n[3]) gpoly(g, cellPts(x, y, 0, 1, 1 - w, 1, 0.3), col);
    }
  }
  function tilePark(g, x, y) {
    gpoly(g, cellPts(x, y, 0, 1, 0, 1, 0.8), GC.park);
    for (let i = 0; i < 3; i++) {
      const u = 0.15 + hash(x, y, 50 + i) * 0.7, v = 0.15 + hash(x, y, 60 + i) * 0.7;
      g.fillStyle = GC.flowers[(hash(x, y, 70 + i) * 3) | 0];
      g.beginPath(); g.arc(sx(x + u, y + v), sy(x + u, y + v), Math.max(0.8, 1.1 * zoom), 0, Math.PI * 2); g.fill();
    }
  }
  /** Grass is never one flat green: a soft patch of lighter or darker turf in
   *  most cells, and a tuft here and there. */
  function tileGrass(g, x, y) {
    const Z = zoom, hv = hash(x, y, 80);
    if (hv < 0.55) {
      const u = 0.2 + hash(x, y, 83) * 0.6, v = 0.2 + hash(x, y, 84) * 0.6;
      g.fillStyle = hv < 0.28 ? GC.grassHi : GC.grassLo; g.globalAlpha = 0.55;
      g.beginPath(); g.ellipse(sx(x + u, y + v), sy(x + u, y + v), (14 + hash(x, y, 85) * 16) * Z, (6 + hash(x, y, 86) * 7) * Z, 0, 0, Math.PI * 2); g.fill();
      g.globalAlpha = 1;
    }
    if (hash(x, y, 87) > 0.2) return;
    const u = 0.2 + hash(x, y, 81) * 0.6, v = 0.2 + hash(x, y, 82) * 0.6, X = sx(x + u, y + v), Y = sy(x + u, y + v);
    g.strokeStyle = GC.tuft; g.lineWidth = Math.max(1, 1.1 * Z);
    seg(g, [X - 2 * Z, Y], [X - 3 * Z, Y - 4 * Z]); seg(g, [X, Y], [X, Y - 5 * Z]); seg(g, [X + 2 * Z, Y], [X + 3 * Z, Y - 4 * Z]);
  }
  /** Everything static on the ground, in screen space for the current camera,
   *  over a region `m` px larger than the viewport on every side. */
  function paintGround(g, W, H, m) {
    const Z = zoom, d = 20 * Z;
    const T = [sx(0, 0), sy(0, 0)], R = [sx(grid.w, 0), sy(grid.w, 0)], B = [sx(grid.w, grid.h), sy(grid.w, grid.h)], L = [sx(0, grid.h), sy(0, grid.h)];
    // The sea around the island: wave strokes anchored to the world, so they
    // pan with the map, and only below the horizon.
    const hzY = horizonY();
    g.strokeStyle = "rgba(170,196,214,.11)"; g.lineWidth = Math.max(1, 1.2 * Z);
    g.beginPath();
    for (let y = -34; y < grid.h + 34; y++) {
      for (let x = -34; x < grid.w + 34; x++) {
        if (x >= -1 && y >= -1 && x <= grid.w && y <= grid.h) continue;
        if (x < -STRAIT) continue;
        if (hash(x, y, 91) > 0.3) continue;
        const X = sx(x + 0.5, y + 0.5), Y = sy(x + 0.5, y + 0.5);
        if (X < -m || X > W + m || Y < -m || Y > H + m || Y < hzY + 6) continue;
        const len = (4 + hash(x, y, 92) * 8) * Z;
        g.moveTo(X - len, Y); g.lineTo(X + len, Y);
      }
    }
    g.stroke();
    paintMountains(g, W, m);
    const glow = paintMainland(g, W, H, m);
    // The beach lies behind the island, so it goes down before the island does.
    paintBackShore(g, glow);
    // Foam where the sea meets the island's foot.
    g.strokeStyle = GC.foam; g.lineWidth = Math.max(1.5, 3 * Z);
    g.beginPath(); g.moveTo(L[0] - 6 * Z, L[1] + d + 2 * Z); g.lineTo(B[0], B[1] + d + 4 * Z); g.lineTo(R[0] + 6 * Z, R[1] + d + 2 * Z); g.stroke();
    g.strokeStyle = "rgba(206,222,228,.14)"; g.lineWidth = Math.max(1, 1.4 * Z);
    g.beginPath(); g.moveTo(L[0] - 14 * Z, L[1] + d + 9 * Z); g.lineTo(B[0], B[1] + d + 13 * Z); g.lineTo(R[0] + 14 * Z, R[1] + d + 9 * Z); g.stroke();
    quayFace(g, L, B, grid.h, GC.quayL, GC.copeL);
    quayFace(g, B, R, grid.w, GC.quayR, GC.copeR);
    paintPort(g, glow);
    gpoly(g, [T, R, B, L], GC.grass);
    const mm = 70 * Z + m;
    for (let y = 0; y < grid.h; y++) {
      for (let x = 0; x < grid.w; x++) {
        const cx = sx(x + 0.5, y + 0.5), cy = sy(x + 0.5, y + 0.5);
        if (cx < -mm || cx > W + mm || cy < -mm || cy > H + mm) continue;
        const t = tAt(x, y);
        if (t === "r") tileRoad(g, x, y);
        else if (t === "w") tileWater(g, x, y);
        else if (t === "p") tilePark(g, x, y);
        else tileGrass(g, x, y);
      }
    }
    g.strokeStyle = GC.lip; g.lineWidth = Math.max(1.5, 2.5 * Z);
    g.beginPath(); g.moveTo(L[0], L[1]); g.lineTo(B[0], B[1]); g.lineTo(R[0], R[1]); g.stroke();
    darken(g, g.canvas.width, g.canvas.height);
    for (const fn of glow) fn();
    // Street lamps pool warm light on the pavement once it is dark enough.
    if (LIGHT.lamps > 0.02) {
      for (const dd of decor) {
        if (dd.kind !== "lamp") continue;
        const X = sx(dd.x, dd.y), Y = sy(dd.x, dd.y);
        if (X < -m || X > W + m || Y < -m || Y > H + m) continue;
        const gr = g.createRadialGradient(X, Y, 0, X, Y, 34 * Z);
        gr.addColorStop(0, "rgba(255,196,120," + (0.34 * LIGHT.lamps).toFixed(3) + ")"); gr.addColorStop(1, "rgba(255,196,120,0)");
        g.fillStyle = gr; g.beginPath(); g.ellipse(X, Y, 34 * Z, 17 * Z, 0, 0, Math.PI * 2); g.fill();
      }
    }
  }

  /* ------------------------------ state -------------------------------- */
  let host = null, canvas = null, ctx = null, raf = 0, reduced = false, visible = true, paused = false, sized = false;
  let model = { entities: [] };
  let layout = {}, cells = {}, occ = null, placeSig = "";
  const entIndex = new Map();
  let opts = {};
  let hover = null, drag = null, pan = null;
  const walkers = new Map();
  let mails = [];
  let lastMs = 0;
  const frameGap = 1000 / 30;
  const HIT = new Map();
  const SPR = new Map();
  let sprScale = "";
  const SMALL = new Map();
  let decor = [];
  let inside = null, lightMs = 0, slowTimer = 0;

  const footOf = (e) => FOOT[e.kind] || 2;
  /** The permanent buildings that are not folders (v12.85: the civic quarter beside City Hall and the Library). Placed
   *  after every folder, so adding one never moves a building of the operator's. */
  const CIVIC = new Set(["cityhall", "library", "museum", "university", "police", "court", "helpstand"]);
  /** Where the help stand starts: on the grass just inside the island where the bridge's avenue meets the ring road, on
   *  the near side of the avenue, the first thing a car off the bridge passes. Only a start: it is dragged and turned like
   *  any building, and a building of the operator's already standing there keeps its place. */
  const helpCell = () => ({ x: 1, y: bridgeRow() + 1 });
  function areaFree(x, y, s, self) {
    for (let dy = 0; dy < s; dy++) {
      for (let dx = 0; dx < s; dx++) {
        const cx = x + dx, cy = y + dy;
        if (!inGrid(cx, cy)) return false;
        const t = tAt(cx, cy); if (t === "r" || t === "w") return false;
        const o = occ[cy * grid.w + cx]; if (o && o !== self) return false;
      }
    }
    return true;
  }
  /** Air around a footprint: two clear cells from any building, three from a
   *  skyscraper (on either side), measured cell to cell. */
  const entKind = [];
  function ringFree(x, y, s, kind) {
    for (let cy = y - 3; cy < y + s + 3; cy++) {
      for (let cx = x - 3; cx < x + s + 3; cx++) {
        if (!inGrid(cx, cy)) continue;
        const o = occ[cy * grid.w + cx]; if (!o) continue;
        const dx = cx < x ? x - cx : cx > x + s - 1 ? cx - (x + s - 1) : 0;
        const dy = cy < y ? y - cy : cy > y + s - 1 ? cy - (y + s - 1) : 0;
        const need = (kind === "tower" || entKind[o] === "tower") ? 3 : 2;
        if (Math.max(dx, dy) <= need) return false;
      }
    }
    return true;
  }
  /** A street in front of the building (along its +a or +b side, a yard of
   *  one cell allowed): what makes a placement read as a town. */
  function frontage(x, y, s) {
    for (let i = 0; i < s; i++) {
      if (tAt(x + i, y + s) === "r" || tAt(x + i, y + s + 1) === "r" || tAt(x + s, y + i) === "r" || tAt(x + s + 1, y + i) === "r") return true;
    }
    return false;
  }
  function markOcc(x, y, s, v) { for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) if (inGrid(x + dx, y + dy)) occ[(y + dy) * grid.w + x + dx] = v; }
  const occupied = (x, y) => !!(occ && inGrid(x, y) && occ[y * grid.w + x]);
  /** Every building gets a spot: the stored one if it is still free, else the
   *  free spot nearest the middle of the map with air around it. Re-run only
   *  when the set of buildings or the layout changes, never on an ordinary
   *  status repaint. */
  function place(force) {
    const ents = model.entities.filter((e) => e.kind !== "walker");
    const sig = ents.map((e) => e.key + ":" + e.kind).join("|") + "#" + grid.w + "x" + grid.h;
    if (!force && sig === placeSig && occ) return;
    placeSig = sig;
    occ = new Uint16Array(grid.w * grid.h); cells = {}; entIndex.clear(); entKind.length = 0;
    // Skyscrapers first, then real buildings, the permanent civic buildings
    // (City Hall since v11.70, the civic quarter since v12.85) last: they
    // arrived after the operator's city did, and must not move a building of theirs.
    const rank = (e) => (e.kind === "tower" ? 9 : CIVIC.has(e.kind) ? 1 : footOf(e));
    const order = ents.slice().sort((a, b) => rank(b) - rank(a));
    order.forEach((e, i) => { entIndex.set(e.key, i + 1); entKind[i + 1] = e.kind; });
    for (const e of order) {
      const w = layout[e.key], s = footOf(e);
      if (w && areaFree(w.x, w.y, s, 0)) { cells[e.key] = { x: w.x, y: w.y }; markOcc(w.x, w.y, s, entIndex.get(e.key)); }
    }
    const mx = grid.w / 2, my = grid.h / 2, cand = [];
    for (let y = 1; y < grid.h - 1; y++) for (let x = 1; x < grid.w - 1; x++) cand.push([x, y, (x - mx) ** 2 + ((y - my) * 1.4) ** 2]);
    cand.sort((p, q) => p[2] - q[2]);
    for (const e of order) {
      if (cells[e.key]) continue;
      const s = footOf(e);
      // v12.85: the help stand, never placed by the operator, starts at the bridge's end when that cell is free.
      if (e.kind === "helpstand") { const hc = helpCell(); if (areaFree(hc.x, hc.y, 1, 0)) { cells[e.key] = hc; markOcc(hc.x, hc.y, 1, entIndex.get(e.key)); continue; } }
      // Best spot: near the middle, on a street, and not hidden behind a
      // skyscraper (a tall tower covers whatever stands up and to its left).
      const towers = order.filter((t) => t.kind === "tower" && cells[t.key]).map((t) => cells[t.key]);
      let f = null, best = Infinity;
      for (const [x, y, dist] of cand) {
        if (dist > best) break;
        if (!areaFree(x, y, s, 0) || !ringFree(x, y, s, e.kind)) continue;
        let score = dist + (frontage(x, y, s) ? 0 : 40);
        for (const t of towers) if (x + y + s <= t.x + t.y + 3 && Math.abs((x - y) - (t.x - t.y)) < 5) score += 90;
        if (score < best) { best = score; f = { x, y }; }
      }
      if (!f) for (const [x, y] of cand) if (areaFree(x, y, s, 0)) { f = { x, y }; break; }
      cells[e.key] = f || { x: 1, y: 1 };
      markOcc(cells[e.key].x, cells[e.key].y, s, entIndex.get(e.key));
    }
    computeDecor();
  }
  function nearBuilding(x, y) {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (occupied(x + dx, y + dy)) return true;
    return false;
  }
  /** Street furniture and planting, from the map and the buildings: lamps at
   *  the kerb, cars parked along straight streets, trees on grass and in the
   *  park, bushes along the pavement, benches in the park. */
  function computeDecor() {
    decor = [];
    for (let y = 0; y < grid.h; y++) {
      for (let x = 0; x < grid.w; x++) {
        const t = tAt(x, y), h = hash(x, y, 31);
        if (t === "r") {
          const n = [isRoad(x - 1, y), isRoad(x + 1, y), isRoad(x, y - 1), isRoad(x, y + 1)];
          if ((x * 3 + y * 5) % 9 === 0) {
            for (const [dx, dy] of [[0, -1], [-1, 0], [1, 0], [0, 1]]) {
              const nb = tAt(x + dx, y + dy);
              if (nb !== "r" && nb !== "w") { decor.push({ kind: "lamp", x: x + 0.5 + dx * 0.4, y: y + 0.5 + dy * 0.4 }); break; }
            }
            continue;
          }
          const along = n[0] && n[1] && !(n[2] && n[3]), down = n[2] && n[3] && !(n[0] && n[1]);
          const nearInter = roadCount(x - 1, y) >= 3 || roadCount(x + 1, y) >= 3 || roadCount(x, y - 1) >= 3 || roadCount(x, y + 1) >= 3;
          if (!nearInter && (along || down) && hash(x, y, 140) < 0.26) {
            const side = along ? (!n[2] ? 0 : 1) : (!n[0] ? 0 : 1), col = (hash(x, y, 141) * 6) | 0;
            decor.push({ kind: "car", x: x + 0.5, y: y + 0.5, cx: x, cy: y, dir: along ? "a" : "b", side, col });
          }
          continue;
        }
        if (t === "w" || occupied(x, y) || nearBuilding(x, y)) continue;
        if ((t === "p" && h < 0.4) || (t === "g" && h < 0.08)) { decor.push({ kind: "tree", x: x + 0.5, y: y + 0.5, k: (hash(x, y, 32) * 4) | 0 }); continue; }
        if (t === "p" && h > 0.93) { decor.push({ kind: "bench", x: x + 0.5, y: y + 0.5 }); continue; }
        if (t === "g" && h > 0.86 && roadCount(x, y) > 0) decor.push({ kind: "bush", x: x + 0.5, y: y + 0.5, k: (hash(x, y, 33) * 3) | 0 });
      }
    }
  }

  /* ------------------------------ walkers ------------------------------ */
  function nextRoad(w) {
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dy]) => tAt(w.tx + dx, w.ty + dy) === "r");
    const fwd = dirs.filter(([dx, dy]) => !(dx === -w.ldx && dy === -w.ldy));
    const all = fwd.length ? fwd : dirs;
    if (!all.length) return;
    w.seed = (Math.imul(w.seed, 1103515245) + 12345) & 0x7fffffff;
    const pick = all[w.seed % all.length];
    w.x = w.tx; w.y = w.ty; w.tx += pick[0]; w.ty += pick[1]; w.ldx = pick[0]; w.ldy = pick[1]; w.t = 0;
  }
  function syncWalkers() {
    const roads = [];
    for (let y = 0; y < grid.h; y++) for (let x = 0; x < grid.w; x++) if (tAt(x, y) === "r") roads.push({ x, y });
    const mx = grid.w / 2, my = grid.h / 2;
    roads.sort((p, q) => ((p.x - mx) ** 2 + (p.y - my) ** 2) - ((q.x - mx) ** 2 + (q.y - my) ** 2));
    const seen = new Set();
    let i = 0;
    for (const e of model.entities) {
      if (e.kind !== "walker") continue;
      seen.add(e.key);
      const w = walkers.get(e.key);
      if ((!w || tAt(w.tx, w.ty) !== "r") && roads.length) {
        const c = roads[(i * 7) % Math.min(roads.length, 40)];
        walkers.set(e.key, { x: c.x, y: c.y, tx: c.x, ty: c.y, t: 1, ldx: 0, ldy: 0, seed: 7 + i * 131, speed: 0.35 + (i % 3) * 0.08 });
      }
      i++;
    }
    for (const k of [...walkers.keys()]) if (!seen.has(k)) walkers.delete(k);
  }

  /* ------------------------------ drawing ------------------------------ */
  function resize() {
    if (!canvas || !host) return;
    const dpr = DPR(), w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    // A window that grows or shrinks keeps the same spot in the middle.
    if (sized) { cam.x += (w - (parseFloat(canvas.style.width) || w)) / 2; cam.y += (h - (parseFloat(canvas.style.height) || h)) / 2; }
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    canvas.style.width = w + "px"; canvas.style.height = h + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    gKey = ""; sized = true;
    const mz = minZoom();
    if (zoom < mz) { zoom = mz; if (opts.onZoom) opts.onZoom(zoomPct()); }
    clampCam();
  }
  function centre() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    cam.x = Math.round(w / 2 - (grid.w / 2 - grid.h / 2) * 32 * zoom);
    cam.y = Math.round(h / 2 - (grid.w / 2 + grid.h / 2) * 16 * zoom + 150 * zoom);
    clampCam();
  }
  /** The most of the world the view ever shows (v11.47), in px at zoom 1 from
   *  the island's top corner: the operator's chosen frame, with the mountain
   *  and the mainland on the left, the open sea and the sun on the right, the
   *  sky above the horizon and the port and its mole below. The view zooms out
   *  only until that frame fills the window, and pans only inside it. */
  const VIEW = () => ({ x0: -32 * grid.h - 1536, x1: 32 * grid.w + 1104, y0: -735, y1: 16 * (grid.w + grid.h) + 470 });
  /** The zoom at which the frame just fills the window. */
  function minZoom() {
    const W = canvas ? canvas.clientWidth : 0, H = canvas ? canvas.clientHeight : 0, v = VIEW();
    if (!W || !H) return ZMIN;
    return Math.min(ZMAX, Math.max(ZMIN, Math.ceil(Math.max(W / (v.x1 - v.x0), H / (v.y1 - v.y0)) * 1000) / 1000));
  }
  /** Keep the window inside the frame. On an axis where the window is
   *  already larger than the frame, centre the frame instead. */
  function clampCam() {
    if (!canvas) return;
    const W = canvas.clientWidth, H = canvas.clientHeight, v = VIEW(), Z = zoom;
    if (!W || !H) return;
    const fit = (c, lo, hi) => (lo > hi ? (lo + hi) / 2 : Math.max(lo, Math.min(hi, c)));
    cam.x = Math.round(fit(cam.x, W - v.x1 * Z, -v.x0 * Z));
    cam.y = Math.round(fit(cam.y, H - v.y1 * Z, -v.y0 * Z));
  }
  function diamond(x, y, s, fill, edge) {
    ctx.beginPath();
    ctx.moveTo(sx(x, y), sy(x, y)); ctx.lineTo(sx(x + s, y), sy(x + s, y)); ctx.lineTo(sx(x + s, y + s), sy(x + s, y + s)); ctx.lineTo(sx(x, y + s), sy(x, y + s)); ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (edge) { ctx.strokeStyle = edge; ctx.lineWidth = 1.5; ctx.stroke(); }
  }
  /** The horizon sits a fixed distance behind the island's back corner, in
   *  world terms: everything in the sky is above it, the sea below it, and
   *  the island's top corner is below it at every zoom and pan. */
  const horizonY = () => sy(0, 0) - 72 * zoom;
  const hzX = () => sx(0, 0);
  /** A dusk cloud: a heap of puffs with a flat base, shadowed on top and lit
   *  warm from below by the low sun. */
  const PUFFS = [[-1.5, 0.2, 0.62], [-0.75, -0.2, 0.9], [0.15, -0.42, 1.05], [1.05, -0.12, 0.85], [1.8, 0.18, 0.58], [0.3, 0.12, 0.9], [-0.2, 0.25, 0.7]];
  function cloud(x, y, r, k) {
    const flip = k % 2 ? -1 : 1, puffs = (dy) => { ctx.beginPath(); for (const [px, py, pr] of PUFFS) { const cx = x + px * r * flip, cy = y + (py + dy) * r; ctx.moveTo(cx + pr * r, cy); ctx.arc(cx, cy, pr * r, 0, Math.PI * 2); } };
    ctx.save(); ctx.beginPath(); ctx.rect(x - 4 * r, y - 3 * r, 8 * r, 3.55 * r); ctx.clip();
    const cc = LIGHT.cloud;
    ctx.fillStyle = "rgba(" + (cc[0][0] | 0) + "," + (cc[0][1] | 0) + "," + (cc[0][2] | 0) + ",.85)"; puffs(0); ctx.fill();
    ctx.fillStyle = "rgba(" + (cc[1][0] | 0) + "," + (cc[1][1] | 0) + "," + (cc[1][2] | 0) + ",.6)"; puffs(-0.14); ctx.fill();
    ctx.restore();
    ctx.save(); ctx.beginPath(); ctx.rect(x - 4 * r, y + 0.12 * r, 8 * r, 0.43 * r); ctx.clip();
    ctx.fillStyle = "rgba(" + (LIGHT.cloud[2][0] | 0) + "," + (LIGHT.cloud[2][1] | 0) + "," + (LIGHT.cloud[2][2] | 0) + ",.5)"; puffs(0.02); ctx.fill();
    ctx.restore();
  }
  /** The sky and the sea. The sun, the clouds and the stars are placed
   *  relative to the island and kept wholly above the horizon, so none of
   *  them can pass under the map (the v11.43 sky was screen-fixed and slid
   *  beneath it). */
  function backdrop(now) {
    const W = canvas.clientWidth, H = canvas.clientHeight, Z = zoom, hz = horizonY(), X0 = hzX(), sec = now / 1000, Lt = LIGHT;
    // The sun and the moon keep to the open sea on the right, away from the
    // mountains: each rises at the right and sets nearer the middle.
    const { sa, ma, sunUp, moonUp } = skyPhase(Lt.h);
    const sunX = X0 + (SKY_RIGHT + Math.cos(sa) * SKY_ARC) * Z, sunY = hz - (18 + Math.max(0, Math.sin(sa)) * 330) * Z;
    const moonX = X0 + (SKY_RIGHT + Math.cos(ma) * SKY_ARC) * Z, moonY = hz - (24 + Math.max(0, Math.sin(ma)) * 300) * Z;
    if (hz > 0) {
      const g = ctx.createLinearGradient(0, hz - Math.max(420, hz), 0, hz);
      g.addColorStop(0, css(Lt.sky[0])); g.addColorStop(0.6, css(Lt.sky[1])); g.addColorStop(1, css(Lt.sky[2]));
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, hz);
      ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, hz - 2); ctx.clip();
      if (Lt.stars > 0.02) {
        for (let i = 0; i < 90; i++) {
          const x = X0 + (hash(i, 3, 200) - 0.5) * 3600 * Z, y = hz - (140 + hash(i, 4, 201) * 900) * Z;
          if (x < 0 || x > W || y < 0) continue;
          const tw = reduced ? 0.7 : 0.45 + 0.4 * Math.sin(sec * (0.6 + hash(i, 5, 202)) + i);
          ctx.fillStyle = "rgba(230,232,255," + (tw * (0.35 + hash(i, 6, 203) * 0.5) * Lt.stars).toFixed(3) + ")";
          ctx.fillRect(Math.round(x), Math.round(y), hash(i, 7, 204) < 0.15 ? 2 : 1, 1);
        }
      }
      if (sunUp) {
        const warm = Lt.sun < 0.6, sr = 30 * Z;
        glowSpot(ctx, sunX, sunY, 200 * Z, warm ? "255,196,130" : "255,250,225", warm ? 0.55 : 0.5);
        ctx.fillStyle = warm ? "#ffd29a" : "#fffbe8"; ctx.beginPath(); ctx.arc(sunX, sunY, sr, 0, Math.PI * 2); ctx.fill();
      }
      if (moonUp) {
        glowSpot(ctx, moonX, moonY, 90 * Z, "220,228,255", 0.3 * Lt.night);
        ctx.fillStyle = "rgba(238,236,222," + (0.35 + 0.65 * Lt.night).toFixed(3) + ")"; ctx.beginPath(); ctx.arc(moonX, moonY, 17 * Z, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = css(Lt.sky[1]); ctx.beginPath(); ctx.arc(moonX + 7 * Z, moonY - 4 * Z, 15 * Z, 0, Math.PI * 2); ctx.fill();
      }
      // Clouds drift along a band that never reaches the horizon.
      const span = 3400 * Z;
      for (let i = 0; i < 9; i++) {
        const r = (13 + (i % 3) * 6) * Z;
        const drift = reduced ? 0 : sec * (4 + i * 1.3) * Z;
        const x = X0 - span / 2 + ((((i * 613) % 3400) * Z + drift) % span);
        const y = hz - (58 + ((i * 53) % 150)) * Z;
        if (x < -r * 3 || x > W + r * 3) continue;
        cloud(x, y, r, i);
      }
      ctx.restore();
    }
    const top = Math.max(0, hz);
    if (top < H) {
      const sg = ctx.createLinearGradient(0, top, 0, H);
      sg.addColorStop(0, css(Lt.sea[0])); sg.addColorStop(0.08, css(Lt.sea[1])); sg.addColorStop(1, css(Lt.sea[2]));
      ctx.fillStyle = sg; ctx.fillRect(0, top, W, H - top);
      if (hz > 0) {
        ctx.fillStyle = "rgba(255,220,180," + (0.08 + 0.2 * (1 - Lt.night)).toFixed(3) + ")"; ctx.fillRect(0, hz - 1, W, 2);
        // The sun's (or the moon's) path on the water.
        const px = sunUp ? sunX : moonUp ? moonX : null, pc = sunUp ? (Lt.sun < 0.6 ? "255,200,140" : "255,250,230") : "220,228,255";
        if (px !== null) {
          for (let k = 0; k < 16; k++) {
            const y = hz + (5 + k * k * 0.9) * Z, wd = (10 + k * 3.5) * Z * (0.6 + 0.4 * Math.sin((reduced ? 0 : sec * 2.2) + k * 1.7));
            ctx.fillStyle = "rgba(" + pc + "," + ((0.42 - k * 0.024) * (sunUp ? 1 : 0.6)).toFixed(3) + ")";
            ctx.fillRect(Math.round(px - wd / 2), Math.round(y), Math.round(wd), Math.max(1, Math.round(1.4 * Z)));
          }
        }
      }
    }
  }
  /** The ground cache covers the viewport plus a margin; a pan inside the
   *  margin is a blit at an offset, and only leaving it repaints. */
  const OVER = 320;
  let gCache = null, gKey = "", gAx = 0, gAy = 0;
  function groundBlit() {
    const W = canvas.clientWidth, H = canvas.clientHeight, dpr = DPR();
    const base = [zoom, W, H, dpr, grid.w, grid.h, decor.length, LIGHT.key].join(",");
    const fresh = gKey === base && Math.abs(cam.x - gAx) <= OVER - 4 && Math.abs(cam.y - gAy) <= OVER - 4;
    if (!gCache) gCache = document.createElement("canvas");
    if (!fresh) {
      const cw = Math.ceil((W + OVER * 2) * dpr), ch = Math.ceil((H + OVER * 2) * dpr);
      if (gCache.width !== cw || gCache.height !== ch) { gCache.width = cw; gCache.height = ch; }
      const g = gCache.getContext("2d");
      g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, cw, ch);
      g.setTransform(dpr, 0, 0, dpr, OVER * dpr, OVER * dpr); g.lineCap = "round";
      paintGround(g, W, H, OVER);
      gAx = cam.x; gAy = cam.y; gKey = base;
    }
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(gCache, Math.round((cam.x - gAx - OVER) * dpr), Math.round((cam.y - gAy - OVER) * dpr));
    ctx.restore();
  }
  // The cells that carry a ripple, found once per map rather than by walking
  // the whole grid every frame (v11.77). The map is derived, never painted.
  let rippleCells = [], rippleFor = null;
  function ripples(now) {
    if (reduced) return;
    const W = canvas.clientWidth, H = canvas.clientHeight, Z = zoom;
    if (rippleFor !== terrain) {
      rippleCells = [];
      for (let y = 0; y < grid.h; y++) for (let x = 0; x < grid.w; x++) {
        if (tAt(x, y) !== "w") continue;
        const h = hash(x, y, 44); if (h <= 0.45) rippleCells.push([x, y, h]);
      }
      rippleFor = terrain;
    }
    ctx.strokeStyle = "rgba(210,226,236,.34)"; ctx.lineWidth = Math.max(1, 1.2 * Z); ctx.lineCap = "round";
    ctx.beginPath();
    for (const [x, y, h] of rippleCells) {
      const ph = (now / 4000 + h * 7) % 1, a = x + 0.3 + ph * 0.4, b = y + 0.35 + h * 0.6;
      const X = sx(a, b), Y = sy(a, b);
      if (X < -20 || X > W + 20 || Y < -20 || Y > H + 20) continue;
      const len = 5 * Z * Math.sin(ph * Math.PI);
      ctx.moveTo(X - len, Y); ctx.lineTo(X + len, Y);
    }
    ctx.stroke();
  }
  /** Long evening shadows, cast away from the low sun on the left. */
  const SHADOW_H = { house: 58, factory: 54, tower: 560, cityhall: 90, library: 66, museum: 80, university: 96, police: 60, court: 66, helpstand: 18 };
  function shadows() {
    ctx.fillStyle = "rgba(8,14,20," + (0.1 + 0.22 * LIGHT.sun).toFixed(3) + ")";
    for (const e of model.entities) {
      if (e.kind === "walker") continue;
      const c = cells[e.key]; if (!c) continue;
      const s = footOf(e), d = Math.min(3.6, (SHADOW_H[e.kind] || 40) / 150 + 0.3);
      const a0 = c.x + 0.3, a1 = c.x + s - 0.2 + d, b0 = c.y + 0.3, b1 = c.y + s - 0.3;
      ctx.beginPath(); ctx.moveTo(sx(a0, b0), sy(a0, b0)); ctx.lineTo(sx(a1, b0 + 0.15), sy(a1, b0 + 0.15)); ctx.lineTo(sx(a1, b1), sy(a1, b1)); ctx.lineTo(sx(a0, b1), sy(a0, b1)); ctx.closePath(); ctx.fill();
    }
  }
  /** A name chip; with a face, the Prop's avatar rides at its left. */
  function label(x, y, text, color, size, bg, face) {
    ctx.font = "600 " + Math.max(9, Math.round((size || 10) * Math.min(1.35, Math.max(0.9, zoom)))) + "px ui-monospace, Consolas, monospace";
    const tw = ctx.measureText(text).width, fw = face ? 14 : 0, w = tw + 10 + fw;
    if (bg) { ctx.fillStyle = bg; ctx.fillRect(Math.round(x - w / 2), Math.round(y - 12), Math.round(w), 16); }
    if (face) faceChip(ctx, Math.round(x - w / 2) + 4, Math.round(y - 9), 1.1, face);
    ctx.fillStyle = color || C.text; ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
    ctx.fillText(text, Math.round(x + fw / 2), Math.round(y));
  }
  function spriteFor(e, phase) {
    const scale = zoom + "@" + DPR();
    if (scale !== sprScale) { SPR.clear(); SMALL.clear(); sprScale = scale; }
    const lv = e.kind === "tower" ? (e.levels || []).map((l) => l.state).join(",") : "";
    const animated = (e.state === "working" && (e.kind === "house" || e.kind === "factory")) || (e.kind === "tower" && /working|lit/.test(lv));
    const ph = animated ? phase : 0;
    const turned = isTurned(e.key);
    const key = e.kind + "|" + (e.key || "") + "|" + (e.ink || "") + "|" + (e.state || "") + "|" + (e.label || "") + "|" + lv + "|" + ph + "|" + LIGHT.key + (turned ? "|turned" : "");
    let spr = SPR.get(key);
    if (!spr) {
      // v12.75 (review P7): sized to the city, and only the oldest goes. Cleared whole at 80, a city of more buildings than that
      // (or of 40 working ones, each with two frames) emptied it every frame and painted every sprite again, 30 times a second.
      const cap = Math.max(80, 2 * model.entities.length + 8);
      while (SPR.size >= cap) SPR.delete(SPR.keys().next().value);
      mirrorBuild = turned;
      try {
        spr = e.kind === "house" ? genHouse(e, ph)
          : e.kind === "factory" ? genFactory(e, ph)
          : e.kind === "tower" ? genTower(e, ph)
          : e.kind === "cityhall" ? genCityHall(e)
          : e.kind === "library" ? genLibrary(e)
          : e.kind === "museum" ? genMuseum()
          : e.kind === "university" ? genUniversity(e)
          : e.kind === "police" ? genPolice(e)
          : e.kind === "court" ? genCourt(e)
          : genHelpStand();
      } finally { mirrorBuild = false; }
      SPR.set(key, spr);
    }
    return spr;
  }
  /** Whether the operator turned this building (v11.95). The layout is the one
   *  place it is kept, beside where the building stands. */
  function isTurned(key) { const w = layout[key]; return !!(w && w.r === 1); }
  function drawBuilding(e, now) {
    const c = cells[e.key]; if (!c) return;
    const s = footOf(e), sec = now / 1000, Z = zoom;
    const spr = spriteFor(e, reduced ? 0 : Math.floor(now / 520) & 1);
    const dx = Math.round(sx(c.x, c.y) - spr.ox), dy = Math.round(sy(c.x, c.y) - spr.oy);
    const topY = dy + spr.top, cxs = sx(c.x + s / 2, c.y + s / 2), footY = sy(c.x + s, c.y + s);
    HIT.set(e.key, { spr, dx, dy, x0: dx, y0: topY - 20, x1: dx + spr.w, y1: dy + spr.h, cx: cxs, cy: footY, top: topY, depth: c.x + c.y + s });
    if (dx > canvas.clientWidth || dy > canvas.clientHeight || dx + spr.w < 0 || dy + spr.h < 0) return;
    if (hover === e.key || (drag && drag.key === e.key)) diamond(c.x, c.y, s, "rgba(255,255,255,.18)", "rgba(255,255,255,.9)");
    const at = (p) => [dx + p[0], dy + p[1]];
    ctx.drawImage(spr.cv, dx, dy, spr.w, spr.h);
    if (e.kind === "house") {
      if (!reduced && spr.anchors.chimney) {
        const [zx, zy] = at(spr.anchors.chimney);
        if (e.state === "asleep") {
          ctx.font = "700 " + Math.max(10, Math.round(13 * Z)) + "px ui-monospace, monospace"; ctx.textAlign = "center"; ctx.fillStyle = "#b9c4f2";
          for (let i = 0; i < 3; i++) {
            const ph = (sec * 0.45 + i * 0.33) % 1;
            ctx.globalAlpha = 1 - ph; ctx.fillText("z", zx + (8 + i * 7) * Z, zy - (6 + ph * 26) * Z);
          }
          ctx.globalAlpha = 1;
        } else {
          for (let i = 0; i < 3; i++) {
            const ph = (sec * 0.22 + i * 0.33) % 1;
            ctx.fillStyle = "rgba(170,170,180," + ((1 - ph) * (0.45 - 0.25 * LIGHT.night)).toFixed(3) + ")";
            ctx.beginPath(); ctx.arc(zx + ph * 10 * Z, zy - (3 + ph * 22) * Z, (2.5 + ph * 5) * Z, 0, Math.PI * 2); ctx.fill();
          }
        }
      }
      if (e.state === "halted") {
        const [hxs, hys] = at(spr.anchors.door);
        ctx.fillStyle = ((sec * 2) | 0) & 1 ? C.red : "#6e2626";
        ctx.beginPath(); ctx.arc(hxs, hys, 3.5 * Z, 0, Math.PI * 2); ctx.fill();
      }
      if (e.partner) {
        const [mx, my] = at(spr.anchors.mailbox);
        ctx.strokeStyle = "#4a3020"; ctx.lineWidth = Math.max(1, 1.6 * Z); seg(ctx, [mx, my], [mx, my - 10 * Z]);
        ctx.fillStyle = "#35609f"; ctx.fillRect(mx - 4 * Z, my - 16 * Z, 8 * Z, 6 * Z);
        ctx.fillStyle = C.red; ctx.fillRect(mx + 3 * Z, my - 19 * Z, 1.5 * Z, 5 * Z);
      }
    }
    if (e.kind === "factory" && e.state === "working" && !reduced) {
      for (const a of spr.anchors.smoke) {
        const [smx, smy] = at(a);
        for (let i = 0; i < 5; i++) {
          const ph = (sec * 0.28 + i * 0.2) % 1;
          ctx.fillStyle = "rgba(196,196,204," + ((1 - ph) * (0.75 - 0.45 * LIGHT.night)).toFixed(3) + ")";
          ctx.beginPath(); ctx.arc(smx + (ph * 18 + (i & 1) * 3) * Z, smy - (4 + ph * 48) * Z, (4 + ph * 11) * Z, 0, Math.PI * 2); ctx.fill();
        }
      }
    }
    if (e.kind === "tower") {
      const [bxs, bys] = at(spr.anchors.beacon);
      if (reduced || ((sec * 1.5) | 0) & 1) {
        glowSpot(ctx, bxs, bys, 9 * Z, "255,80,80", 0.7);
        ctx.fillStyle = C.red; ctx.beginPath(); ctx.arc(bxs, bys, Math.max(1.5, 2.5 * Z), 0, Math.PI * 2); ctx.fill();
      }
      if (e.state === "lit") {
        const a = 0.14 + 0.1 * Math.sin(sec * 5);
        ctx.fillStyle = "rgba(240,189,74," + a.toFixed(3) + ")";
        ctx.beginPath(); ctx.ellipse(cxs, (topY + footY) / 2, spr.w / 2 + 10, (footY - topY) / 2 + 14, 0, 0, Math.PI * 2); ctx.fill();
      }
    }
    // City Hall flies PROMPIT's flag over the dome, waving unless motion is
    // reduced. Drawn live, not in the sprite, so it moves.
    if (e.kind === "cityhall" && spr.anchors.flag) {
      const [fx, fy] = at(spr.anchors.flag), fw = 15 * Z, fh = 9 * Z, n = 6;
      const wv = (i) => (reduced ? 0 : Math.sin(sec * 4 - i * 0.9) * 1.6 * Z * (i / n));
      ctx.beginPath(); ctx.moveTo(fx, fy);
      for (let i = 1; i <= n; i++) ctx.lineTo(fx + (i / n) * fw, fy + wv(i));
      for (let i = n; i >= 0; i--) ctx.lineTo(fx + (i / n) * fw, fy + fh + wv(i));
      ctx.closePath(); ctx.fillStyle = tinted("#1fe86a"); ctx.fill();
      ctx.strokeStyle = "rgba(10,20,14,.45)"; ctx.lineWidth = Math.max(0.6, 0.8 * Z); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    label(cxs, topY - 8, e.label, C.text, 10, "rgba(12,14,24,.74)", e.kind === "house" ? e.face : null);
  }
  /** Small things drawn once per zoom: trees, bushes, benches and cars. */
  function small(key, w, h, draw) {
    const k = key + "@" + zoom + "@" + DPR() + "@" + LIGHT.key;
    let t = SMALL.get(k);
    if (t) return t;
    const Z = zoom, dpr = DPR(), W = Math.ceil(w * Z) + 6, H = Math.ceil(h * Z) + 6;
    const cv = document.createElement("canvas"); cv.width = Math.ceil(W * dpr); cv.height = Math.ceil(H * dpr);
    const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.lineJoin = "round";
    const ax = W / 2, ay = H - 3;
    draw(g, Z, ax, ay);
    darken(g, cv.width, cv.height);
    if (SMALL.size > 120) SMALL.clear();
    t = { cv, w: W, h: H, ax, ay };
    SMALL.set(k, t);
    return t;
  }
  const TREE_COL = [["#2f5a36", "#44723f", "#6a9350"], ["#2c5132", "#3f6a3b", "#5d8549"], ["#27472e", "#35603a", "#4d7a45"], ["#6b4a28", "#8f6431", "#b5843f"]];
  function treeSprite(k) { return small("tree" + k, 32, 56, (g, Z, cx, base) => treeShape(g, Z, cx, base, k)); }
  /** One tree, standing on (cx, base): the city caches it as a sprite, the
   *  mainland paints it straight into the ground. */
  function treeShape(g, Z, cx, base, k) {
    g.fillStyle = "#4f3826"; g.fillRect(cx - 1.7 * Z, base - 12 * Z, 3.4 * Z, 12 * Z);
    const col = TREE_COL[k % TREE_COL.length];
    if (k === 2) {
      for (const [yT, wid, hei] of [[base - 50 * Z, 8, 20], [base - 40 * Z, 10, 22], [base - 30 * Z, 12, 22]]) {
        g.fillStyle = col[1]; g.beginPath(); g.moveTo(cx, yT); g.lineTo(cx - wid * Z, yT + hei * Z); g.lineTo(cx, yT + hei * Z); g.closePath(); g.fill();
        g.fillStyle = col[0]; g.beginPath(); g.moveTo(cx, yT); g.lineTo(cx + wid * Z, yT + hei * Z); g.lineTo(cx, yT + hei * Z); g.closePath(); g.fill();
      }
    } else {
      const r = (k === 0 ? 12 : 10) * Z, cy = base - 12 * Z - r * 0.85;
      g.fillStyle = col[0]; g.beginPath(); g.arc(cx + r * 0.1, cy, r, 0, Math.PI * 2); g.fill();
      g.fillStyle = col[1]; g.beginPath(); g.arc(cx - r * 0.2, cy - r * 0.18, r * 0.8, 0, Math.PI * 2); g.fill();
      g.fillStyle = col[2]; g.beginPath(); g.arc(cx - r * 0.42, cy - r * 0.44, r * 0.34, 0, Math.PI * 2); g.fill();
      g.fillStyle = "rgba(0,0,0,.12)"; g.beginPath(); g.arc(cx + r * 0.35, cy + r * 0.3, r * 0.5, 0, Math.PI * 2); g.fill();
    }
  }
  function bushSprite(k) {
    return small("bush" + k, 26, 16, (g, Z, cx, base) => {
      const col = k === 1 ? ["#34563a", "#4a7547"] : ["#2f5236", "#44703f"];
      for (const [ox, oy, r] of [[-6, -5, 5.5], [5, -5, 5], [0, -8, 6]]) { g.fillStyle = col[0]; g.beginPath(); g.arc(cx + ox * Z, base + oy * Z, r * Z, 0, Math.PI * 2); g.fill(); }
      for (const [ox, oy, r] of [[-7, -7, 3], [1, -10, 3.5]]) { g.fillStyle = col[1]; g.beginPath(); g.arc(cx + ox * Z, base + oy * Z, r * Z, 0, Math.PI * 2); g.fill(); }
      if (k === 2) { g.fillStyle = "#c8718f"; for (const [ox, oy] of [[-4, -9], [3, -6], [6, -9]]) g.fillRect(cx + ox * Z, base + oy * Z, 1.6 * Z, 1.6 * Z); }
    });
  }
  const CAR_COL = ["#7c2c2c", "#2d4a66", "#bdb7a9", "#34373c", "#62704f", "#95763a"];
  /** A parked car, drawn in the tile it stands in. dir "a" runs along a; the
   *  side picks the kerb it is parked against. */
  function carSprite(dir, side, col) {
    const key = "car" + dir + side + col + "@" + zoom + "@" + DPR() + "@" + LIGHT.key;
    let t = SMALL.get(key);
    if (t) return t;
    const body = hx(CAR_COL[col % CAR_COL.length]), glassC = hx("#1f2a36"), tyre = hx("#18181b");
    const spr = makeSprite(1, 16, (K) => {
      const v0 = side === 0 ? SW + 0.04 : 1 - SW - 0.3, v1 = v0 + 0.26;
      const aa = [0.22, 0.78], bb = [v0, v1];
      const B = (a0, a1, b0, b1, z0, z1, c, tc) => dir === "a" ? box(K, a0, a1, b0, b1, z0, z1, c, tc) : box(K, b0, b1, a0, a1, z0, z1, c, tc);
      B(aa[0] + 0.04, aa[0] + 0.12, bb[0] - 0.01, bb[1] + 0.01, 0, 3, tyre);
      B(aa[1] - 0.12, aa[1] - 0.04, bb[0] - 0.01, bb[1] + 0.01, 0, 3, tyre);
      B(aa[0], aa[1], bb[0], bb[1], 1.6, 6.5, body);
      B(aa[0] + 0.14, aa[1] - 0.16, bb[0] + 0.03, bb[1] - 0.03, 6.5, 10.5, glassC, body);
    });
    t = { cv: spr.cv, w: spr.w, h: spr.h, ox: spr.ox, oy: spr.oy };
    if (SMALL.size > 120) SMALL.clear();
    SMALL.set(key, t);
    return t;
  }
  function drawDecor(d) {
    const Z = zoom, X = sx(d.x, d.y), Y = sy(d.x, d.y);
    if (X < -60 * Z || X > canvas.clientWidth + 60 * Z || Y < -10 || Y > canvas.clientHeight + 70 * Z) return;
    if (d.kind === "tree") {
      const t = treeSprite(d.k);
      ctx.fillStyle = "rgba(8,14,20,.26)"; ctx.beginPath(); ctx.ellipse(X + 9 * Z, Y + 1 * Z, 13 * Z, 4 * Z, 0, 0, Math.PI * 2); ctx.fill();
      ctx.drawImage(t.cv, Math.round(X - t.ax), Math.round(Y - t.ay), t.w, t.h);
    } else if (d.kind === "bush") {
      const t = bushSprite(d.k);
      ctx.drawImage(t.cv, Math.round(X - t.ax), Math.round(Y - t.ay), t.w, t.h);
    } else if (d.kind === "bench") {
      ctx.fillStyle = "#3a3026"; ctx.fillRect(Math.round(X - 6 * Z), Math.round(Y - 4 * Z), Math.round(1.4 * Z) || 1, Math.round(4 * Z));
      ctx.fillRect(Math.round(X + 5 * Z), Math.round(Y - 4 * Z), Math.round(1.4 * Z) || 1, Math.round(4 * Z));
      ctx.fillStyle = "#6b4c33"; ctx.fillRect(Math.round(X - 8 * Z), Math.round(Y - 6 * Z), Math.round(16 * Z), Math.round(2.4 * Z) || 1);
      ctx.fillRect(Math.round(X - 8 * Z), Math.round(Y - 11 * Z), Math.round(16 * Z), Math.round(2 * Z) || 1);
    } else if (d.kind === "car") {
      const t = carSprite(d.dir, d.side, d.col);
      ctx.drawImage(t.cv, Math.round(sx(d.cx, d.cy) - t.ox), Math.round(sy(d.cx, d.cy) - t.oy), t.w, t.h);
    } else {
      ctx.strokeStyle = tinted("#35383f"); ctx.lineWidth = Math.max(1, 1.6 * Z); ctx.lineCap = "round";
      seg(ctx, [X, Y], [X, Y - 24 * Z]);
      seg(ctx, [X, Y - 24 * Z], [X + 4 * Z, Y - 25 * Z]);
      if (LIGHT.lamps > 0.02) {
        glowSpot(ctx, X + 4.5 * Z, Y - 23 * Z, 12 * Z, "255,210,140", 0.6 * LIGHT.lamps);
      }
      ctx.fillStyle = LIGHT.lamps > 0.3 ? "#ffe2a8" : tinted("#9aa0a8"); ctx.fillRect(X + 2.5 * Z, Y - 25 * Z, 4 * Z, 3 * Z);
    }
  }
  function walkerPos(w) {
    const t = Math.min(1, w.t), gx = w.x + (w.tx - w.x) * t + 0.5, gy = w.y + (w.ty - w.y) * t + 0.5;
    return { x: sx(gx, gy), y: sy(gx, gy), depth: gx + gy };
  }
  function drawPerson(X, Y, ink, step, cap) {
    const Z = zoom * 1.1, g = ctx;
    g.fillStyle = "rgba(8,14,20,.3)"; g.beginPath(); g.ellipse(X + 2 * Z, Y, 5 * Z, 1.8 * Z, 0, 0, Math.PI * 2); g.fill();
    const sw = Math.sin(step) * 2 * Z;
    g.strokeStyle = tinted(C.pants); g.lineWidth = Math.max(1, 1.9 * Z); g.lineCap = "round";
    g.beginPath(); g.moveTo(X - 1.2 * Z, Y - 7 * Z); g.lineTo(X - 1.2 * Z + sw, Y - 0.6 * Z); g.moveTo(X + 1.2 * Z, Y - 7 * Z); g.lineTo(X + 1.2 * Z - sw, Y - 0.6 * Z); g.stroke();
    g.fillStyle = tinted(ink); g.beginPath();
    if (g.roundRect) g.roundRect(X - 3.3 * Z, Y - 15.8 * Z, 6.6 * Z, 9.4 * Z, 2.2 * Z); else g.rect(X - 3.3 * Z, Y - 15.8 * Z, 6.6 * Z, 9.4 * Z);
    g.fill();
    g.fillStyle = tinted(C.skins[0]); g.beginPath(); g.arc(X, Y - 18.8 * Z, 3.2 * Z, 0, Math.PI * 2); g.fill();
    g.fillStyle = tinted(cap ? "#2d5596" : C.hairs[0]); g.beginPath(); g.arc(X, Y - 19.3 * Z, 3.3 * Z, Math.PI, 0); g.fill();
  }
  function drawWalker(e, now, dt) {
    const w = walkers.get(e.key); if (!w) return;
    if (!reduced) { w.t += (w.speed * dt) / 1000; if (w.t >= 1) nextRoad(w); }
    const p = walkerPos(w), Z = zoom;
    if (e.face) {
      const f = e.face, t = small("wf" + f.id + f.ink, 24, 26, (g, Z2, cx, base) => drawFace(g, cx, base, 2.1 * Z2, f, {}));
      const bob = reduced ? 0 : Math.abs(Math.sin(now / 160)) * 1.4 * Z;
      ctx.fillStyle = "rgba(8,14,20,.3)"; ctx.beginPath(); ctx.ellipse(p.x + 2 * Z, p.y, 7 * Z, 2.2 * Z, 0, 0, Math.PI * 2); ctx.fill();
      ctx.drawImage(t.cv, Math.round(p.x - t.ax), Math.round(p.y - t.ay - bob), t.w, t.h);
    } else drawPerson(p.x, p.y, inkOf(e), reduced ? 0 : now / 140, false);
    if (e.state === "working") { ctx.fillStyle = "#4fb4e0"; ctx.beginPath(); ctx.arc(p.x + 5 * Z, p.y - 24 * Z, 2.4 * Z, 0, Math.PI * 2); ctx.fill(); }
    label(p.x, p.y - 26 * Z, e.label, C.text, 9, "rgba(12,14,24,.74)");
    HIT.set(e.key, { x0: p.x - 7 * Z, y0: p.y - 38 * Z, x1: p.x + 7 * Z, y1: p.y + 3, cx: p.x, cy: p.y, top: p.y - 24 * Z, depth: p.depth });
    if (hover === e.key) { ctx.strokeStyle = "rgba(255,255,255,.9)"; ctx.lineWidth = 1.5; ctx.strokeRect(Math.round(p.x - 7 * Z) + 0.5, Math.round(p.y - 24 * Z) + 0.5, 14 * Z, 26 * Z); }
  }
  function drawMails(now) {
    mails = mails.filter((m) => now - m.t0 < 4400);
    for (const m of mails) {
      const a = HIT.get(m.from), b = HIT.get(m.to); if (!a || !b) continue;
      const ph = Math.min(1, (now - m.t0) / 4000), X = a.cx + (b.cx - a.cx) * ph, Y = a.cy + (b.cy - a.cy) * ph, Z = zoom;
      drawPerson(X, Y, "#3a6bb8", reduced ? 0 : now / 110, true);
      ctx.fillStyle = C.mail; ctx.fillRect(Math.round(X + 3 * Z), Math.round(Y - 13 * Z), 6 * Z, 4 * Z);
      label(X, Y - 26 * Z, "PROMPIT · handoff", C.text, 9, "rgba(12,14,24,.74)");
    }
  }
  /** The evening grade over the finished city: a vignette that darkens the
   *  edges, and warm light washing in from the sun's side. */
  // Painted once per size and hour and laid on with one blit (v11.77): the two
  // gradients it holds were rasterised over the whole canvas every frame.
  let gradeCv = null, gradeKey = "";
  function grade() {
    const W = canvas.clientWidth, H = canvas.clientHeight, dpr = DPR();
    const key = [W, H, dpr, LIGHT.key, Math.round(LIGHT.sun * 20)].join(",");
    if (key !== gradeKey) {
      if (!gradeCv) gradeCv = document.createElement("canvas");
      gradeCv.width = Math.ceil(W * dpr); gradeCv.height = Math.ceil(H * dpr);
      const g = gradeCv.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const v = g.createRadialGradient(W / 2, H * 0.55, Math.min(W, H) * 0.3, W / 2, H * 0.55, Math.max(W, H) * 0.78);
      v.addColorStop(0, "rgba(6,6,18,0)"); v.addColorStop(1, "rgba(6,6,18," + (0.24 + 0.24 * LIGHT.night).toFixed(3) + ")");
      g.fillStyle = v; g.fillRect(0, 0, W, H);
      const warmth = Math.max(0, 1 - Math.abs(LIGHT.sun - 0.15) / 0.5) * (1 - LIGHT.night * 0.6);
      if (warmth > 0.02) {
        const wash = g.createLinearGradient(0, 0, W, 0), side = 1;
        wash.addColorStop(side, "rgba(255,150,90," + (0.08 * warmth).toFixed(3) + ")"); wash.addColorStop(0.5, "rgba(255,150,90,0)");
        g.fillStyle = wash; g.fillRect(0, 0, W, H);
      }
      gradeKey = key;
    }
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(gradeCv, 0, 0); ctx.restore();
  }
  function kindWord(e) { return { house: "prop", factory: "pump", tower: "cloud", walker: "pep", cityhall: "settings", library: "shared libraries", museum: "credits", university: "skills", police: "deploy", court: "project rules", helpstand: "guide" }[e.kind] || e.kind; }
  function stateWord(e) {
    if (e.kind === "cityhall") return "the settings office";
    if (e.kind === "museum") return "acknowledgements and licences";
    if (e.kind === "university") { const n = (e.skills || []).length; return n + " skill" + (n === 1 ? "" : "s"); }
    if (e.kind === "police") return "running safely while you are away";
    if (e.kind === "court") return "the rules of " + (e.folder || "the open folder");
    if (e.kind === "helpstand") return "start here, questions and fixes";
    if (e.kind === "library") { const n = (e.books || []).length, w = e.waiting || 0; return n + " sealed" + (w ? " · " + w + " waiting for a seal" : ""); }
    if (e.kind === "tower") { const n = (e.levels || []).length; return n + " folder" + (n === 1 ? "" : "s") + (e.state === "lit" ? " · needs you" : ""); }
    return { asleep: "asleep", working: "working", halted: "held by .prompit_halt", idle: "idle", lit: "needs you" }[e.state] || e.state;
  }
  function tooltip() {
    const key = hover; if (!key || drag || pan) return;
    const e = model.entities.find((z) => z.key === key), h = HIT.get(key); if (!e || !h) return;
    const lines = [e.label + " · " + kindWord(e), stateWord(e)];
    // v12.55: a house wears its Prop's name, so the folder it works in is said here.
    if (e.kind === "house" && e.folder) lines.push("folder: " + (e.folder.length > 52 ? e.folder.slice(0, 49) + "…" : e.folder));
    if (e.note) lines.push(e.note.length > 60 ? e.note.slice(0, 57) + "…" : e.note);
    lines.push("click to go inside");
    ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
    const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 16;
    const x = Math.min(canvas.clientWidth - w - 6, Math.max(6, h.cx - w / 2)), y = Math.max(6, h.top - 48 - lines.length * 14);
    ctx.fillStyle = "rgba(12,14,24,.9)"; ctx.fillRect(x, y, w, lines.length * 14 + 8);
    ctx.strokeStyle = "rgba(255,255,255,.22)"; ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y + 0.5, w - 1, lines.length * 14 + 7);
    ctx.textAlign = "left"; ctx.textBaseline = "top";
    lines.forEach((l, i) => { ctx.fillStyle = i === 0 ? C.text : C.textD; ctx.fillText(l, x + 8, y + 5 + i * 14); });
  }
  function drawCity(now, dt) {
    HIT.clear();
    backdrop(now);
    groundBlit();
    ripples(now);
    shadows();
    drawBridge(now);
    drawShore(now);
    const items = [];
    for (const e of model.entities) {
      if (e.kind === "walker") { const w = walkers.get(e.key); if (w) items.push({ depth: walkerPos(w).depth, draw: () => drawWalker(e, now, dt) }); }
      else { const c = cells[e.key]; if (c) items.push({ depth: c.x + c.y + footOf(e), draw: () => drawBuilding(e, now) }); }
    }
    for (const d of decor) items.push({ depth: d.x + d.y + 0.4, draw: () => drawDecor(d) });
    for (const it of portItems(now)) items.push(it);
    items.sort((a, b) => a.depth - b.depth);
    for (const it of items) it.draw();
    drawMails(now);
    if (drag && drag.moved && drag.cell) {
      const e = model.entities.find((z) => z.key === drag.key), s = e ? footOf(e) : 2;
      diamond(drag.cell.x, drag.cell.y, s, areaFree(drag.cell.x, drag.cell.y, s, entIndex.get(drag.key)) ? "rgba(31,232,106,.35)" : "rgba(244,100,109,.4)", "#fff");
    }
    grade();
    tooltip();
  }
  const cityOn = () => !!(ctx && !paused && canvas && canvas.clientWidth);
  function frame(now) {
    raf = 0;
    if (!ctx && !inside) return;
    const dt = lastMs ? Math.min(100, now - lastMs) : 16;
    if (!reduced && lastMs && now - lastMs < frameGap - 1) { raf = requestAnimationFrame(frame); return; }
    lastMs = now;
    if (now - lightMs > 2000) { lightMs = now; if (updateLight()) { SPR.clear(); SMALL.clear(); gKey = ""; } }
    if (cityOn()) drawCity(now, dt);
    if (inside) inside.draw(now);
    if (!reduced && visible && (cityOn() || inside)) raf = requestAnimationFrame(frame);
    // Reduced motion draws one frame at a time; the hour still moves, so a
    // still city is redrawn once a minute.
    if (reduced && !slowTimer) slowTimer = setTimeout(() => { slowTimer = 0; lightMs = 0; kick(); }, 60000);
  }
  function kick() { if (!raf && visible && (ctx || inside)) raf = requestAnimationFrame(frame); }

  /* ------------------------------ input -------------------------------- */
  function hitAt(px, py) {
    let best = null, bestDepth = -1;
    for (const [key, h] of HIT) {
      if (px < h.x0 || px > h.x1 || py < h.y0 || py > h.y1) continue;
      if (h.spr) {
        const lx = px - h.dx, ly = py - h.dy;
        const onSign = py < h.top && Math.abs(px - h.cx) < 60;
        if (!onSign && !h.spr.sil.some((poly) => inPoly(lx, ly, poly))) continue;
      }
      if (h.depth > bestDepth) { best = key; bestDepth = h.depth; }
    }
    return best;
  }
  function onMove(ev) {
    const r = canvas.getBoundingClientRect(), px = ev.clientX - r.left, py = ev.clientY - r.top;
    if (pan) { cam.x = pan.cx + (px - pan.sx); cam.y = pan.cy + (py - pan.sy); clampCam(); kick(); return; }
    if (drag) {
      if (Math.abs(px - drag.sx) > 4 || Math.abs(py - drag.sy) > 4) drag.moved = true;
      if (drag.moved) {
        const e = model.entities.find((z) => z.key === drag.key), s = e ? footOf(e) : 2, c = cellOf(px, py);
        drag.cell = { x: c.x - Math.floor(s / 2), y: c.y - Math.floor(s / 2) };
      }
      canvas.style.cursor = "grabbing"; kick(); return;
    }
    hover = hitAt(px, py);
    canvas.style.cursor = hover ? "pointer" : "grab";
    kick();
  }
  function onDown(ev) {
    if (ev.button !== 0) return;
    const r = canvas.getBoundingClientRect(), px = ev.clientX - r.left, py = ev.clientY - r.top;
    const key = hitAt(px, py);
    if (!key) { pan = { sx: px, sy: py, cx: cam.x, cy: cam.y }; canvas.style.cursor = "grabbing"; ev.preventDefault(); return; }
    const e = model.entities.find((z) => z.key === key); if (!e) return;
    drag = { key, sx: px, sy: py, moved: false, cell: null, walker: e.kind === "walker" };
    ev.preventDefault();
  }
  function onUp() {
    if (pan) { pan = null; if (canvas) canvas.style.cursor = "grab"; return; }
    if (!drag) return;
    const d = drag; drag = null; if (canvas) canvas.style.cursor = hover ? "pointer" : "grab";
    if (!d.moved) { const e = model.entities.find((z) => z.key === d.key); if (e && opts.onPick) opts.onPick(e); }
    else if (!d.walker && d.cell) {
      const e = model.entities.find((z) => z.key === d.key), s = e ? footOf(e) : 2;
      if (areaFree(d.cell.x, d.cell.y, s, entIndex.get(d.key))) {
        // A move keeps the way the building faces (v11.95).
        layout[d.key] = isTurned(d.key) ? { x: d.cell.x, y: d.cell.y, r: 1 } : { x: d.cell.x, y: d.cell.y };
        place(true);
        if (opts.onLayout) opts.onLayout(Object.assign({}, layout));
      }
    }
    kick();
  }
  function onLeave() { hover = null; if (drag && !drag.moved) drag = null; kick(); }
  /** A right-click on a building hands it to the page, which offers to turn
   *  it (v11.95). Anywhere else the browser keeps its own menu. A walker is
   *  not a building and has no facing. */
  function onMenu(ev) {
    if (!canvas || !opts.onMenu) return;
    const r = canvas.getBoundingClientRect();
    const key = hitAt(ev.clientX - r.left, ev.clientY - r.top); if (!key) return;
    const e = model.entities.find((z) => z.key === key); if (!e || e.kind === "walker") return;
    ev.preventDefault();
    drag = null;
    opts.onMenu(e, ev.clientX, ev.clientY);
  }
  const zoomPct = () => Math.round((zoom / ZHOME) * 100);
  /** The world point under the cursor stays put while the scale changes. */
  function zoomTo(nz, px, py) {
    nz = Math.max(minZoom(), Math.min(ZMAX, Math.round(nz * 100) / 100));
    if (nz === zoom || !canvas) return;
    if (px === undefined) { px = canvas.clientWidth / 2; py = canvas.clientHeight / 2; }
    const wx = (px - cam.x) / zoom, wy = (py - cam.y) / zoom;
    zoom = nz; cam.x = Math.round(px - wx * zoom); cam.y = Math.round(py - wy * zoom);
    clampCam();
    if (opts.onZoom) opts.onZoom(zoomPct());
    kick();
  }
  function onWheel(ev) {
    ev.preventDefault();
    const r = canvas.getBoundingClientRect();
    zoomTo(zoom * (ev.deltaY < 0 ? 1.12 : 1 / 1.12), ev.clientX - r.left, ev.clientY - r.top);
  }
  function onVisibility() { visible = document.visibilityState !== "hidden"; if (visible) { lastMs = 0; kick(); Music.wake(); } else Music.sleep(); }

  /* ------------------------------ the scenery -------------------------- */
  // The city is not a slab in open sea (v11.46). Across a strait on its
  // back-left stands a mainland: a coast road and a few houses, green hills,
  // and one mountain on the horizon. An orange suspension bridge carries an
  // avenue out of the ring road and over the strait. The open sea, the sun and
  // the moon stay on the right. All of it is a stand-in: nothing here can be
  // clicked and nothing is stored. The land and the mountains are painted into
  // the ground cache with the rest of the ground; the bridge and its traffic
  // are drawn every frame, under the city's own buildings.
  const STRAIT = 9;                                   // tiles of water between the city and the mainland
  const bridgeRow = () => Math.round(grid.h * 0.34);  // the avenue the bridge carries (a road row of cityLake)
  const HZ_AB = -4.5;                                 // horizonY() as a + b: 72 px behind the top corner, 16 px a tile
  const SKY_RIGHT = 1000, SKY_ARC = 520;              // the sun's and the moon's arcs, over the sea on the right
  const P3 = (a, b, z) => [sx(a, b), sy(a, b) - z * zoom];
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  /** A colour hazed toward the horizon's own colour at this hour. */
  const haze = (hex, t) => css(mixc(hx(hex), LIGHT.sky[2], t));
  /** A box in world space: the +b face (the lit left wall), the +a face (the
   *  right wall) and, when given, the top. The back faces never show. */
  function isoBox(g, a0, a1, b0, b1, z0, z1, left, right, top) {
    gpoly(g, [P3(a0, b1, z0), P3(a1, b1, z0), P3(a1, b1, z1), P3(a0, b1, z1)], left);
    gpoly(g, [P3(a1, b0, z0), P3(a1, b1, z0), P3(a1, b1, z1), P3(a1, b0, z1)], right);
    if (top) gpoly(g, [P3(a0, b0, z1), P3(a1, b0, z1), P3(a1, b1, z1), P3(a0, b1, z1)], top);
  }
  /** One side of the island: a stone quay with a coping on top, courses of
   *  blocks with staggered joints, and the stone darkened at the waterline. */
  function quayFace(g, p, q, n, fill, cope) {
    const Z = zoom, d = 20 * Z, c = 3.2 * Z;
    const at = (t, o) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t + o];
    gpoly(g, [p, q, at(1, d), at(0, d)], fill);
    gpoly(g, [p, q, at(1, c), at(0, c)], cope);
    const rows = [c, c + (d - c) * 0.36, c + (d - c) * 0.68, d];
    g.strokeStyle = "rgba(0,0,0,.2)"; g.lineWidth = Math.max(0.8, 0.9 * Z);
    g.beginPath();
    for (let k = 0; k < rows.length - 1; k++) {
      if (k > 0) { const u = at(0, rows[k]), v = at(1, rows[k]); g.moveTo(u[0], u[1]); g.lineTo(v[0], v[1]); }
      for (let i = 0; i < n; i++) {
        const t = (i + (k % 2) * 0.5) / n;
        if (t <= 0 || t >= 1) continue;
        const u = at(t, rows[k]), v = at(t, rows[k + 1]);
        g.moveTo(u[0], u[1]); g.lineTo(v[0], v[1]);
      }
    }
    g.stroke();
    gpoly(g, [at(0, d * 0.8), at(1, d * 0.8), at(1, d), at(0, d)], "rgba(10,20,30,.3)");
  }

  /* The mountains stand on the horizon on the left, placed like the sun: in px
   * at zoom 1 from the island's top corner. The far range first, then the
   * mountain and its shoulder, then the green hills of the headland. Each peak
   * is three flat facets, lit from the left like the buildings. */
  const RANGE = [
    { x: -5000, h: 90, wl: 520, wr: 480, sk: 20, layer: 0 },
    { x: -4300, h: 120, wl: 460, wr: 520, sk: -30, layer: 0 },
    { x: -3650, h: 100, wl: 480, wr: 440, sk: 10, layer: 0 },
    { x: -3100, h: 135, wl: 440, wr: 470, sk: -20, layer: 0 },
    { x: -2650, h: 110, wl: 420, wr: 400, sk: 30, layer: 0 },
    { x: -2200, h: 160, wl: 380, wr: 430, sk: -40, layer: 0 },
    { x: -1720, h: 140, wl: 400, wr: 360, sk: 20, layer: 0 },
    { x: -760, h: 150, wl: 420, wr: 330, sk: -20, layer: 0 },
    { x: -1560, h: 215, wl: 380, wr: 280, sk: 30, layer: 1 },
    { x: -1180, h: 330, wl: 560, wr: 520, sk: -60, layer: 1, snow: true },
    { x: -2380, h: 90, wl: 380, wr: 340, sk: 0, layer: 2 },
    { x: -1920, h: 110, wl: 420, wr: 380, sk: 10, layer: 2 },
    { x: -880, h: 130, wl: 330, wr: 300, sk: 20, layer: 2 },
    { x: -610, h: 88, wl: 250, wr: 200, sk: -10, layer: 2 },
  ];
  const RANGE_COL = [
    { lit: "#8591a6", mid: "#7a869c", shade: "#6c7891", haze: 0.5 },
    { lit: "#827e70", mid: "#767266", shade: "#5c5a51", low: "#5a6f47", lowS: "#44553a", haze: 0.22 },
    { lit: "#5c7848", mid: "#52703f", shade: "#445b35", tree: "#30482b", haze: 0.08 },
  ];
  function paintMountains(g, W, m) {
    const Z = zoom, hz = horizonY(), X0 = sx(0, 0), base = hz + 3 * Z;
    if (hz < -m - 360 * Z || hz > g.canvas.height) return;
    const X = (v) => X0 + v * Z;
    const lerpP = (A, B, t) => [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t];
    const clipTri = (pts) => { g.beginPath(); g.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]); g.closePath(); g.clip(); };
    for (const p of RANGE) {
      const x0 = X(p.x - p.wl), x1 = X(p.x + p.wr);
      if (x1 < -m || x0 > W + m) continue;
      const col = RANGE_COL[p.layer], ht = p.h * Z;
      const apex = [X(p.x), hz - ht], Lb = [x0, base], Rb = [x1, base], Mb = [X(p.x + p.sk), base], Qb = [X(p.x - p.wl * 0.42), base];
      gpoly(g, [apex, Lb, Qb], haze(col.lit, col.haze));
      gpoly(g, [apex, Qb, Mb], haze(col.mid, col.haze));
      gpoly(g, [apex, Mb, Rb], haze(col.shade, col.haze));
      if (col.low) {
        // Forest on the lower slopes, a ragged treeline, rock above it.
        const ty = hz - ht * 0.42;
        const forest = (fill) => {
          g.beginPath(); g.moveTo(x0, base);
          for (let i = 0, x = x0; x <= x1; i++, x += 6 * Z) g.lineTo(x, ty + Math.sin((x - X0) * 0.013 / Z) * 9 * Z + (i % 2 ? 0 : -5 * Z));
          g.lineTo(x1, base); g.closePath(); g.fillStyle = fill; g.fill();
        };
        g.save(); clipTri([apex, Lb, Mb]); forest(haze(col.low, col.haze)); g.restore();
        g.save(); clipTri([apex, Mb, Rb]); forest(haze(col.lowS, col.haze)); g.restore();
      }
      if (p.snow) {
        const sL = lerpP(apex, Lb, 0.2), sM = lerpP(apex, Mb, 0.27), sR = lerpP(apex, Rb, 0.18);
        const d1 = lerpP(sL, sM, 0.45), d2 = lerpP(sM, sR, 0.5);
        d1[1] += 9 * Z; d2[1] += 7 * Z;
        gpoly(g, [apex, sL, d1, sM], haze("#e6eaee", col.haze));
        gpoly(g, [apex, sM, d2, sR], haze("#b9c1cc", col.haze));
      }
      if (col.tree) {
        g.fillStyle = haze(col.tree, col.haze);
        const n = Math.round((p.wl + p.wr) / 14);
        g.beginPath();
        for (let i = 0; i < n; i++) {
          const x = x0 + (x1 - x0) * hash(i, p.x, 311);
          const top = x <= apex[0] ? ((x - x0) / (apex[0] - x0)) * ht : ((x1 - x) / (x1 - apex[0])) * ht;
          const y = base - Math.pow(hash(i, p.x, 312), 0.8) * top * 0.82 + 2 * Z;
          g.moveTo(x, y - 8 * Z); g.lineTo(x - 3.2 * Z, y); g.lineTo(x + 3.2 * Z, y); g.closePath();
        }
        g.fill();
      }
    }
  }

  /** A small house on the mainland: walls, a pyramid roof with eaves,
   *  windows that light up after dark. */
  const MH_WALL = ["#d8cdb8", "#b7c3c9", "#c79a7e", "#d6c08e", "#b1b89c"], MH_ROOF = ["#8a4a38", "#4f5b66", "#6d4b3b", "#3f6a64"];
  function mainlandHouse(g, a, b, k, glow) {
    const wall = MH_WALL[k % MH_WALL.length], roof = MH_ROOF[(k >> 3) % MH_ROOF.length], hgt = 15 + (k % 3) * 6;
    const a0 = a + 0.2, a1 = a + 0.8, b0 = b + 0.2, b1 = b + 0.8, e = 0.07;
    gpoly(g, [P3(a0, b1, 0), P3(a1 + 0.4, b1, 0), P3(a1 + 0.4, b0 + 0.12, 0), P3(a1, b0, 0)], "rgba(8,14,20,.22)");
    isoBox(g, a0, a1, b0, b1, 0, hgt, wall, mixHex(wall, "#20242c", 0.26));
    const z0 = hgt * 0.38, z1 = hgt * 0.7;
    const wins = [
      [P3(a0 + 0.1, b1, z0), P3(a0 + 0.22, b1, z0), P3(a0 + 0.22, b1, z1), P3(a0 + 0.1, b1, z1)],
      [P3(a0 + 0.38, b1, z0), P3(a0 + 0.5, b1, z0), P3(a0 + 0.5, b1, z1), P3(a0 + 0.38, b1, z1)],
      [P3(a1, b0 + 0.24, z0), P3(a1, b0 + 0.36, z0), P3(a1, b0 + 0.36, z1), P3(a1, b0 + 0.24, z1)],
    ];
    for (const w of wins) gpoly(g, w, "#2b3440");
    if (hash(k, 7, 330) < 0.7) glow.push(() => { if (LIGHT.lamps > 0.3) for (const w of wins) gpoly(g, w, "#f2c77e"); });
    const apex = P3((a0 + a1) / 2, (b0 + b1) / 2, hgt + 12);
    gpoly(g, [P3(a0 - e, b1 + e, hgt), P3(a1 + e, b1 + e, hgt), apex], roof);
    gpoly(g, [P3(a1 + e, b0 - e, hgt), P3(a1 + e, b1 + e, hgt), apex], mixHex(roof, "#101318", 0.3));
  }
  /** The mainland below the horizon, left of the strait: the land and its
   *  cliff to the strait, the coast road and the road inland from the bridge,
   *  houses along them and trees further in, hazed toward the horizon.
   *  Returns what must be drawn again over the hour's darkness. */
  function paintMainland(g, W, H, m) {
    const Z = zoom, hz = horizonY(), S = STRAIT, d = 20 * Z, r = bridgeRow(), X0 = sx(0, 0), Y0 = sy(0, 0), far = 60000;
    const glow = [];
    // The shore (a = -S) as a line on screen, and the land to its left.
    const shoreX = (y) => X0 - 32 * Z * (2 * S + (y - Y0) / (16 * Z));
    const yb = H + m + 200, top = [shoreX(hz), hz], bot = [shoreX(yb), yb];
    if (top[0] < -m - 60 * Z || hz > H + m) return glow;
    gpoly(g, [top, bot, [bot[0] - far, yb], [top[0] - far, hz]], GC.grass);
    gpoly(g, [top, bot, [bot[0], bot[1] + d], [top[0], top[1] + d]], GC.cliff);
    g.strokeStyle = "rgba(0,0,0,.2)"; g.lineWidth = Math.max(0.8, Z);
    for (const k of [0.38, 0.66]) seg(g, [top[0], top[1] + d * k], [bot[0], bot[1] + d * k]);
    gpoly(g, [[top[0], top[1] + d * 0.8], [bot[0], bot[1] + d * 0.8], [bot[0], bot[1] + d], [top[0], top[1] + d]], "rgba(10,20,30,.3)");
    g.strokeStyle = GC.foam; g.lineWidth = Math.max(1.5, 3 * Z);
    seg(g, [top[0] + 5 * Z, top[1] + d + 3 * Z], [bot[0] + 5 * Z, bot[1] + d + 3 * Z]);
    // Roads: the coast road two tiles in, the bridge's avenue running inland.
    const coast = -S - 2;
    const mRoad = (a, b) => (a === -S && b === r) || (a <= -S - 1 && (a === coast || b === r));
    const inv = (px, py) => { const u = (px - cam.x) / (32 * Z), v = (py - cam.y) / (16 * Z); return [(u + v) / 2, (v - u) / 2]; };
    const cs = [inv(-m, hz), inv(W + m, hz), inv(-m, H + m), inv(W + m, H + m)];
    const aMin = Math.floor(Math.min(...cs.map((c) => c[0]))) - 2;
    const bMin = Math.floor(Math.min(...cs.map((c) => c[1]))) - 2, bMax = Math.ceil(Math.max(...cs.map((c) => c[1]))) + 2;
    const objs = [];
    g.save(); g.beginPath(); g.rect(-far, hz, 2 * far, far); g.clip();
    for (let a = -S - 1; a >= aMin; a--) {
      for (let b = bMin; b <= bMax; b++) {
        const s = a + b;
        if (s < HZ_AB - 1) continue;
        const cx = sx(a + 0.5, b + 0.5), cy = sy(a + 0.5, b + 0.5);
        if (cx < -m - 70 * Z || cx > W + m + 70 * Z || cy > H + m + 70 * Z || cy < hz - 20 * Z) continue;
        if (mRoad(a, b)) { tileRoad(g, a, b, mRoad); continue; }
        tileGrass(g, a, b);
        if (s < HZ_AB + 3) continue;
        const nearRoad = mRoad(a + 1, b) || mRoad(a - 1, b) || mRoad(a, b + 1) || mRoad(a, b - 1);
        if (nearRoad) {
          if (a <= coast - 1 && hash(a, b, 301) < 0.42) objs.push({ s, draw: () => mainlandHouse(g, a, b, (hash(a, b, 302) * 997) | 0, glow) });
        } else if (hash(a, b, 303) < 0.04 + 0.17 * clamp01((coast - 2 - a) / 12)) {
          objs.push({ s: s + 0.5, draw: () => {
            const p = P3(a + 0.25 + hash(a, b, 304) * 0.5, b + 0.25 + hash(a, b, 305) * 0.5, 0);
            g.fillStyle = "rgba(8,14,20,.22)"; g.beginPath(); g.ellipse(p[0] + 8 * Z, p[1] + Z, 12 * Z, 3.6 * Z, 0, 0, Math.PI * 2); g.fill();
            treeShape(g, Z, p[0], p[1], hash(a, b, 306) < 0.12 ? 3 : (hash(a, b, 307) * 3) | 0);
          } });
        }
      }
    }
    g.restore();
    objs.sort((p, q) => p.s - q.s);
    for (const o of objs) o.draw();
    // Haze toward the horizon over the land, its cliff and the mountains' foot.
    const ht = hz - 70 * Z, sk = LIGHT.sky[2], rgba = (al) => "rgba(" + (sk[0] | 0) + "," + (sk[1] | 0) + "," + (sk[2] | 0) + "," + al + ")";
    g.save();
    g.beginPath(); g.moveTo(shoreX(ht) + 40 * Z, ht); g.lineTo(shoreX(yb) + 40 * Z, yb + d); g.lineTo(shoreX(yb) - far, yb + d); g.lineTo(shoreX(ht) - far, ht); g.closePath(); g.clip();
    g.globalCompositeOperation = "source-atop";
    const hg = g.createLinearGradient(0, ht, 0, hz + 280 * Z);
    hg.addColorStop(0, rgba(0)); hg.addColorStop(70 / 350, rgba(0.32)); hg.addColorStop(1, rgba(0));
    g.fillStyle = hg; g.fillRect(-far, ht, 2 * far, 350 * Z + 20);
    g.restore();
    return glow;
  }

  /* ------------------------------ the bridge --------------------------- */
  // International orange, two art-deco towers on piers, the main cables
  // hanging from them with their suspenders, a truss under the deck, and
  // traffic both ways. Drawn every frame, before the buildings, so the city
  // stands in front of it.
  const BR = { orange: "#bd4430", orangeT: "#cc5a42", orangeS: "#90311f", truss: "#6a261a", pier: "#827b72", pierS: "#666058", pierT: "#978f85", post: "#8d867c", postS: "#6f6961", road: "#3e434b", walk: "#8a867e", mark: "#cfc8ad", pole: "#4a4d54" };
  const BRIDGE_H = 120;
  function bridgeCableZ(a, t1, t2, S) {
    const zt = BRIDGE_H - 5;
    if (a >= t1) { const u = (a - t1) / -t1; return zt + (7 - zt) * u - 34 * u * (1 - u); }
    if (a <= t2) { const u = (t2 - a) / (t2 + S); return zt + (7 - zt) * u - 34 * u * (1 - u); }
    const u = (a - t2) / (t1 - t2);
    return 8 + (zt - 8) * (2 * u - 1) ** 2;
  }
  // The bridge's structure is drawn ONCE per zoom, pixel ratio and hour into
  // two layers, the one behind the traffic and the one in front of it, and
  // blitted each frame (v11.77): only the cars and the blinking tower lights
  // move, and the rest was hundreds of segments redrawn thirty times a second.
  // Every point is a translation of the camera, so a pan moves the blit and
  // never invalidates it.
  const BRC = { key: "", back: null, front: null, bx: 0, by: 0 };
  function bridgeStatic(c, front) {
    const Z = zoom, S = STRAIT, r = bridgeRow(), Hh = BRIDGE_H, t1 = -S * 0.24, t2 = -S * 0.76;
    const O = tinted(BR.orange), OT = tinted(BR.orangeT), OS = tinted(BR.orangeS);
    const d0 = r + 0.14, d1 = r + 0.86, cb = [r + 0.1, r + 0.9];
    const cable = (bb) => {
      const n = Math.ceil(S / 0.12);
      c.strokeStyle = O; c.lineWidth = Math.max(1, 1.6 * Z); c.lineCap = "round";
      c.beginPath();
      for (let i = 0; i <= n; i++) { const a = -S + (i * S) / n, p = P3(a, bb, bridgeCableZ(a, t1, t2, S)); if (i) c.lineTo(p[0], p[1]); else c.moveTo(p[0], p[1]); }
      c.stroke();
      // Hangers every 0.3 units, every 0.6 when zoomed far out, where the
      // closer spacing ran together into a grey smear.
      const step = Z < 0.45 ? 0.6 : 0.3;
      c.lineWidth = Math.max(0.5, 0.65 * Z); c.globalAlpha = 0.8;
      c.beginPath();
      for (let i = 1; i < S / step; i++) {
        const a = -S + i * step;
        if (a > -0.3 || Math.abs(a - t1) < 0.15 || Math.abs(a - t2) < 0.15) continue;
        const z = bridgeCableZ(a, t1, t2, S);
        if (z < 5) continue;
        const p = P3(a, bb, z), q = P3(a, bb, 1);
        c.moveTo(p[0], p[1]); c.lineTo(q[0], q[1]);
      }
      c.stroke(); c.globalAlpha = 1;
    };
    const leg = (t, bc) => {
      for (const [z0, z1, hw] of [[-7, 44, 0.085], [44, 88, 0.07], [88, Hh, 0.056]]) isoBox(c, t - hw, t + hw, bc - hw, bc + hw, z0, z1, O, OS, OT);
    };
    const post = (a, bc) => isoBox(c, a - 0.12, a + 0.12, bc - 0.09, bc + 0.09, 0, 15, tinted(BR.post), tinted(BR.postS), tinted(BR.pierT));
    const rail = (bb) => { c.strokeStyle = O; c.lineWidth = Math.max(0.8, Z); const p = P3(-S, bb, 3.5), q = P3(0, bb, 3.5); seg(c, p, q); };
    if (!front) {
      // Piers in the water under the towers.
      for (const t of [t2, t1]) isoBox(c, t - 0.3, t + 0.3, r - 0.02, r + 1.02, -20, -7, tinted(BR.pier), tinted(BR.pierS), tinted(BR.pierT));
      cable(cb[0]);
      for (const t of [t2, t1]) leg(t, cb[0]);
      for (const t of [t2, t1]) for (const [z, th] of [[60, 5], [86, 5], [108, 5], [Hh, 8]]) isoBox(c, t - 0.045, t + 0.045, cb[0], cb[1], z - th, z, O, OS, OT);
      post(-S + 0.22, cb[0]); post(-0.22, cb[0]);
      // The deck: a truss on its side, the road on top with walkways and a
      // dashed line, a railing each side.
      gpoly(c, [P3(-S, d1, -8), P3(0, d1, -8), P3(0, d1, 0), P3(-S, d1, 0)], tinted(BR.truss));
      c.strokeStyle = O; c.lineWidth = Math.max(0.6, 0.8 * Z);
      c.beginPath();
      for (let i = 0; i < S / 0.25; i++) {
        const a = -S + i * 0.25, p = P3(a, d1, -8), q = P3(a, d1, 0), w = P3(a + 0.25, d1, 0);
        c.moveTo(p[0], p[1]); c.lineTo(q[0], q[1]); c.moveTo(p[0], p[1]); c.lineTo(w[0], w[1]);
      }
      for (const z of [-8, 0]) { const p = P3(-S, d1, z), q = P3(0, d1, z); c.moveTo(p[0], p[1]); c.lineTo(q[0], q[1]); }
      c.stroke();
      gpoly(c, [P3(-S, d0, 0), P3(0, d0, 0), P3(0, d1, 0), P3(-S, d1, 0)], tinted(BR.road));
      gpoly(c, [P3(-S, d0, 0), P3(0, d0, 0), P3(0, d0 + 0.08, 0), P3(-S, d0 + 0.08, 0)], tinted(BR.walk));
      gpoly(c, [P3(-S, d1 - 0.08, 0), P3(0, d1 - 0.08, 0), P3(0, d1, 0), P3(-S, d1, 0)], tinted(BR.walk));
      c.strokeStyle = tinted(BR.mark); c.lineWidth = Math.max(0.8, Z);
      c.beginPath();
      for (let a = -S + 0.2; a < -0.2; a += 0.55) { const p = P3(a, r + 0.5, 0), q = P3(a + 0.25, r + 0.5, 0); c.moveTo(p[0], p[1]); c.lineTo(q[0], q[1]); }
      c.stroke();
      rail(d0);
      return;
    }
    rail(d1);
    // Lamps along the near railing.
    for (let a = -S + 0.6; a < -0.3; a += 1.2) {
      const p = P3(a, d1, 0), q = P3(a, d1, 11);
      c.strokeStyle = tinted(BR.pole); c.lineWidth = Math.max(0.8, Z); seg(c, p, q);
      if (LIGHT.lamps > 0.02) {
        glowSpot(c, q[0], q[1], 9 * Z, "255,210,140", 0.55 * LIGHT.lamps);
        c.fillStyle = "#ffe2a8"; c.fillRect(q[0] - Z, q[1] - Z, 2.4 * Z, 2 * Z);
      }
    }
    for (const t of [t2, t1]) leg(t, cb[1]);
    post(-S + 0.22, cb[1]); post(-0.22, cb[1]);
    cable(cb[1]);
  }
  function drawBridge(now) {
    const Z = zoom, S = STRAIT, r = bridgeRow(), Hh = BRIDGE_H, t1 = -S * 0.24, t2 = -S * 0.76;
    const x0 = sx(-S, r + 1) - 30 * Z, x1 = sx(0, r) + 30 * Z, y0 = sy(-S, r) - (Hh + 10) * Z, y1 = sy(0, r + 1) + 30 * Z;
    if (x1 < 0 || x0 > canvas.clientWidth || y1 < 0 || y0 > canvas.clientHeight) return;
    const dpr = DPR(), cb = [r + 0.1, r + 0.9];
    const key = [Z, dpr, LIGHT.key, S, r].join(",");
    if (BRC.key !== key) {
      const cw = Math.max(1, Math.ceil((x1 - x0) * dpr) + 2), ch = Math.max(1, Math.ceil((y1 - y0) * dpr) + 2);
      BRC.bx = Math.floor(x0 * dpr); BRC.by = Math.floor(y0 * dpr);
      for (const part of ["back", "front"]) {
        const cv = BRC[part] || (BRC[part] = document.createElement("canvas"));
        cv.width = cw; cv.height = ch;
        const g = cv.getContext("2d");
        g.setTransform(dpr, 0, 0, dpr, -BRC.bx, -BRC.by); g.lineCap = "round";
        bridgeStatic(g, part === "front");
      }
      // Where the layers were drawn, relative to the bridge's own corner, so a
      // pan only moves the blit.
      BRC.dx = BRC.bx - x0 * dpr; BRC.dy = BRC.by - y0 * dpr;
      BRC.key = key;
    }
    const blit = (cv) => { ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(cv, Math.round(x0 * dpr + BRC.dx), Math.round(y0 * dpr + BRC.dy)); ctx.restore(); };
    blit(BRC.back);
    // Traffic both ways, fading in and out at the ends of the deck.
    const span = S + 1.4, sec = reduced ? 0 : now / 1000;
    for (let i = 0; i < 4; i++) {
      const toCity = i % 2 === 0, u = (sec * (0.42 + (i % 3) * 0.1) + i * 2.9) % span;
      const a = toCity ? -S - 0.7 + u : 0.7 - u;
      if (a < -S + 0.2 || a > -0.2) continue;
      const spr = carSprite("a", toCity ? 1 : 0, (i * 5 + 1) % CAR_COL.length);
      ctx.globalAlpha = clamp01(Math.min(a + S - 0.2, -0.2 - a) / 0.5);
      ctx.drawImage(spr.cv, Math.round(sx(a - 0.5, r) - spr.ox), Math.round(sy(a - 0.5, r) - spr.oy), spr.w, spr.h);
      if (LIGHT.lamps > 0.2) {
        const lane = toCity ? r + 0.63 : r + 0.37, f = toCity ? 1 : -1, hp = P3(a + 0.29 * f, lane, 3), tp = P3(a - 0.29 * f, lane, 3);
        ctx.fillStyle = "#ffe9b0"; ctx.fillRect(hp[0] - Z, hp[1] - Z, 2.2 * Z, 2.2 * Z);
        ctx.fillStyle = "#e0453a"; ctx.fillRect(tp[0] - Z, tp[1] - Z, 2 * Z, 2 * Z);
      }
      ctx.globalAlpha = 1;
    }
    blit(BRC.front);
    // Warning lights on the tower tops after dark.
    if (LIGHT.lamps > 0.1 && (reduced || now % 1800 < 1000)) {
      ctx.fillStyle = "#ff5a4a";
      for (const t of [t2, t1]) for (const bb of cb) { const p = P3(t, bb, Hh + 1.5); ctx.beginPath(); ctx.arc(p[0], p[1], Math.max(1.2, 1.6 * Z), 0, Math.PI * 2); ctx.fill(); }
    }
  }

  /* ------------------------------ the waterfront ----------------------- */
  // The island's shores (v11.46). On the back quay, facing the open sea and
  // the sun: a beach under a paved beach walk with palms, benches and lamps,
  // steps down to the sand, umbrellas and a lifeguard tower, a wooden pier out
  // to a pavilion, and a rock breakwater with a harbour light. On the
  // front-right quay: the port. A wharf with a ferry terminal and its ferry,
  // containers and a crane, a marina of three pontoons full of boats, a
  // harbour office, and a mole with a light on its head. Stand-ins like the
  // mainland: nothing is clickable or stored. What lies low and still goes
  // into the ground cache; what stands tall on the wharf, and every boat, is
  // drawn each frame in depth order with the city's own buildings, so the two
  // overlap the right way round.
  const WC = {
    sand: "#dcc79c", sandD: "#c3ad84", sandWet: "#b09a72", sandSide: "#b89f76",
    wood: "#9a7a56", woodL: "#7c5e42", woodS: "#634a35", pile: "#4e3d2e", pileS: "#3c2f24", rail: "#e6e0d4",
    stone: "#948d82", stoneS: "#716b62", stoneT: "#aaa397",
    walk: "#cdbfa3", walkL: "#b3a488", walkS: "#968870",
  };
  /** Where everything on the shores stands, from the grid. */
  let SHORE = null;
  function shore() {
    // The marina's wharf runs the whole east quay (q0..q1), a pontoon every
    // 4.4 tiles; the port proper stands on the south quay from a = pq, drawn
    // by the same code mirrored (PM below). tq is the port's own origin.
    // Computed once per grid size: the port's mirror asks for it per point.
    const W = grid.w, H = grid.h;
    if (SHORE && SHORE.W === W && SHORE.H === H) return SHORE.v;
    const q0 = 1.5, q1 = H - 1.5, pontoons = [];
    for (let b = q0 + 3.4; b < q1 - 2.5; b += 4.4) pontoons.push(b);
    const v = Object.freeze({
      E: W, a0: Math.round(W * 0.27), a1: Math.round(W * 0.78) - 0.5, pier: Math.round(W * 0.5) + 0.5, bw: Math.round(W * 0.78) + 1.3,
      q0, q1, pontoons: Object.freeze(pontoons), S: H, pq: Math.round(W * 0.58), tq: 0,
    });
    SHORE = { W, H, v };
    return v;
  }
  const bz = (b) => -6 - ((-1 - b) / 3.2) * 14;   // the sand slopes from the beach walk (b = -1) to the water (b = -4.2)
  const onScreen = (a, b, r, up) => {
    const x = sx(a, b), y = sy(a, b);
    return x > -r * zoom && x < canvas.clientWidth + r * zoom && y > -40 * zoom && y - up * zoom < canvas.clientHeight;
  };
  const BW_REL = [[0, -0.4], [0.2, -3.3], [-0.6, -5.5], [-2.4, -6.5]];   // the breakwater, from its root on the back quay
  function bwPoints(step) {
    const s = shore(), path = BW_REL.map(([a, b]) => [s.bw + a, b]), out = [];
    for (let i = 0; i < path.length - 1; i++) {
      const [a0, b0] = path[i], [a1, b1] = path[i + 1], len = Math.hypot(a1 - a0, b1 - b0), n = Math.max(1, Math.round(len / step));
      for (let k = 0; k < n; k++) { const t = k / n; out.push({ a: a0 + (a1 - a0) * t, b: b0 + (b1 - b0) * t, da: (a1 - a0) / len, db: (b1 - b0) / len }); }
    }
    const last = path[path.length - 1], prev = out[out.length - 1];
    out.push({ a: last[0], b: last[1], da: prev.da, db: prev.db });
    return out;
  }
  /** A faceted boulder standing in the water: a bright top, a lit left face
   *  and a shaded right one, like everything else in the city. */
  function boulder(g, a, b, r, h, k) {
    const Z = zoom, c = P3(a, b, -20), rx = r * 34 * Z, ry = r * 17 * Z, hh = h * Z;
    const j = (i, s) => 1 + (hash(k, i, 420 + s) - 0.5) * 0.4;
    const pt = (dx, dy, lift, i) => [c[0] + dx * rx * j(i, 0), c[1] + dy * ry * j(i, 1) - lift * hh * j(i, 2)];
    const p0 = pt(-1, 0, 0.1, 0), p1 = pt(-0.7, -0.4, 0.75, 1), p2 = pt(-0.1, -0.6, 1, 2), p3 = pt(0.65, -0.35, 0.8, 3);
    const p4 = pt(1, 0.05, 0.1, 4), p5 = pt(0.45, 0.75, 0, 5), p6 = pt(-0.5, 0.7, 0, 6), m = pt(0.05, 0.05, 0.6, 7);
    const t = hash(k, 9, 430), col = t < 0.33 ? ["#aaa59b", "#8d887f", "#67635d"] : t < 0.66 ? ["#9b968d", "#7e7a73", "#5b5853"] : ["#a39d94", "#86817a", "#625e59"];
    gpoly(g, [p1, p2, p3, m], col[0]);
    gpoly(g, [p0, p1, m, p5, p6], col[1]);
    gpoly(g, [m, p3, p4, p5], col[2]);
    g.strokeStyle = "rgba(0,0,0,.16)"; g.lineWidth = Math.max(0.6, 0.7 * Z);
    g.beginPath(); g.moveTo(p0[0], p0[1]); for (const p of [p1, p2, p3, p4, p5, p6]) g.lineTo(p[0], p[1]); g.closePath(); g.stroke();
  }
  function paintRocks(g, list) {
    list.sort((p, q) => p.a + p.b - q.a - q.b);
    for (const r of list) boulder(g, r.a, r.b, r.r, r.h, r.k);
  }
  /** A white railing along a path at height z0, with a post every half tile. */
  function railLine(g, pts, z0) {
    const zb = z0 || 0;
    g.strokeStyle = WC.rail; g.lineWidth = Math.max(0.7, 0.9 * zoom);
    g.beginPath();
    for (let i = 0; i < pts.length - 1; i++) {
      const [pa, pb] = pts[i], [qa, qb] = pts[i + 1], n = Math.max(1, Math.round(Math.hypot(qa - pa, qb - pb) / 0.5));
      const P = P3(pa, pb, zb + 5), Q = P3(qa, qb, zb + 5);
      g.moveTo(P[0], P[1]); g.lineTo(Q[0], Q[1]);
      for (let k = 0; k <= n; k++) {
        const a = pa + ((qa - pa) * k) / n, b = pb + ((qb - pb) * k) / n, s = P3(a, b, zb), t = P3(a, b, zb + 5);
        g.moveTo(s[0], s[1]); g.lineTo(t[0], t[1]);
      }
    }
    g.stroke();
  }
  /** A street lamp standing at (a, b, z), with its glow after dark and, when
   *  it stands over the water, its reflection. */
  function lampPost(g, glow, a, b, z, h, water) {
    const Z = zoom, p = P3(a, b, z), q = P3(a, b, z + h);
    g.strokeStyle = "#4a4d54"; g.lineWidth = Math.max(0.8, Z); seg(g, p, q);
    gpoly(g, [[q[0] - 1.5 * Z, q[1] - 1.5 * Z], [q[0] + 1.5 * Z, q[1] - 1.5 * Z], [q[0] + 1.5 * Z, q[1] + 1.2 * Z], [q[0] - 1.5 * Z, q[1] + 1.2 * Z]], "#9aa0a8");
    glow.push(() => {
      if (LIGHT.lamps <= 0.02) return;
      glowSpot(g, q[0], q[1], 12 * Z, "255,210,140", 0.55 * LIGHT.lamps);
      if (LIGHT.lamps > 0.3) { g.fillStyle = "#ffe2a8"; g.fillRect(q[0] - 1.5 * Z, q[1] - 1.5 * Z, 3 * Z, 2.7 * Z); }
      if (water) {
        const w = P3(water[0], water[1], -20);
        g.fillStyle = "rgba(255,210,140," + (0.16 * LIGHT.lamps).toFixed(3) + ")";
        for (let i = 0; i < 4; i++) g.fillRect(w[0] - (2.5 - i * 0.4) * Z, w[1] + i * 3.2 * Z, (5 - i * 0.8) * Z, 1.4 * Z);
      }
    });
  }

  /* ------------------------------ the beach (back quay) ---------------- */
  const UMB = [["#d9534a", "#f1ece2"], ["#3f7fb5", "#f1ece2"], ["#e2b33c", "#f1ece2"], ["#3f9a86", "#f5efe0"]];
  /** A beach umbrella with a towel beside it: eight striped wedges drawn back
   *  to front. */
  function umbrella(g, a, b, z, k) {
    const Z = zoom, col = UMB[k % UMB.length], r = 0.34, zc = z + 13;
    gpoly(g, [P3(a + 0.1, b + 0.1, z), P3(a + 0.5, b + 0.1, z), P3(a + 0.5, b + 0.34, z), P3(a + 0.1, b + 0.34, z)], col[0]);
    const sh = P3(a + 0.2, b, z);
    g.fillStyle = "rgba(60,40,20,.18)"; g.beginPath(); g.ellipse(sh[0], sh[1], r * 34 * Z, r * 17 * Z, 0, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "#e8e2d6"; g.lineWidth = Math.max(0.8, Z); seg(g, P3(a, b, z), P3(a, b, zc + 4));
    const pts = [];
    for (let i = 0; i < 8; i++) { const t = (i / 8) * Math.PI * 2; pts.push([a + Math.cos(t) * r, b + Math.sin(t) * r]); }
    const apex = P3(a, b, zc + 5), wedges = [];
    for (let i = 0; i < 8; i++) { const n = (i + 1) % 8; wedges.push({ i, n, d: pts[i][0] + pts[i][1] + pts[n][0] + pts[n][1], right: Math.cos(((i + 0.5) / 8) * Math.PI * 2) > 0.3 }); }
    wedges.sort((p, q) => p.d - q.d);
    for (const w of wedges) {
      const c = col[w.i % 2];
      gpoly(g, [apex, P3(pts[w.i][0], pts[w.i][1], zc), P3(pts[w.n][0], pts[w.n][1], zc)], w.right ? mixHex(c, "#1a1c22", 0.18) : c);
    }
  }
  function lifeguardTower(g, a, b) {
    const Z = zoom, f = bz(b) + 11;
    g.strokeStyle = "#d8d2c6"; g.lineWidth = Math.max(0.8, 1.2 * Z);
    for (const [da, db] of [[-0.2, -0.2], [0.2, -0.2], [-0.2, 0.2], [0.2, 0.2]]) seg(g, P3(a + da, b + db, bz(b + db)), P3(a + da, b + db, f));
    isoBox(g, a - 0.26, a + 0.26, b - 0.26, b + 0.26, f, f + 8, "#efeae0", "#c9c3b7");
    gpoly(g, [P3(a - 0.26, b + 0.26, f + 4), P3(a + 0.26, b + 0.26, f + 4), P3(a + 0.26, b + 0.26, f + 7), P3(a - 0.26, b + 0.26, f + 7)], "#35404c");
    const apex = P3(a, b, f + 15);
    gpoly(g, [P3(a - 0.32, b + 0.32, f + 8), P3(a + 0.32, b + 0.32, f + 8), apex], "#c94a3c");
    gpoly(g, [P3(a + 0.32, b - 0.32, f + 8), P3(a + 0.32, b + 0.32, f + 8), apex], "#98372c");
  }
  /** A palm on the beach walk: a leaning trunk and seven drooping fronds. */
  function palm(g, a, b, k) {
    const Z = zoom, p = P3(a, b, 0), lean = (hash(k, 1, 460) - 0.5) * 12 * Z, hgt = (26 + hash(k, 2, 461) * 8) * Z, top = [p[0] + lean, p[1] - hgt];
    g.fillStyle = "rgba(8,14,20,.2)"; g.beginPath(); g.ellipse(p[0] + 7 * Z, p[1] + Z, 10 * Z, 3 * Z, 0, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "#86694b"; g.lineWidth = Math.max(1.2, 2.4 * Z); g.lineCap = "round";
    g.beginPath(); g.moveTo(p[0], p[1]); g.quadraticCurveTo(p[0] + lean * 0.15, p[1] - hgt * 0.55, top[0], top[1]); g.stroke();
    const fr = [];
    for (let i = 0; i < 7; i++) { const t = (i / 7) * Math.PI * 2 + hash(k, 3, 462) * 2; fr.push({ t, s: Math.sin(t) }); }
    fr.sort((u, v) => u.s - v.s);
    for (const f of fr) {
      const dx = Math.cos(f.t) * 14 * Z, dy = f.s * 6 * Z;
      g.fillStyle = f.s < 0 ? "#3a6536" : "#4f8445";
      g.beginPath(); g.moveTo(top[0], top[1]);
      g.quadraticCurveTo(top[0] + dx * 0.6, top[1] + dy * 0.6 - 7 * Z, top[0] + dx, top[1] + dy + 5 * Z);
      g.quadraticCurveTo(top[0] + dx * 0.45, top[1] + dy * 0.45 - Z, top[0], top[1]); g.fill();
    }
    g.fillStyle = "#5a4630"; g.beginPath(); g.arc(top[0] + 1.5 * Z, top[1] + 1.5 * Z, 1.6 * Z, 0, Math.PI * 2); g.fill();
  }
  function bench(g, a, b) {
    const Z = zoom;
    g.strokeStyle = "#3a3026"; g.lineWidth = Math.max(0.7, Z);
    for (const da of [-0.24, 0.24]) seg(g, P3(a + da, b, 0), P3(a + da, b, 2.6));
    isoBox(g, a - 0.3, a + 0.3, b - 0.1, b + 0.06, 2.4, 3.2, "#6b4c33", "#553b27", "#80603f");
    isoBox(g, a - 0.3, a + 0.3, b + 0.06, b + 0.11, 3.2, 7, "#6b4c33", "#553b27", "#80603f");
  }
  /** The beach and everything on it, painted into the ground cache BEFORE the
   *  island: the island's edge hides the sand at the foot of the walk. */
  function paintBackShore(g, glow) {
    const Z = zoom, s = shore(), a0 = s.a0, a1 = s.a1, pa = s.pier, sb = -4.2;
    for (const [w, al] of [[1.6, 0.06], [1.05, 0.07], [0.5, 0.08]]) gpoly(g, [P3(a0 + 0.2, sb, -20), P3(a1 - 0.2, sb, -20), P3(a1 - 0.2 - w * 0.6, sb - w, -20), P3(a0 + 0.2 + w * 0.6, sb - w, -20)], "rgba(120,196,206," + al + ")");
    gpoly(g, [P3(a0, -1, -6), P3(a1, -1, -6), P3(a1, sb, -20), P3(a0, sb, -20)], WC.sand);
    gpoly(g, [P3(a1, -1, -6), P3(a1, sb, -20), P3(a1, -1, -20)], WC.sandSide);
    gpoly(g, [P3(a0, sb + 0.45, bz(sb + 0.45)), P3(a1, sb + 0.45, bz(sb + 0.45)), P3(a1, sb, -20), P3(a0, sb, -20)], WC.sandWet);
    g.fillStyle = WC.sandD;
    for (let i = 0; i < 150; i++) {
      const a = a0 + 0.2 + hash(i, 1, 401) * (a1 - a0 - 0.4), b = -1.2 - hash(i, 2, 402) * 2.6, p = P3(a, b, bz(b));
      g.fillRect(p[0], p[1], Math.max(1, 1.3 * Z), Math.max(1, Z));
    }
    g.strokeStyle = "rgba(236,242,244,.5)"; g.lineWidth = Math.max(1.2, 2 * Z);
    seg(g, P3(a0 + 0.2, sb, -20), P3(a1 - 0.2, sb, -20));
    // Rocks at the beach's near end; the breakwater past its far end, with
    // the harbour light's post on its head.
    const rocks = [];
    for (let i = 0; i < 7; i++) rocks.push({ a: a0 - 0.45 + (hash(i, 1, 447) - 0.5) * 0.3, b: -1.1 - i * 0.55, r: 0.18 + hash(i, 2, 448) * 0.1, h: 6 + hash(i, 3, 449) * 5, k: 4000 + i });
    bwPoints(0.3).forEach((p, i) => {
      for (const [o, hBase] of [[-0.32, 5], [0, 9], [0.32, 5]]) {
        const w = o + (hash(i, o * 10 | 0, 440) - 0.5) * 0.14, t = (hash(i, o * 10 | 0, 441) - 0.5) * 0.18;
        rocks.push({ a: p.a - p.db * w + p.da * t, b: p.b + p.da * w + p.db * t, r: 0.15 + hash(i, o * 10 | 0, 442) * 0.13, h: hBase + hash(i, o * 10 | 0, 443) * 6, k: i * 7 + (o * 10 | 0) + 1000 });
      }
    });
    const tip = bwPoints(10).pop();
    for (let i = 0; i < 6; i++) { const t = (i / 6) * Math.PI * 2; rocks.push({ a: tip.a + Math.cos(t) * 0.42, b: tip.b + Math.sin(t) * 0.42, r: 0.2 + hash(i, 5, 444) * 0.1, h: 8 + hash(i, 6, 445) * 5, k: 2000 + i }); }
    paintRocks(g, rocks);
    isoBox(g, tip.a - 0.11, tip.a + 0.11, tip.b - 0.11, tip.b + 0.11, -8, 10, "#ebe6dc", "#c3bdb2");
    isoBox(g, tip.a - 0.11, tip.a + 0.11, tip.b - 0.11, tip.b + 0.11, 10, 14, "#3f8f5a", "#2f6c44", "#4ea26a");
    // Umbrellas either side of the pier, the pier, the lifeguard tower.
    const stairs = [a0 + 4.2, a1 - 4.8], guard = pa + 6;
    const spots = [];
    for (let a = a0 + 0.9, i = 0; a < a1 - 0.6; a += 1.35, i++) {
      if (Math.abs(a - pa) < 1.2 || Math.abs(a - guard) < 0.9 || stairs.some((x) => a > x - 0.5 && a < x + 1.2)) continue;
      spots.push({ a: a + (hash(i, 4, 404) - 0.5) * 0.3, b: -2.1 - hash(i, 3, 403) * 1.2, k: i });
    }
    for (const u of spots) if (u.a < pa) umbrella(g, u.a, u.b, bz(u.b), u.k);
    paintBackPier(g, glow);
    const after = spots.filter((u) => u.a >= pa).map((u) => ({ d: u.a + u.b, draw: () => umbrella(g, u.a, u.b, bz(u.b), u.k) }));
    after.push({ d: guard - 2.9, draw: () => lifeguardTower(g, guard, -2.9) });
    after.sort((p, q) => p.d - q.d);
    for (const o of after) o.draw();
    // Steps down from the beach walk, then the walk: paving, its railing to
    // the sea, lamps, benches and palms.
    for (const sa of stairs) for (let k = 4; k >= 0; k--) isoBox(g, sa, sa + 0.7, -1 - (k + 1) * 0.15, -1 - k * 0.15, -9, -k * 1.5, WC.stone, WC.stoneS, WC.stoneT);
    const w0 = a0 - 0.7, w1 = a1 + 0.7;
    isoBox(g, w0, w1, -1, 0, -20, 0, WC.walkL, WC.walkS, WC.walk);
    g.strokeStyle = "rgba(0,0,0,.12)"; g.lineWidth = Math.max(0.5, 0.6 * Z);
    g.beginPath();
    for (let a = w0 + 0.5; a < w1; a += 0.5) { const p = P3(a, -1, 0), q = P3(a, 0, 0); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
    for (const b of [-0.82, -0.18]) { const p = P3(w0, b, 0), q = P3(w1, b, 0); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
    g.stroke();
    const gaps = [[pa - 0.4, pa + 0.4], ...stairs.map((x) => [x - 0.02, x + 0.72])].sort((p, q) => p[0] - q[0]);
    let from = w0 + 0.1;
    for (const [g0, g1] of gaps) { railLine(g, [[from, -0.97], [g0, -0.97]]); from = g1; }
    railLine(g, [[from, -0.97], [w1 - 0.1, -0.97]]);
    const busy = (a) => Math.abs(a - pa) < 0.8 || stairs.some((x) => a > x - 0.4 && a < x + 1.1);
    const objs = [];
    for (let a = w0 + 1.6; a < w1 - 0.5; a += 3.3) if (!busy(a)) objs.push({ d: a - 0.88, draw: () => lampPost(g, glow, a, -0.88, 0, 16, null) });
    for (let a = w0 + 3.25; a < w1 - 0.5; a += 3.3) if (!busy(a)) objs.push({ d: a - 0.62, draw: () => bench(g, a, -0.62) });
    for (let a = w0 + 1.1, i = 0; a < w1 - 0.5; a += 4.4, i++) if (!busy(a)) objs.push({ d: a - 0.22, draw: () => palm(g, a, -0.24, i) });
    objs.sort((p, q) => p.d - q.d);
    for (const o of objs) o.draw();
  }
  /** The pier from the beach walk out to sea: piles to the sand and the
   *  water, a planked deck with a wider head, white railings, lamps, and a
   *  pavilion at the end. */
  function paintBackPier(g, glow) {
    const Z = zoom, pa = shore().pier, hw = 0.38, bH = -11, tw = 1.3, th = 1.7, bE = bH - th;
    const ground = (b) => (b > -4.2 ? bz(b) : -20);
    gpoly(g, [P3(pa - hw + 0.3, -4.2, -20), P3(pa + hw + 0.3, -4.2, -20), P3(pa + hw + 0.3, bE, -20), P3(pa - hw + 0.3, bE, -20)], "rgba(8,14,20,.16)");
    const piles = [];
    for (let b = -1.6; b > bH; b -= 0.7) for (const aa of [pa - hw + 0.06, pa + hw - 0.06]) piles.push([aa, b]);
    for (const b of [bH - 0.15, bH - th / 2, bE + 0.15]) for (const aa of [pa - tw + 0.08, pa - 0.45, pa + 0.45, pa + tw - 0.08]) piles.push([aa, b]);
    piles.sort((p, q) => p[0] + p[1] - q[0] - q[1]);
    for (const [aa, b] of piles) isoBox(g, aa - 0.05, aa + 0.05, b - 0.05, b + 0.05, ground(b), -2, WC.pile, WC.pileS);
    const planks = (a0, a2, c0, c1) => {
      g.strokeStyle = "rgba(0,0,0,.16)"; g.lineWidth = Math.max(0.5, 0.6 * Z); g.beginPath();
      for (let b = c0 + 0.2; b < c1; b += 0.2) { const p = P3(a0, b, 0), q = P3(a2, b, 0); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
      g.stroke();
    };
    isoBox(g, pa - tw, pa + tw, bE, bH, -2.2, 0, WC.woodL, WC.woodS, WC.wood);
    planks(pa - tw, pa + tw, bE, bH);
    isoBox(g, pa - hw, pa + hw, bH, -1, -2.2, 0, WC.woodL, WC.woodS, WC.wood);
    planks(pa - hw, pa + hw, bH, -1);
    railLine(g, [[pa - tw, bH], [pa - tw, bE], [pa + tw, bE]]);
    const x0 = pa - tw + 0.15, x1 = pa - 0.2, y0 = bE + 0.15, y1 = bH - 0.6, ph = 13;
    isoBox(g, x0, x1, y0, y1, 0, ph, "#efe9dc", "#cbc3b4");
    const wins = [
      [P3(x0 + 0.15, y1, 4), P3(x0 + 0.4, y1, 4), P3(x0 + 0.4, y1, 9), P3(x0 + 0.15, y1, 9)],
      [P3(x0 + 0.55, y1, 4), P3(x0 + 0.8, y1, 4), P3(x0 + 0.8, y1, 9), P3(x0 + 0.55, y1, 9)],
      [P3(x1, y0 + 0.2, 4), P3(x1, y0 + 0.5, 4), P3(x1, y0 + 0.5, 9), P3(x1, y0 + 0.2, 9)],
      [P3(x1, y0 + 0.62, 4), P3(x1, y0 + 0.9, 4), P3(x1, y0 + 0.9, 9), P3(x1, y0 + 0.62, 9)],
    ];
    for (const w of wins) gpoly(g, w, "#2b3440");
    glow.push(() => { if (LIGHT.lamps > 0.3) for (const w of wins) gpoly(g, w, "#f2c77e"); });
    const apex = P3((x0 + x1) / 2, (y0 + y1) / 2, ph + 10), e = 0.1;
    gpoly(g, [P3(x0 - e, y1 + e, ph), P3(x1 + e, y1 + e, ph), apex], "#3f8a90");
    gpoly(g, [P3(x1 + e, y0 - e, ph), P3(x1 + e, y1 + e, ph), apex], "#2e6a6f");
    railLine(g, [[pa - tw, bH], [pa - hw, bH]]);
    railLine(g, [[pa + tw, bE], [pa + tw, bH], [pa + hw, bH]]);
    railLine(g, [[pa - hw, bH], [pa - hw, -1.05]]);
    railLine(g, [[pa + hw, bH], [pa + hw, -1.05]]);
    for (let b = -2.2; b > bE; b -= 2.2) lampPost(g, glow, b > bH ? pa + hw : pa + tw, b, 0, 14, [b > bH ? pa + hw + 0.4 : pa + tw + 0.4, b]);
  }

  /* ------------------------------ the port (front-right quay) ---------- */
  /** The low, still half of the port, in the ground cache after the quays: the
   *  wharf's apron with fenders, joints, a yellow edge and bollards, lamps,
   *  ramps down to three pontoons with their fingers, and the mole. */
  function paintPort(g, glow) {
    const Z = zoom, s = shore(), E = s.E, ea = E + 1.5, q0 = s.q0, q1 = s.q1;
    isoBox(g, E, ea, q0, q1, -20, 0, "#9a958c", "#7f7a72", "#aaa69e");
    gpoly(g, [P3(ea, q0, -20), P3(ea, q1, -20), P3(ea, q1, -15.5), P3(ea, q0, -15.5)], "rgba(10,20,30,.3)");
    g.strokeStyle = "rgba(0,0,0,.14)"; g.lineWidth = Math.max(0.5, 0.7 * Z);
    g.beginPath();
    for (let b = q0 + 1; b < q1; b += 1) { const p = P3(E, b, 0), q = P3(ea, b, 0); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
    g.stroke();
    g.strokeStyle = "#d8b33c"; g.lineWidth = Math.max(0.8, 1.2 * Z); seg(g, P3(ea - 0.16, q0 + 0.1, 0), P3(ea - 0.16, q1 - 0.1, 0));
    for (let b = q0 + 0.6; b < q1; b += 1.1) gpoly(g, [P3(ea, b - 0.08, -13), P3(ea, b + 0.08, -13), P3(ea, b + 0.08, -2), P3(ea, b - 0.08, -2)], "#26282c");
    for (let b = q0 + 1.2; b < q1 - 0.3; b += 1.45) isoBox(g, ea - 0.14, ea - 0.04, b - 0.05, b + 0.05, 0, 3.2, "#34373d", "#26282c", "#4a4d54");
    for (let b = q0 + 6.9; b < q1; b += 4.4) lampPost(g, glow, ea - 0.3, b, 0, 16, [ea + 0.45, b + 0.2]);
    s.pontoons.forEach((bc) => {
      const pe = E + 7.2, fingers = [0, 1, 2, 3].map((i) => E + 2.3 + i * 1.3);
      // The ramp down from the apron.
      gpoly(g, [P3(ea, bc - 0.14, 0), P3(ea + 1, bc - 0.14, -15), P3(ea + 1, bc + 0.14, -15), P3(ea, bc + 0.14, 0)], "#9ea3a8");
      gpoly(g, [P3(ea, bc + 0.14, 0), P3(ea + 1, bc + 0.14, -15), P3(ea + 1, bc + 0.14, -16.5), P3(ea, bc + 0.14, -1.5)], "#6f7479");
      const finger = (fa, c0, c1) => {
        isoBox(g, fa, fa + 0.2, c0, c1, -17.5, -15, WC.woodL, WC.woodS, WC.wood);
        const post = c0 > bc ? c1 - 0.05 : c0 + 0.05;
        isoBox(g, fa + 0.05, fa + 0.15, post - 0.05, post + 0.05, -20, -12.5, WC.pile, WC.pileS, "#6a5440");
      };
      for (const fa of fingers) finger(fa, bc - 1.4, bc - 0.24);
      isoBox(g, ea + 1, pe, bc - 0.24, bc + 0.24, -17.5, -15, "#9c9587", "#7b756a", "#b9b3a6");
      g.strokeStyle = "rgba(0,0,0,.14)"; g.lineWidth = Math.max(0.5, 0.6 * Z); g.beginPath();
      for (let a = ea + 1.3; a < pe; a += 0.3) { const p = P3(a, bc - 0.24, -15), q = P3(a, bc + 0.24, -15); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
      g.stroke();
      for (const fa of fingers) finger(fa, bc + 0.24, bc + 1.4);
      lampPost(g, glow, pe - 0.15, bc, -15, 12, [pe + 0.4, bc + 0.2]);
    });
    // v12.55: the cargo wharf and the oil jetty lie WEST of the port's own wharf,
    // so behind its end, and go down first; the cruise wharf, east of it, after.
    paintCargoGround(g, glow);
    // The port's own wharf on the south quay (mirrored like its buildings).
    { const t0 = s.tq - 0.4, t1 = s.tq + 7.4;
      PB(g, E, ea, t0, t1, -20, 0, "#9a958c", "#7f7a72", "#aaa69e");
      g.strokeStyle = "rgba(0,0,0,.14)"; g.lineWidth = Math.max(0.5, 0.7 * Z); g.beginPath();
      for (let b = t0 + 1; b < t1; b += 1) { const p = PP(E, b, 0), q = PP(ea, b, 0); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
      g.stroke();
      g.strokeStyle = "#d8b33c"; g.lineWidth = Math.max(0.8, 1.2 * Z); seg(g, PP(ea - 0.16, t0 + 0.1, 0), PP(ea - 0.16, t1 - 0.1, 0));
      for (let b = t0 + 0.6; b < t1; b += 1.1) gpoly(g, [PP(ea, b - 0.08, -13), PP(ea, b + 0.08, -13), PP(ea, b + 0.08, -2), PP(ea, b - 0.08, -2)], "#26282c");
      for (const b of [t0 + 0.4, t1 - 0.4]) { const m = PM(ea - 0.3, b), l = PM(ea + 0.45, b); lampPost(g, glow, m[0], m[1], 0, 16, l); } }
    paintCruiseGround(g, glow);
    // The mole closing the marina's south side, with rock armour along its
    // seaward face and round the island's front corner.
    isoBox(g, E, E + 8, q1 + 0.05, q1 + 0.6, -20, -3, "#8f8a81", "#726d65", "#a39e95");
    g.strokeStyle = "rgba(0,0,0,.14)"; g.lineWidth = Math.max(0.5, 0.6 * Z); g.beginPath();
    for (let a = E + 1; a < E + 8; a += 1) { const p = P3(a, q1 + 0.05, -3), q = P3(a, q1 + 0.6, -3); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
    g.stroke();
    const armour = [];
    for (let i = 0; i < 22; i++) armour.push({ a: E + 0.3 + i * 0.37, b: q1 + 0.85 + (hash(i, 1, 450) - 0.5) * 0.3, r: 0.16 + hash(i, 2, 451) * 0.1, h: 5 + hash(i, 3, 452) * 5, k: 3000 + i });
    for (const [a, b] of [[E - 0.45, grid.h + 0.45], [E - 1.2, grid.h + 0.35], [E - 2, grid.h + 0.4]]) armour.push({ a, b, r: 0.2 + hash(a * 10 | 0, b * 10 | 0, 453) * 0.1, h: 6 + hash(a * 10 | 0, b * 10 | 0, 454) * 6, k: (a * 10 | 0) + (b * 10 | 0) });
    paintRocks(g, armour);
  }

  /* The tall half of the port and every boat, drawn each frame as items in
   * the city's own depth sort. */
  // The port proper stands on the SOUTH quay (v11.78). Its drawing is
  // written against the east quay (a = E + out to sea, b = tq + along the
  // quay) and mirrored here onto a = pq + along, b = S + out. Both faces of an
  // iso box are visible, so the mirror needs no second drawing.
  const PM = (a, b) => { const s = shore(); return [s.pq + (b - s.tq), s.S + (a - s.E)]; };
  const PP = (a, b, z) => { const m = PM(a, b); return P3(m[0], m[1], z); };
  function PB(g, a0, a1, b0, b1, z0, z1, l, r, t) { const p = PM(a0, b0), q = PM(a1, b1); isoBox(g, p[0], q[0], p[1], q[1], z0, z1, l, r, t); }
  const onP = (a, b, r, up) => { const m = PM(a, b); return onScreen(m[0], m[1], r, up); };
  const railP = (g, pts, z) => railLine(g, pts.map(([a, b]) => PM(a, b)), z);
  const glassOr = (dark) => (LIGHT.lamps > 0.3 ? "#f2c77e" : tinted(dark));
  function portTerminal(s) {
    const Z = zoom, T = tinted, E = s.E, a0 = E + 0.15, a1 = E + 1.35, b0 = s.tq + 0.4, b1 = s.tq + 3.6;
    if (!onP(a1, (b0 + b1) / 2, 140, 60)) return;
    PB(ctx, a0, a1, b0, b1, 0, 11, T("#e9e4d8"), T("#c9c3b6"));
    const glass = glassOr("#3e6f7a");
    gpoly(ctx, [PP(a1, b0 + 0.15, 2), PP(a1, b1 - 0.15, 2), PP(a1, b1 - 0.15, 9), PP(a1, b0 + 0.15, 9)], glass);
    gpoly(ctx, [PP(a0 + 0.15, b1, 2), PP(a1 - 0.15, b1, 2), PP(a1 - 0.15, b1, 9), PP(a0 + 0.15, b1, 9)], glass);
    ctx.strokeStyle = T("#e9e4d8"); ctx.lineWidth = Math.max(0.8, 1.2 * Z); ctx.beginPath();
    for (let b = b0 + 0.55; b < b1 - 0.2; b += 0.4) { const p = PP(a1, b, 2), q = PP(a1, b, 9); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); }
    ctx.stroke();
    PB(ctx, a0 + 0.1, a1 - 0.2, b0 + 0.3, b1 - 0.5, 11, 21, T("#f3efe6"), T("#d2cbbd"), T("#dcd6ca"));
    const u0 = b0 + 0.45, u1 = b1 - 0.65, ua = a1 - 0.2, mid = (u0 + u1) / 2;
    gpoly(ctx, [PP(ua, u0, 13), PP(ua, u1, 13), PP(ua, u1, 16), PP(ua, u0, 16)], glassOr("#35505c"));
    gpoly(ctx, [PP(ua, mid - 0.55, 16.8), PP(ua, mid + 0.55, 16.8), PP(ua, mid + 0.55, 20), PP(ua, mid - 0.55, 20)], T("#3f8a90"));
    if (Z >= 0.6) {
      const c = PP(ua, mid, 18.4);
      ctx.save(); ctx.translate(c[0], c[1]); ctx.transform(0.894, 0.447, 0, 1, 0, 0);
      ctx.fillStyle = T("#f5f1e8"); ctx.font = "700 " + Math.round(6.4 * Z) + "px ui-sans-serif, system-ui, sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText("FERRY", 0, 0.5 * Z);
      ctx.restore();
    }
    PB(ctx, a1 - 0.05, a1 + 0.4, b0, b1, 10, 11, T("#3f8a90"), T("#2e6a6f"), T("#4a9aa0"));
    // The covered boarding bridge out to the ferry.
    PB(ctx, a1 + 0.4, E + 1.8, s.tq + 1.75, s.tq + 2.3, 3, 8, T("#9fb9bd"), T("#7f989c"), T("#b9ccce"));
  }
  const CONT = [["#b8433a", "#8f3029"], ["#2d5f8a", "#224a6c"], ["#3f8a5a", "#2f6a44"], ["#d19a3a", "#a8782a"]];
  function container(a0, a1, b0, b1, z0, col) {
    PB(ctx, a0, a1, b0, b1, z0, z0 + 7, tinted(col[0]), tinted(col[1]), tinted(col[0]));
    ctx.strokeStyle = "rgba(0,0,0,.2)"; ctx.lineWidth = Math.max(0.5, 0.6 * zoom); ctx.beginPath();
    for (let a = a0 + 0.12; a < a1; a += 0.12) { const p = PP(a, b1, z0 + 0.5), q = PP(a, b1, z0 + 6.5); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); }
    for (let b = b0 + 0.11; b < b1; b += 0.11) { const p = PP(a1, b, z0 + 0.5), q = PP(a1, b, z0 + 6.5); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); }
    ctx.stroke();
  }
  function portContainers(s) {
    const E = s.E, q = s.tq;
    if (!onP(E + 1.2, q + 4.6, 80, 30)) return;
    container(E + 0.2, E + 1.2, q + 4.0, q + 4.55, 0, CONT[0]);
    container(E + 0.2, E + 1.2, q + 4.0, q + 4.55, 7, CONT[1]);
    container(E + 0.2, E + 1.2, q + 4.65, q + 5.2, 0, CONT[2]);
  }
  function portCrane(s) {
    const Z = zoom, T = tinted, ac = s.E + 1.0, bc = s.tq + 5.75, Y = T("#e2b33c"), YS = T("#b88f2a"), YT = T("#efc55a");
    if (!onP(ac + 1, bc, 140, 80)) return;
    PB(ctx, ac - 0.24, ac + 0.24, bc - 0.24, bc + 0.24, 0, 4, T("#6f6b64"), T("#57544e"), T("#86827a"));
    PB(ctx, ac - 0.85, ac - 0.55, bc - 0.3, bc - 0.02, 46, 53, T("#6f6b64"), T("#57544e"), T("#86827a"));
    PB(ctx, ac - 0.1, ac + 0.1, bc - 0.1, bc + 0.1, 4, 44, Y, YS);
    ctx.strokeStyle = YS; ctx.lineWidth = Math.max(0.5, 0.6 * Z); ctx.beginPath();
    for (let z = 8; z < 42; z += 6) { const p = PP(ac + 0.1, bc - 0.1, z), q = PP(ac + 0.1, bc + 0.1, z + 6); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); }
    ctx.stroke();
    PB(ctx, ac - 0.2, ac + 0.22, bc - 0.2, bc + 0.2, 44, 51, Y, YS, YT);
    gpoly(ctx, [PP(ac + 0.22, bc - 0.12, 47), PP(ac + 0.22, bc + 0.12, 47), PP(ac + 0.22, bc + 0.12, 50), PP(ac + 0.22, bc - 0.12, 50)], glassOr("#35505c"));
    const top = PP(ac, bc, 51), tip = PP(ac + 2.3, bc + 0.55, 55), low0 = PP(ac + 0.2, bc + 0.05, 47), low1 = PP(ac + 2.2, bc + 0.53, 53.6), back = PP(ac - 0.7, bc - 0.15, 53);
    ctx.strokeStyle = Y; ctx.lineWidth = Math.max(1.2, 2 * Z); ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(back[0], back[1]); ctx.lineTo(top[0], top[1]); ctx.lineTo(tip[0], tip[1]); ctx.moveTo(low0[0], low0[1]); ctx.lineTo(low1[0], low1[1]); ctx.lineTo(tip[0], tip[1]); ctx.stroke();
    ctx.lineWidth = Math.max(0.6, 0.8 * Z); ctx.beginPath();
    for (let i = 0; i < 7; i++) {
      const t0 = i / 7, t1 = (i + 1) / 7;
      ctx.moveTo(low0[0] + (low1[0] - low0[0]) * t0, low0[1] + (low1[1] - low0[1]) * t0);
      ctx.lineTo(top[0] + (tip[0] - top[0]) * t1, top[1] + (tip[1] - top[1]) * t1);
    }
    ctx.stroke();
    const hook = PP(ac + 2.3, bc + 0.55, 16);
    ctx.strokeStyle = T("#2a2c30"); ctx.lineWidth = Math.max(0.6, 0.7 * Z); seg(ctx, tip, hook);
    ctx.fillStyle = T("#2a2c30"); ctx.fillRect(hook[0] - 1.8 * Z, hook[1], 3.6 * Z, 3 * Z);
  }
  function portFerry(s, now) {
    const Z = zoom, T = tinted, E = s.E, ac = E + 2.4, w = 0.62, s0 = s.tq + 0.55, bow = s.tq + 5.35, s1 = bow - 0.55;
    if (!onP(ac, (s0 + bow) / 2, 180, 60)) return;
    const bob = reduced ? 0 : Math.sin(now / 1300) * 0.8, zw = -20 + bob, zh = zw + 9;
    const box = (a0, a1, b0, b1, z0, z1, c, cs, ct) => PB(ctx, a0, a1, b0, b1, z0, z1, T(c), T(cs), T(ct));
    ctx.strokeStyle = T("#d9d2c0"); ctx.lineWidth = Math.max(0.6, 0.8 * Z);
    for (const b of [s0 + 0.5, s1 - 0.3]) seg(ctx, PP(E + 1.38, b + 0.2, 3), PP(ac - w, b, zh - 1));
    const sp = PP(ac + 0.15, (s0 + bow) / 2, -20);
    ctx.fillStyle = "rgba(8,14,20,.22)"; ctx.beginPath(); ctx.ellipse(sp[0], sp[1], (bow - s0) * 18 * Z, w * 26 * Z, 0.4636, 0, Math.PI * 2); ctx.fill();
    gpoly(ctx, [PP(ac + w, s0, zw), PP(ac + w, s1, zw), PP(ac + w, s1, zw + 4), PP(ac + w, s0, zw + 4)], T("#223a52"));
    gpoly(ctx, [PP(ac + w, s0, zw + 4), PP(ac + w, s1, zw + 4), PP(ac + w, s1, zh), PP(ac + w, s0, zh)], T("#dcd7cd"));
    gpoly(ctx, [PP(ac + w, s1, zw), PP(ac, bow, zw + 1), PP(ac, bow, zw + 5), PP(ac + w, s1, zw + 4)], T("#2d4a66"));
    gpoly(ctx, [PP(ac + w, s1, zw + 4), PP(ac, bow, zw + 5), PP(ac, bow, zh + 1), PP(ac + w, s1, zh)], T("#eeeae2"));
    ctx.strokeStyle = T("#c0453a"); ctx.lineWidth = Math.max(0.8, 1.2 * Z);
    ctx.beginPath(); { const p = PP(ac + w, s0, zh - 1.4), q = PP(ac + w, s1, zh - 1.4), r = PP(ac, bow, zh - 0.4); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.lineTo(r[0], r[1]); } ctx.stroke();
    gpoly(ctx, [PP(ac - w, s0, zh), PP(ac + w, s0, zh), PP(ac + w, s1, zh), PP(ac, bow, zh + 1), PP(ac - w, s1, zh)], T("#b9b3a6"));
    box(ac - w + 0.08, ac + w - 0.08, s0 + 0.2, s1 - 0.1, zh, zh + 7, "#f3efe6", "#d2cbbd", "#e4ded2");
    const win = glassOr("#35505c");
    for (let b = s0 + 0.35; b < s1 - 0.3; b += 0.3) gpoly(ctx, [PP(ac + w - 0.08, b, zh + 2.6), PP(ac + w - 0.08, b + 0.18, zh + 2.6), PP(ac + w - 0.08, b + 0.18, zh + 5), PP(ac + w - 0.08, b, zh + 5)], win);
    for (const a of [ac - 0.3, ac + 0.1]) gpoly(ctx, [PP(a, s1 - 0.1, zh + 2.6), PP(a + 0.2, s1 - 0.1, zh + 2.6), PP(a + 0.2, s1 - 0.1, zh + 5), PP(a, s1 - 0.1, zh + 5)], win);
    box(ac - w + 0.2, ac + w - 0.2, s0 + 0.6, s1 - 0.8, zh + 7, zh + 13, "#f3efe6", "#d2cbbd", "#e4ded2");
    for (let b = s0 + 0.8; b < s1 - 1; b += 0.36) gpoly(ctx, [PP(ac + w - 0.2, b, zh + 9), PP(ac + w - 0.2, b + 0.2, zh + 9), PP(ac + w - 0.2, b + 0.2, zh + 11.2), PP(ac + w - 0.2, b, zh + 11.2)], win);
    railP(ctx, [[ac - w + 0.12, s1 - 0.15], [ac + w - 0.12, s1 - 0.15]], zh + 7);
    box(ac - 0.16, ac + 0.16, s0 + 1.1, s0 + 1.42, zh + 13, zh + 19, "#2d4a66", "#223a52", "#2d4a66");
    box(ac - 0.16, ac + 0.16, s0 + 1.1, s0 + 1.42, zh + 19, zh + 22, "#c0453a", "#963329", "#c0453a");
    box(ac - 0.3, ac + 0.3, s1 - 1.5, s1 - 0.95, zh + 13, zh + 18, "#f3efe6", "#d2cbbd", "#e4ded2");
    gpoly(ctx, [PP(ac - 0.26, s1 - 0.95, zh + 15), PP(ac + 0.26, s1 - 0.95, zh + 15), PP(ac + 0.26, s1 - 0.95, zh + 17), PP(ac - 0.26, s1 - 0.95, zh + 17)], T("#2a3440"));
    box(ac + w - 0.36, ac + w - 0.12, s0 + 2.1, s0 + 2.7, zh + 8, zh + 10.5, "#e07a2e", "#b45f22", "#ec8e46");
  }
  function portOffice(s, now) {
    const Z = zoom, T = tinted, E = s.E, a0 = E + 0.2, a1 = E + 1.15, b0 = s.q1 - 1.6, b1 = s.q1 - 0.35, h = 15;
    if (!onScreen(a1, (b0 + b1) / 2, 80, 60)) return;
    isoBox(ctx, a0, a1, b0, b1, 0, h, T("#b0623f"), T("#8a4a30"));
    gpoly(ctx, [P3(a0, b1, 9), P3(a1, b1, 9), P3(a1, b1, 10), P3(a0, b1, 10)], T("#ece6da"));
    gpoly(ctx, [P3(a1, b0, 9), P3(a1, b1, 9), P3(a1, b1, 10), P3(a1, b0, 10)], T("#cfc8ba"));
    const win = glassOr("#2b3440");
    for (const [p, q] of [[b0 + 0.2, b0 + 0.45], [b1 - 0.45, b1 - 0.2]]) gpoly(ctx, [P3(a1, p, 3), P3(a1, q, 3), P3(a1, q, 7.5), P3(a1, p, 7.5)], win);
    for (const [p, q] of [[b0 + 0.25, b0 + 0.5], [b1 - 0.5, b1 - 0.25]]) gpoly(ctx, [P3(a1, p, 11), P3(a1, q, 11), P3(a1, q, 14), P3(a1, p, 14)], win);
    gpoly(ctx, [P3(a0 + 0.35, b1, 0), P3(a0 + 0.6, b1, 0), P3(a0 + 0.6, b1, 6), P3(a0 + 0.35, b1, 6)], T("#3f5a70"));
    const apex = P3((a0 + a1) / 2, (b0 + b1) / 2, h + 9), e = 0.08;
    gpoly(ctx, [P3(a0 - e, b1 + e, h), P3(a1 + e, b1 + e, h), apex], T("#4f5b66"));
    gpoly(ctx, [P3(a1 + e, b0 - e, h), P3(a1 + e, b1 + e, h), apex], T("#3d4750"));
    const f0 = P3(a0 + 0.2, b0 + 0.2, h), f1 = P3(a0 + 0.2, b0 + 0.2, h + 26);
    ctx.strokeStyle = T("#d9d4ca"); ctx.lineWidth = Math.max(0.7, Z); seg(ctx, f0, f1);
    const wave = reduced ? 0 : Math.sin(now / 400) * 1.5 * Z;
    ctx.fillStyle = T("#3f9a86");
    ctx.beginPath(); ctx.moveTo(f1[0], f1[1]); ctx.lineTo(f1[0] + 11 * Z, f1[1] + 2.5 * Z + wave); ctx.lineTo(f1[0], f1[1] + 6 * Z); ctx.closePath(); ctx.fill();
  }
  function moleLight(s, now) {
    const Z = zoom, T = tinted, a = s.E + 7.7, b = s.q1 + 0.33;
    if (!onScreen(a, b, 40, 60)) return;
    isoBox(ctx, a - 0.15, a + 0.15, b - 0.15, b + 0.15, -3, 15, T("#efeae0"), T("#c9c3b7"));
    for (const z of [1, 8]) isoBox(ctx, a - 0.151, a + 0.151, b - 0.151, b + 0.151, z, z + 3, T("#c94a3c"), T("#98372c"));
    isoBox(ctx, a - 0.12, a + 0.12, b - 0.12, b + 0.12, 15, 18.5, T("#35404c"), T("#2a333d"));
    isoBox(ctx, a - 0.17, a + 0.17, b - 0.17, b + 0.17, 18.5, 20, T("#c94a3c"), T("#98372c"), T("#d65a4b"));
    if (LIGHT.lamps > 0.1 && (reduced || (now + 700) % 2600 < 1000)) {
      const q = P3(a, b, 16.8);
      glowSpot(ctx, q[0], q[1], 14 * Z, "255,90,74", 0.6);
      ctx.fillStyle = "#ffb3a8"; ctx.beginPath(); ctx.arc(q[0], q[1], Math.max(1.2, 1.8 * Z), 0, Math.PI * 2); ctx.fill();
    }
  }
  /** A small boat lying along b with its bow toward +b, bobbing. */
  function drawBoat(a, b, bt, now, k) {
    if (!onScreen(a, b, 60, 60)) return;
    const Z = zoom, T = tinted, w = bt.wid / 2, bob = reduced ? 0 : Math.sin(now / 950 + k * 1.9) * 1.2, zw = -20 + bob, top = zw + (bt.kind === "row" ? 3 : 4.5);
    const s0 = b - bt.len / 2, bow = b + bt.len / 2, s1 = bow - Math.min(0.4, bt.len * 0.3);
    const sp = P3(a + 0.12, b, -20);
    ctx.fillStyle = "rgba(8,14,20,.2)"; ctx.beginPath(); ctx.ellipse(sp[0], sp[1], bt.len * 18 * Z, bt.wid * 14 * Z + 2 * Z, -0.4636, 0, Math.PI * 2); ctx.fill();
    gpoly(ctx, [P3(a + w, s0, zw), P3(a + w, s1, zw), P3(a + w, s1, top), P3(a + w, s0, top)], T(bt.hullS));
    gpoly(ctx, [P3(a + w, s1, zw), P3(a, bow, zw + 1), P3(a, bow, top + 1), P3(a + w, s1, top)], T(bt.hull));
    ctx.strokeStyle = T(bt.trim); ctx.lineWidth = Math.max(0.8, 1.2 * Z);
    ctx.beginPath(); { const p = P3(a + w, s0, top - 1.4), q = P3(a + w, s1, top - 1.4), r = P3(a, bow, top - 0.4); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.lineTo(r[0], r[1]); } ctx.stroke();
    gpoly(ctx, [P3(a - w, s0, top), P3(a + w, s0, top), P3(a + w, s1, top), P3(a, bow, top + 1), P3(a - w, s1, top)], T(bt.deck));
    if (bt.kind === "row") {
      ctx.strokeStyle = T(bt.hullS); ctx.lineWidth = Math.max(0.8, 1.3 * Z);
      for (const t of [0.3, 0.62]) seg(ctx, P3(a - w, s0 + bt.len * t, top), P3(a + w, s0 + bt.len * t, top));
    } else if (bt.kind === "motor") {
      isoBox(ctx, a - w * 0.7, a + w * 0.7, b - 0.22, b + 0.14, top, top + 5, T("#e7e2d8"), T("#c5bfb3"), T("#f3efe7"));
      gpoly(ctx, [P3(a - w * 0.7, b + 0.14, top + 2.6), P3(a + w * 0.7, b + 0.14, top + 2.6), P3(a + w * 0.7, b + 0.14, top + 4.5), P3(a - w * 0.7, b + 0.14, top + 4.5)], T("#2a3440"));
    } else {
      const mb = b - 0.08;
      ctx.strokeStyle = T("#cfc9be"); ctx.lineWidth = Math.max(0.8, 1.1 * Z);
      seg(ctx, P3(a, mb, top), P3(a, mb, top + 44));
      gpoly(ctx, [P3(a, mb - 0.02, top + 41), P3(a, mb - 0.02, top + 6), P3(a, s0 + 0.14, top + 6)], T("#e7e2d7"));
      gpoly(ctx, [P3(a, mb + 0.04, top + 37), P3(a, bow - 0.06, top + 2.5), P3(a, mb + 0.06, top + 4)], T("#f3efe6"));
    }
  }
  const HULLS = [["#f1ede4", "#c9c4ba", "#e2d8c6"], ["#eeeae2", "#c7c2b8", "#d9d2c4"], ["#2d4a66", "#223a52", "#d9d2c4"], ["#b8433a", "#8f3029", "#e2d8c6"], ["#e9e1cc", "#c2b9a3", "#c9b08a"], ["#3f6a64", "#2f524d", "#e2d8c6"]];
  const TRIMS = ["#2d4a66", "#b8433a", "#3f9a86", "#e2b33c", "#f1ede4"];
  /** The port's tall things and its boats, as items for the city's depth
   *  sort: the terminal, the containers, the ferry, the crane, the harbour
   *  office, the light on the mole, and a boat in most of the marina's slips. */
  function portItems(now) {
    const s = shore(), E = s.E, out = [];
    const pd = (a, b) => { const m = PM(a, b); return m[0] + m[1]; }, tq = s.tq;
    out.push({ depth: pd(E + 1.4, tq + 2.5), draw: () => portTerminal(s) });
    out.push({ depth: pd(E + 1.2, tq + 4.6), draw: () => portContainers(s) });
    out.push({ depth: pd(E + 3.0, tq + 3.0), draw: () => portFerry(s, now) });
    out.push({ depth: pd(E + 1.3, tq + 6.0), draw: () => portCrane(s) });
    out.push({ depth: E + s.q1 - 0.25, draw: () => portOffice(s, now) });
    out.push({ depth: E + 8 + s.q1 + 0.4, draw: () => moleLight(s, now) });
    // v12.55: the cargo port. A crane's portal stands behind the ship it works
    // and its boom reaches over it, so the order is portals, the ship, the tops.
    const so = south();
    if (so.cargo) {
      const c = so.cargo, d = c.ship.a1 + s.S + c.ship.oc;
      c.cranes.forEach((ac, i) => out.push({ depth: ac + s.S + 1.6, draw: () => drawSts(c, i, now, false) }));
      out.push({ depth: d, draw: () => drawBoxShip(c.ship, now) });
      c.cranes.forEach((_ac, i) => out.push({ depth: d + 0.01 + i * 0.001, draw: () => drawSts(c, i, now, true) }));
    }
    if (so.jetty) out.push({ depth: so.jetty.ship.a1 + s.S + so.jetty.ship.oc, draw: () => drawTanker(so.jetty.ship, now) });
    if (so.cruise) out.push({ depth: so.cruise.ship.a1 + s.S + so.cruise.ship.oc, draw: () => drawLiner(so.cruise.ship, now) });
    s.pontoons.forEach((bc, pi) => {
      for (const side of [-1, 1]) {
        for (let si = 0; si < 3; si++) {
          const h = hash(pi, si * 2 + (side > 0 ? 1 : 0), 470);
          if (h > 0.42) continue;   // the longer marina keeps about the old boat count (draw cost)
          const kind = h < 0.16 ? "sail" : h < 0.37 ? "motor" : "row";
          const len = kind === "sail" ? 1.15 : kind === "motor" ? 1.05 : 0.75, wid = kind === "sail" ? 0.46 : kind === "motor" ? 0.52 : 0.38;
          const hc = HULLS[(hash(pi, si, 471) * HULLS.length) | 0];
          const bt = { kind, len, wid, hull: hc[0], hullS: hc[1], deck: kind === "row" ? "#c2a57c" : hc[2], trim: TRIMS[(hash(pi, si, 472) * TRIMS.length) | 0] };
          const a = E + 3.05 + si * 1.3, b = side < 0 ? bc - 0.27 - len / 2 : bc + 0.27 + len / 2, k = pi * 6 + si * 2 + (side > 0 ? 1 : 0);
          out.push({ depth: a + b, draw: () => drawBoat(a, b, bt, now, k) });
        }
      }
    });
    return out;
  }

  /* ------------------------------ the cargo port (v12.55) -------------- */
  // More port on the south quay (the operator's request): west of the ferry
  // wharf a deeper cargo wharf with a container yard and four ship-to-shore
  // cranes working a container ship, an oil jetty beyond it with a tanker
  // alongside, and east of the ferry a cruise wharf with a liner. Scenery like
  // the rest of the port: nothing is clickable or stored. The wharves, the
  // yard and the jetty are low and still and go into the ground cache; each
  // ship and the one crane all four are stood from is painted ONCE per zoom,
  // pixel ratio and hour into a bitmap and blitted in the city's depth order
  // (portSprite), so three big ships cost a frame a few blits, not a thousand
  // polygons.
  let SOUTH = null;
  /** Where all of it stands, from the port's own origin; a part is null on a
   *  grid whose quay is too short to carry it. Outs are tiles out to sea. */
  function south() {
    const s = shore();
    if (SOUTH && SOUTH.pq === s.pq && SOUTH.E === s.E && SOUTH.S === s.S) return SOUTH;
    const pq = s.pq;
    SOUTH = {
      pq, E: s.E, S: s.S,
      cargo: pq - 18.2 >= 1 ? { a0: pq - 18.2, a1: pq - 0.4, out: 2.3, r0: 1.15, r1: 2.05, cranes: [pq - 14.4, pq - 11.8, pq - 9.2, pq - 6.6], ship: { a0: pq - 15.5, a1: pq - 5.6, oc: 3.38, w: 0.72 } } : null,
      jetty: pq - 26.4 >= 1 ? { a: pq - 22.6, out: 3.6, ship: { a0: pq - 26.2, a1: pq - 19, oc: 5.03, w: 0.68 } } : null,
      cruise: pq + 17.2 <= s.E - 2.6 ? { a0: pq + 7.4, a1: pq + 17.2, out: 1.5, ship: { a0: pq + 8.4, a1: pq + 16.9, oc: 2.64, w: 0.84 } } : null,
    };
    return SOUTH;
  }
  // The south quay's own frame: a along it, o out to sea from its edge.
  const SP = (a, o, z) => P3(a, grid.h + o, z);
  function SB(g, a0, a1, o0, o1, z0, z1, l, r, t) { isoBox(g, a0, a1, grid.h + o0, grid.h + o1, z0, z1, l, r, t); }
  const asIs = (hex) => hex;   // the ground cache is darkened whole; a sprite tints each colour
  /** A stretch of wharf, dressed like the port's own: joints, the yellow
   *  edge, fenders on the face, bollards. */
  function southApron(g, a0, a1, out) {
    const Z = zoom;
    SB(g, a0, a1, 0, out, -20, 0, "#9a958c", "#7f7a72", "#aaa69e");
    g.strokeStyle = "rgba(0,0,0,.14)"; g.lineWidth = Math.max(0.5, 0.7 * Z); g.beginPath();
    for (let a = Math.ceil(a0 + 0.5); a < a1; a += 1) { const p = SP(a, 0, 0), q = SP(a, out, 0); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
    g.stroke();
    g.strokeStyle = "#d8b33c"; g.lineWidth = Math.max(0.8, 1.2 * Z); seg(g, SP(a0 + 0.1, out - 0.16, 0), SP(a1 - 0.1, out - 0.16, 0));
    for (let a = a0 + 0.6; a < a1; a += 1.1) gpoly(g, [SP(a - 0.08, out, -13), SP(a + 0.08, out, -13), SP(a + 0.08, out, -2), SP(a - 0.08, out, -2)], "#26282c");
    for (let a = a0 + 1.2; a < a1 - 0.3; a += 1.45) SB(g, a - 0.05, a + 0.05, out - 0.14, out - 0.04, 0, 3.2, "#34373d", "#26282c", "#4a4d54");
  }
  const BOXES = [["#b8433a", "#8f3029", "#c65a50"], ["#2d5f8a", "#224a6c", "#3f729c"], ["#3f8a5a", "#2f6a44", "#52a06e"], ["#d19a3a", "#a8782a", "#dcae58"], ["#d9d4c8", "#b3ad9f", "#e6e2d8"], ["#3f8a90", "#2e6a6f", "#54a0a6"]];
  const boxOf = (x, y, k) => BOXES[Math.min(BOXES.length - 1, Math.floor(hash(x, y, k) * BOXES.length))];
  /** A shipping container lying along the quay: its lit side with ribs, its
   *  door end, a lighter roof. T tints a colour, or leaves it (asIs). */
  function cargoBox(g, a0, a1, o0, o1, z0, col, T) {
    SB(g, a0, a1, o0, o1, z0, z0 + 7, T(col[0]), T(col[1]), T(col[2]));
    if (zoom < 0.5) return;
    g.strokeStyle = "rgba(0,0,0,.2)"; g.lineWidth = Math.max(0.5, 0.6 * zoom); g.beginPath();
    for (let a = a0 + 0.125; a < a1 - 0.05; a += 0.125) { const p = SP(a, o1, z0 + 0.6), q = SP(a, o1, z0 + 6.4); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }
    g.stroke();
  }
  /** The oil jetty, the cargo wharf and its yard, into the ground cache. */
  function paintCargoGround(g, glow) {
    const Z = zoom, so = south(), S = so.S;
    if (so.jetty) {
      const j = so.jetty, a = j.a, hd = 1.3, piles = [];
      for (let o = 0.7; o < j.out; o += 0.8) for (const da of [-0.16, 0.16]) piles.push([a + da, o]);
      for (const da of [-hd + 0.12, -0.45, 0.45, hd - 0.12]) for (const o of [j.out + 0.12, j.out + 0.43]) piles.push([a + da, o]);
      for (const da of [-3.1, 3.1]) SB(g, a + da - 0.16, a + da + 0.16, j.out + 0.2, j.out + 0.52, -20, -3, "#6f6b64", "#57544e", "#86827a");
      piles.sort((p, q) => p[0] + p[1] - q[0] - q[1]);
      for (const [pa, o] of piles) SB(g, pa - 0.05, pa + 0.05, o - 0.05, o + 0.05, -20, -2, WC.pile, WC.pileS);
      SB(g, a - 0.22, a + 0.22, 0, j.out, -2.2, 0, "#9c9587", "#7b756a", "#b9b3a6");
      SB(g, a - hd, a + hd, j.out, j.out + 0.55, -2.2, 0, "#9c9587", "#7b756a", "#b9b3a6");
      // The pipe out along the trestle, the head's railing, two loading arms.
      SB(g, a - 0.14, a - 0.05, 0.1, j.out + 0.3, 0, 1.4, "#c9c3b6", "#a8a297", "#dcd7cc");
      railLine(g, [[a - hd, S + j.out + 0.03], [a - 0.24, S + j.out + 0.03]]); railLine(g, [[a + 0.24, S + j.out + 0.03], [a + hd, S + j.out + 0.03]]);
      for (const da of [-0.6, 0.6]) {
        SB(g, a + da - 0.07, a + da + 0.07, j.out + 0.2, j.out + 0.34, 0, 8, "#d19a3a", "#a8782a", "#dcae58");
        g.strokeStyle = "#a8782a"; g.lineWidth = Math.max(0.8, 1.3 * Z); seg(g, SP(a + da, j.out + 0.27, 8), SP(a + da, j.out + 0.98, 4.5));
      }
      lampPost(g, glow, a + hd - 0.15, S + j.out + 0.14, 0, 12, null);
    }
    if (so.cargo) {
      const c = so.cargo;
      southApron(g, c.a0, c.a1, c.out);
      g.strokeStyle = "#55585f"; g.lineWidth = Math.max(0.6, Z);
      for (const r of [c.r0, c.r1]) seg(g, SP(c.a0 + 0.3, r, 0), SP(c.a1 - 0.6, r, 0));
      for (let a = c.a0 + 1.6; a < c.a1; a += 5.4) lampPost(g, glow, a, S + 0.07, 0, 18, null);
      // The yard: two rows of boxes along the back of the apron, with aisles.
      // The row by the city is one or two high, so nothing on the ring road
      // ever has to stand in front of a box painted before it.
      for (let k = 0, a = c.a0 + 0.45; a + 1 < c.a1 - 0.5; k++, a += 1.06) {
        if (hash(k, 3, 611) < 0.22) continue;
        for (let row = 0; row < 2; row++) {
          const o0 = row ? 0.64 : 0.14, tiers = 1 + Math.floor(hash(k, row, 612) * (row ? 3 : 2));
          for (let t = 0; t < tiers; t++) cargoBox(g, a, a + 1, o0, o0 + 0.4, t * 7, boxOf(k, row * 4 + t, 613), asIs);
        }
      }
    }
  }
  /** The cruise wharf and its low passenger shed. */
  function paintCruiseGround(g, glow) {
    const so = south(), S = so.S;
    if (!so.cruise) return;
    const c = so.cruise, h0 = c.a0 + 1.2, h1 = c.a0 + 5.2, wins = [];
    southApron(g, c.a0, c.a1, c.out);
    SB(g, h0, h1, 0.18, 0.86, 0, 6.5, "#e9e4d8", "#c9c3b6");
    for (let a = h0 + 0.25; a < h1 - 0.3; a += 0.5) wins.push([SP(a, 0.86, 1.6), SP(a + 0.3, 0.86, 1.6), SP(a + 0.3, 0.86, 5), SP(a, 0.86, 5)]);
    for (const w of wins) gpoly(g, w, "#35505c");
    glow.push(() => { if (LIGHT.lamps > 0.3) for (const w of wins) gpoly(g, w, "#f2c77e"); });
    SB(g, h0 - 0.1, h1 + 0.1, 0.1, 1.02, 6.5, 7.6, "#3f8a90", "#2e6a6f", "#4a9aa0");
    for (const a of [c.a0 + 0.6, c.a0 + 6.2, c.a1 - 0.5]) lampPost(g, glow, a, S + c.out - 0.3, 0, 16, [a + 0.2, S + c.out + 0.45]);
  }
  /** Paint `paint` once per zoom, pixel ratio and hour into a bitmap covering
   *  a box on the south quay, and blit it: `da` tiles along the quay (one
   *  crane painted, four stood), `dy` px down (a ship on the swell). Past
   *  PSPR_MAX pixels it is painted live instead: at that zoom little else is
   *  on screen, and a bitmap that size is memory better not held. Every point
   *  is a translation of the camera, so a pan only moves the blit. */
  const PSPR = new Map(), PSPR_MAX = 2.6e6;
  function portSprite(id, bx, paint, da, dy) {
    const Z = zoom, dpr = DPR(), S = grid.h, m = 6 * Z, shx = da * 32 * Z, shy = da * 16 * Z + dy;
    const x0 = sx(bx.a0, S + bx.o1) - m, x1 = sx(bx.a1, S + bx.o0) + m, y0 = sy(bx.a0, S + bx.o0) - bx.z1 * Z - m, y1 = sy(bx.a1, S + bx.o1) - bx.z0 * Z + m;
    if (x1 + shx < 0 || x0 + shx > canvas.clientWidth || y1 + shy < 0 || y0 + shy > canvas.clientHeight) return;
    const cw = Math.ceil((x1 - x0) * dpr) + 2, ch = Math.ceil((y1 - y0) * dpr) + 2;
    if (cw * ch > PSPR_MAX) { ctx.save(); ctx.translate(shx, shy); paint(ctx); ctx.restore(); return; }
    const key = [Z, dpr, LIGHT.key, grid.w, grid.h].join(",");
    let s = PSPR.get(id);
    if (!s || s.key !== key) {
      if (!s) { s = { cv: document.createElement("canvas"), key: "", dx: 0, dy: 0 }; PSPR.set(id, s); }
      const ox = Math.floor(x0 * dpr), oy = Math.floor(y0 * dpr);
      s.cv.width = cw; s.cv.height = ch;
      const g = s.cv.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, -ox, -oy); g.lineCap = "round";
      paint(g);
      s.dx = ox - x0 * dpr; s.dy = oy - y0 * dpr; s.key = key;
    }
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(s.cv, Math.round((x0 + shx) * dpr + s.dx), Math.round((y0 + shy) * dpr + s.dy));
    ctx.restore();
  }
  const STS_SPAN = 0.6;   // a crane's legs stand wider apart than the box it lifts is long
  /** A ship-to-shore crane's portal on its two rails: the bogies, four legs,
   *  the ties between them. */
  function stsPortal(g, ac, c) {
    const T = tinted, R = T("#c94a3c"), RS = T("#98372c"), RT = T("#d65a4b"), hw = 0.065, sp = STS_SPAN;
    const row = (r) => {
      SB(g, ac - sp - 0.12, ac + sp + 0.12, r - 0.09, r + 0.09, 0, 2.4, T("#3a3d45"), T("#2a2c30"), T("#4a4d54"));
      for (const da of [-sp, sp]) SB(g, ac + da - hw, ac + da + hw, r - hw, r + hw, 2.4, 33, R, RS);
      SB(g, ac - sp, ac + sp, r - 0.045, r + 0.045, 9, 11, R, RS, RT);
    };
    row(c.r0);
    for (const da of [-sp, sp]) SB(g, ac + da - 0.04, ac + da + 0.04, c.r0 + hw, c.r1 - hw, 19, 21, R, RS, RT);
    g.strokeStyle = RS; g.lineWidth = Math.max(0.7, 1.1 * zoom); seg(g, SP(ac + sp, c.r0, 21), SP(ac + sp, c.r1, 32));
    row(c.r1);
  }
  /** The crane above its portal: the portal beams, the girder from its back
   *  reach out over the ship, the machinery house, the A-frame and its ties,
   *  the trolley and what hangs from it (a box, when `load`). */
  function stsTop(g, ac, c, load) {
    const T = tinted, R = T("#c94a3c"), RS = T("#98372c"), RT = T("#d65a4b"), sp = STS_SPAN, Z = zoom;
    const tr = load ? 3.4 : 1.6, zs = load ? 27 : 30;
    const beam = (da) => SB(g, ac + da - 0.07, ac + da + 0.07, c.r0 - 0.12, c.r1 + 0.12, 33, 36, R, RS, RT);
    const hang = () => {
      if (load) cargoBox(g, ac - 0.5, ac + 0.5, tr - 0.2, tr + 0.2, zs - 7, BOXES[1], T);
      SB(g, ac - 0.5, ac + 0.5, tr - 0.07, tr + 0.07, zs, zs + 1.2, T("#e2b33c"), T("#b88f2a"), T("#efc55a"));
      g.strokeStyle = T("#2a2c30"); g.lineWidth = Math.max(0.5, 0.7 * Z);
      for (const da of [-0.4, 0.4]) seg(g, SP(ac + da, tr, zs + 1.2), SP(ac + da * 0.3, tr, 34));
      SB(g, ac - 0.16, ac + 0.16, tr - 0.13, tr + 0.13, 33.6, 36, T("#3a3d45"), T("#2a2c30"), T("#4a4d54"));
    };
    // A parked trolley hangs inside the portal, between its two beams; one
    // out over the ship hangs in front of both.
    beam(-sp); if (!load) hang(); beam(sp); if (load) hang();
    SB(g, ac - 0.1, ac + 0.1, 0.32, 4.95, 36, 39, R, RS, RT);
    SB(g, ac - 0.3, ac + 0.3, 0.42, 1.25, 39, 46, T("#e9e4d8"), T("#c9c3b6"), T("#dcd6ca"));
    gpoly(g, [SP(ac + 0.3, 0.55, 41.5), SP(ac + 0.3, 1.1, 41.5), SP(ac + 0.3, 1.1, 44), SP(ac + 0.3, 0.55, 44)], glassOr("#35505c"));
    const apex = SP(ac, c.r1 - 0.05, 58);
    g.strokeStyle = R; g.lineWidth = Math.max(1.2, 2 * Z);
    for (const da of [-sp, sp]) seg(g, SP(ac + da, c.r1, 36), apex);
    g.strokeStyle = RS; g.lineWidth = Math.max(0.6, 0.9 * Z);
    for (const [o, z] of [[4.85, 39.3], [3.3, 39.3], [0.5, 46]]) seg(g, apex, SP(ac, o, z));
  }
  function drawSts(c, i, now, top) {
    const ac = c.cranes[0], da = c.cranes[i] - ac, load = i % 2 === 0;
    if (!top) { portSprite("stsPortal", { a0: ac - 0.8, a1: ac + 0.8, o0: 0.95, o1: 2.25, z0: 0, z1: 34 }, (g) => stsPortal(g, ac, c), da, 0); return; }
    portSprite(load ? "stsTopLoad" : "stsTop", { a0: ac - 0.75, a1: ac + 0.75, o0: 0.25, o1: 5.05, z0: 19, z1: 60 }, (g) => stsTop(g, ac, c, load), da, 0);
    if (LIGHT.lamps > 0.1 && (reduced || (now + i * 430) % 1800 < 1000)) {
      const p = SP(c.cranes[i], c.r1 - 0.05, 59);
      if (p[0] > -10 && p[0] < canvas.clientWidth + 10 && p[1] > -10 && p[1] < canvas.clientHeight + 10) { ctx.fillStyle = "#ff5a4a"; ctx.beginPath(); ctx.arc(p[0], p[1], Math.max(1.2, 1.6 * zoom), 0, Math.PI * 2); ctx.fill(); }
    }
  }
  /** A big ship's hull lying along the quay: its shadow on the water, the
   *  seaward side over a boot stripe, the bow closing to a point at a1, the
   *  deck (zd), a line under the gunwale when the ship carries one. */
  function shipHull(g, sh, zd, bl, rise, col) {
    const Z = zoom, T = tinted, a0 = sh.a0, a1 = sh.a1, oc = sh.oc, w = sh.w, s1 = a1 - bl, zw = -20, zb = zw + 4;
    const p = SP((a0 + a1) / 2 + 0.15, oc + 0.3, -20);
    g.fillStyle = "rgba(8,14,20,.22)"; g.beginPath(); g.ellipse(p[0], p[1], (a1 - a0) * 18.4 * Z, w * 30 * Z, 0.4636, 0, Math.PI * 2); g.fill();
    gpoly(g, [SP(a0, oc + w, zw), SP(s1, oc + w, zw), SP(s1, oc + w, zb), SP(a0, oc + w, zb)], T(col.boot));
    gpoly(g, [SP(a0, oc + w, zb), SP(s1, oc + w, zb), SP(s1, oc + w, zd), SP(a0, oc + w, zd)], T(col.side));
    gpoly(g, [SP(s1, oc + w, zw), SP(a1, oc, zw + 1), SP(a1, oc, zb + 1), SP(s1, oc + w, zb)], T(col.bootBow));
    gpoly(g, [SP(s1, oc + w, zb), SP(a1, oc, zb + 1), SP(a1, oc, zd + rise), SP(s1, oc + w, zd)], T(col.bow));
    gpoly(g, [SP(a0, oc - w, zd), SP(a0, oc + w, zd), SP(s1, oc + w, zd), SP(a1, oc, zd + rise), SP(s1, oc - w, zd)], T(col.deck));
    if (col.line) {
      const u = SP(a0, oc + w, zd - 1.6), v = SP(s1, oc + w, zd - 1.6), x = SP(a1, oc, zd + rise - 1.4);
      g.strokeStyle = T(col.line); g.lineWidth = Math.max(0.8, 1.2 * Z);
      g.beginPath(); g.moveTo(u[0], u[1]); g.lineTo(v[0], v[1]); g.lineTo(x[0], x[1]); g.stroke();
    }
  }
  /** A row of windows along a block's seaward side, and a band across its
   *  forward end. */
  function winRow(g, a0, a1, o, z0, z1, step, wd, fill) {
    g.fillStyle = fill; g.beginPath();
    for (let a = a0; a + wd <= a1; a += step) { const p = SP(a, o, z0), q = SP(a + wd, o, z0), r = SP(a + wd, o, z1), s = SP(a, o, z1); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.lineTo(r[0], r[1]); g.lineTo(s[0], s[1]); g.closePath(); }
    g.fill();
  }
  function winEnd(g, at, o0, o1, z0, z1, fill) { gpoly(g, [SP(at, o0, z0), SP(at, o1, z0), SP(at, o1, z1), SP(at, o0, z1)], fill); }
  const SHIP_W = ["#f3efe6", "#d2cbbd", "#e4ded2"];
  /** The container ship: the house and its funnel aft, the bridge and its
   *  wings, six bays of boxes three across, a foremast. */
  function paintBoxShip(g, sh) {
    const T = tinted, Z = zoom, a0 = sh.a0, a1 = sh.a1, oc = sh.oc, w = sh.w, zd = -5, bl = 1.15, s1 = a1 - bl, glass = glassOr("#35505c");
    const W = T(SHIP_W[0]), WS = T(SHIP_W[1]), WT = T(SHIP_W[2]), h0 = a0 + 0.3, h1 = a0 + 1.5;
    shipHull(g, sh, zd, bl, 2, { boot: "#8f3029", bootBow: "#a83a30", side: "#223a52", bow: "#2d4a66", deck: "#7d7971", line: "#d9d2c0" });
    SB(g, h0, h1, oc - w + 0.06, oc + w - 0.06, zd, zd + 18, W, WS, WT);
    for (const z of [zd + 4, zd + 8.5, zd + 13]) winRow(g, h0 + 0.12, h1 - 0.08, oc + w - 0.06, z, z + 2.2, 0.22, 0.12, glass);
    SB(g, h0 + 0.08, h0 + 0.52, oc - 0.24, oc + 0.24, zd + 18, zd + 27, T("#c0453a"), T("#963329"), T("#cf5a4e"));
    SB(g, h0 + 0.08, h0 + 0.52, oc - 0.24, oc + 0.24, zd + 27, zd + 29.5, T("#2a2c30"), T("#1f2124"), T("#34373d"));
    SB(g, h1 - 0.6, h1, oc - w - 0.08, oc + w + 0.08, zd + 18, zd + 22.5, W, WS, WT);
    winEnd(g, h1, oc - w + 0.02, oc + w - 0.02, zd + 19.4, zd + 21.6, glass);
    winRow(g, h1 - 0.54, h1 - 0.04, oc + w + 0.08, zd + 19.4, zd + 21.6, 0.16, 0.11, glass);
    g.strokeStyle = T("#cfc9be"); g.lineWidth = Math.max(0.7, Z); seg(g, SP(h1 - 0.3, oc, zd + 22.5), SP(h1 - 0.3, oc, zd + 31));
    for (let bay = 0, a = h1 + 0.28; a + 1 <= s1 - 0.1; bay++, a += 1.1) {
      for (let r = 0; r < 3; r++) {
        const o0 = oc - 0.69 + r * 0.47, tiers = Math.max(1, Math.min(3, 1 + Math.floor(hash(bay, r, 621) * 3) - (a + 2.2 > s1 ? 1 : 0)));
        for (let t = 0; t < tiers; t++) cargoBox(g, a, a + 1, o0, o0 + 0.44, zd + t * 7, boxOf(bay * 3 + r, t, 622), T);
      }
    }
    g.strokeStyle = T("#cfc9be"); g.lineWidth = Math.max(0.7, Z); seg(g, SP(a1 - 0.7, oc, zd + 1.5), SP(a1 - 0.7, oc, zd + 12));
  }
  /** The tanker: low in the water, a red deck with its pipes, hatches and a
   *  manifold amidships under two derricks, the house and a blue funnel aft. */
  function paintTanker(g, sh) {
    const T = tinted, Z = zoom, a0 = sh.a0, a1 = sh.a1, oc = sh.oc, w = sh.w, zd = -9, bl = 1, s1 = a1 - bl, glass = glassOr("#35505c");
    const W = T(SHIP_W[0]), WS = T(SHIP_W[1]), WT = T(SHIP_W[2]), h0 = a0 + 0.25, h1 = a0 + 1.35, d0 = h1 + 0.35, d1 = s1 - 0.25, mid = (d0 + d1) / 2;
    const P = T("#c9c3b6"), PS = T("#a8a297"), PT = T("#dcd7cc");
    shipHull(g, sh, zd, bl, 1.5, { boot: "#8f3029", bootBow: "#a83a30", side: "#2a2c30", bow: "#3a3d45", deck: "#a05a45" });
    SB(g, h0, h1, oc - w + 0.06, oc + w - 0.06, zd, zd + 15, W, WS, WT);
    for (const z of [zd + 4, zd + 9.5]) winRow(g, h0 + 0.12, h1 - 0.08, oc + w - 0.06, z, z + 2.2, 0.22, 0.12, glass);
    SB(g, h0 + 0.08, h0 + 0.5, oc - 0.22, oc + 0.22, zd + 15, zd + 23, T("#2d5f8a"), T("#224a6c"), T("#3f729c"));
    SB(g, h0 + 0.079, h0 + 0.501, oc - 0.221, oc + 0.221, zd + 19, zd + 20.6, W, WS);
    SB(g, h1 - 0.5, h1, oc - w - 0.06, oc + w + 0.06, zd + 15, zd + 19, W, WS, WT);
    winEnd(g, h1, oc - w + 0.02, oc + w - 0.02, zd + 16.1, zd + 18.2, glass);
    winRow(g, h1 - 0.44, h1 - 0.04, oc + w + 0.06, zd + 16.1, zd + 18.2, 0.16, 0.11, glass);
    g.fillStyle = T("#874637");
    for (let a = d0 + 0.3; a < d1; a += 0.62) for (const o of [-0.4, 0.4]) { const p = SP(a, oc + o, zd); g.beginPath(); g.ellipse(p[0], p[1], 5 * Z, 2.5 * Z, 0, 0, Math.PI * 2); g.fill(); }
    for (let a = d0 + 0.6; a < d1; a += 1.24) SB(g, a - 0.03, a + 0.03, oc - w + 0.12, oc + w - 0.12, zd + 0.6, zd + 1.6, P, PS, PT);
    SB(g, mid - 0.22, mid + 0.22, oc - w + 0.08, oc + w - 0.08, zd, zd + 3.6, T("#d19a3a"), T("#a8782a"), T("#dcae58"));
    SB(g, d0, d1, oc - 0.09, oc + 0.09, zd + 1.6, zd + 3.2, P, PS, PT);
    for (const da of [-0.32, 0.32]) SB(g, mid + da - 0.05, mid + da + 0.05, oc - 0.05, oc + 0.05, zd + 3.2, zd + 13, W, WS);
    g.strokeStyle = P; g.lineWidth = Math.max(0.7, Z);
    seg(g, SP(mid - 0.32, oc, zd + 13), SP(mid - 0.32, oc - 0.6, zd + 9)); seg(g, SP(mid + 0.32, oc, zd + 13), SP(mid + 0.32, oc + 0.6, zd + 9));
    seg(g, SP(a1 - 0.6, oc, zd + 1), SP(a1 - 0.6, oc, zd + 10));
  }
  /** The liner: a white hull with two rows of portholes, three decks set in
   *  one above the other with their windows, lifeboats along the lowest, a
   *  pool, a funnel aft and a mast with its dome forward. */
  function paintLiner(g, sh) {
    const T = tinted, Z = zoom, a0 = sh.a0, a1 = sh.a1, oc = sh.oc, w = sh.w, zd = -4, bl = 1.5, s1 = a1 - bl, glass = glassOr("#35505c");
    const W = T("#f6f3ec"), WS = T("#d6d1c6"), WT = T("#e9e5dc");
    gpoly(g, [SP(a0 + 3, 1.5, 0), SP(a0 + 3.3, 1.5, 0), SP(a0 + 3.3, oc - w, zd), SP(a0 + 3, oc - w, zd)], T("#9ea3a8"));
    shipHull(g, sh, zd, bl, 2.5, { boot: "#2d5f8a", bootBow: "#3f729c", side: "#f1ede4", bow: "#fbf9f4", deck: "#c9b08a", line: "#2d5f8a" });
    winRow(g, a0 + 0.3, s1 - 0.1, oc + w, zd - 9, zd - 7.4, 0.3, 0.1, T("#2a3440"));
    winRow(g, a0 + 0.3, s1 - 0.1, oc + w, zd - 5.4, zd - 3.8, 0.3, 0.1, glass);
    const decks = [[a0 + 0.35, s1 - 0.25, 0.07, zd, zd + 7], [a0 + 0.7, s1 - 0.95, 0.15, zd + 7, zd + 13.5], [a0 + 1.05, s1 - 1.7, 0.24, zd + 13.5, zd + 19.5]];
    decks.forEach(([t0, t1, inset, z0, z1], i) => {
      const o0 = oc - w + inset, o1 = oc + w - inset;
      SB(g, t0, t1, o0, o1, z0, z1, W, WS, WT);
      winRow(g, t0 + 0.14, t1 - 0.1, o1, z0 + 1.6, z0 + 4.2, 0.26, 0.15, glass);
      winEnd(g, t1, o0 + 0.1, o1 - 0.1, z0 + 1.8, z0 + 4.6, i === 2 ? T("#2a3440") : glass);
      if (i === 0) for (let a = t0 + 0.5; a + 0.42 < t1 - 0.4; a += 0.7) SB(g, a, a + 0.42, o1, o1 + 0.1, z0 + 4.7, z0 + 6.6, T("#e07a2e"), T("#b45f22"), T("#ec8e46"));
    });
    const t0 = decks[2][0], t1 = decks[2][1], zt = zd + 19.5;
    gpoly(g, [SP(t0 + 1.7, oc - 0.3, zt), SP(t0 + 2.6, oc - 0.3, zt), SP(t0 + 2.6, oc + 0.3, zt), SP(t0 + 1.7, oc + 0.3, zt)], T("#4aa3c4"));
    SB(g, t0 + 0.3, t0 + 1.1, oc - 0.28, oc + 0.28, zt, zt + 9, T("#2d5f8a"), T("#224a6c"), T("#3f729c"));
    SB(g, t0 + 0.299, t0 + 1.101, oc - 0.281, oc + 0.281, zt + 5.6, zt + 7.3, T("#e2b33c"), T("#b88f2a"));
    g.strokeStyle = T("#cfc9be"); g.lineWidth = Math.max(0.7, Z); seg(g, SP(t1 - 0.5, oc, zt), SP(t1 - 0.5, oc, zt + 9));
    { const p = SP(t1 - 0.5, oc, zt + 9.6); g.fillStyle = W; g.beginPath(); g.arc(p[0], p[1], Math.max(1.5, 2.6 * Z), 0, Math.PI * 2); g.fill(); }
  }
  // A big ship rides the swell slowly and a little: under a px at the home zoom.
  const swell = (now, k) => (reduced ? 0 : Math.sin(now / 1700 + k) * 0.7 * zoom);
  const shipBox = (sh, z1) => ({ a0: sh.a0 - 0.7, a1: sh.a1 + 0.7, o0: sh.oc - sh.w - 1.3, o1: sh.oc + sh.w + 1, z0: -22, z1 });
  function drawBoxShip(sh, now) { portSprite("boxShip", shipBox(sh, 30), (g) => paintBoxShip(g, sh), 0, swell(now, 0)); }
  function drawTanker(sh, now) { portSprite("tanker", shipBox(sh, 18), (g) => paintTanker(g, sh), 0, swell(now, 2.1)); }
  function drawLiner(sh, now) { portSprite("liner", shipBox(sh, 30), (g) => paintLiner(g, sh), 0, swell(now, 4.2)); }

  /* ------------------------------ live on the shore -------------------- */
  /** Surf running up the beach, waves breaking on the breakwater's seaward
   *  face, and the breakwater's harbour light blinking green after dark. */
  function drawShore(now) {
    const Z = zoom, s = shore(), pa = s.pier, t = now / 1000, W = canvas.clientWidth, H = canvas.clientHeight;
    const A = P3(s.a0, -4.2, -20), B = P3(s.a1, -4.2, -20);
    const seen = Math.max(A[0], B[0]) > -60 && Math.min(A[0], B[0]) < W + 300 * Z && Math.max(A[1], B[1]) > -60 && Math.min(A[1], B[1]) < H + 60;
    if (seen && !reduced) {
      const fade = 1 - 0.75 * LIGHT.night;
      ctx.lineCap = "round";
      for (const ph of [0, 2.1]) {
        const u = 0.5 + 0.5 * Math.sin(t * 0.8 + ph), bw = -4.25 - u * 0.35;
        ctx.strokeStyle = "rgba(240,246,248," + ((0.12 + 0.28 * (1 - u)) * fade).toFixed(3) + ")"; ctx.lineWidth = Math.max(1, 1.8 * Z);
        ctx.beginPath();
        for (const [p, q] of [[s.a0 + 0.3, pa - 0.55], [pa + 0.55, s.a1 - 0.3]]) { const P = P3(p, bw, -20), Q = P3(q, bw, -20); ctx.moveTo(P[0], P[1]); ctx.lineTo(Q[0], Q[1]); }
        ctx.stroke();
      }
      ctx.lineWidth = Math.max(1, 1.5 * Z);
      bwPoints(0.5).forEach((p, i) => {
        if (p.b > -2) return;
        const u = 0.5 + 0.5 * Math.sin(t * 1.3 + i * 0.9), c = P3(p.a - p.db * 0.62, p.b + p.da * 0.62, -20);
        ctx.strokeStyle = "rgba(240,246,248," + ((0.06 + 0.24 * u) * fade).toFixed(3) + ")";
        ctx.beginPath(); ctx.ellipse(c[0], c[1], (4 + 5 * u) * Z, (1.6 + 1.8 * u) * Z, 0, 0.35, Math.PI - 0.35); ctx.stroke();
      });
    }
    const tip = bwPoints(10).pop(), q = P3(tip.a, tip.b, 16);
    if (LIGHT.lamps > 0.1 && (reduced || now % 2400 < 900) && q[0] > -20 && q[0] < W + 20 && q[1] > -20 && q[1] < H + 20) {
      glowSpot(ctx, q[0], q[1], 14 * Z, "110,240,150", 0.6);
      ctx.fillStyle = "#bfffd0"; ctx.beginPath(); ctx.arc(q[0], q[1], Math.max(1.2, 1.8 * Z), 0, Math.PI * 2); ctx.fill();
    }
  }

  /* ------------------------------ inside: the cartoon kit -------------- */
  // Insides are drawn in DESIGN units: a 700 x 760 stage fitted to the panel
  // (the house, the factory, the street), or a 700-wide column as tall as the
  // tower needs (scrolled). Thick dark outlines, flat fills, one shade.
  const OL = "#1d1a26";
  const HAND = "600 {px}px 'Segoe Print', 'Comic Sans MS', 'Chalkboard SE', ui-rounded, ui-sans-serif, sans-serif";
  const SANS = "{w} {px}px ui-sans-serif, system-ui, 'Segoe UI', sans-serif";
  const font = (tpl, px, w) => tpl.replace("{px}", String(px)).replace("{w}", String(w || 700));
  function path(c, pts) { c.beginPath(); c.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) c.lineTo(pts[i][0], pts[i][1]); c.closePath(); }
  function fs(c, fill, lw) { if (fill) { c.fillStyle = fill; c.fill(); } if (lw) { c.strokeStyle = OL; c.lineWidth = lw; c.lineJoin = "round"; c.stroke(); } }
  function rr(c, x, y, w, h, r, fill, lw) { c.beginPath(); if (r && c.roundRect) c.roundRect(x, y, w, h, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2)); else c.rect(x, y, w, h); fs(c, fill, lw); }
  function ov(c, x, y, rx, ry, fill, lw, rot) { c.beginPath(); c.ellipse(x, y, Math.max(0.1, rx), Math.max(0.1, ry), rot || 0, 0, Math.PI * 2); fs(c, fill, lw); }
  function pg(c, pts, fill, lw) { path(c, pts); fs(c, fill, lw); }
  function ln(c, x0, y0, x1, y1, col, lw, cap) { c.strokeStyle = col; c.lineWidth = lw; c.lineCap = cap || "round"; c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke(); }
  function tx(c, s, x, y, f, col, align, base) { c.font = f; c.fillStyle = col; c.textAlign = align || "left"; c.textBaseline = base || "alphabetic"; c.fillText(s, x, y); }
  function glowAt(c, x, y, r, rgb, a) { glowSpot(c, x, y, r, rgb, a); }
  function wrapLines(c, s, maxW, f) {
    c.font = f;
    const words = String(s || "").split(/\s+/).filter(Boolean), lines = [];
    let cur = "";
    for (const w of words) {
      const t = cur ? cur + " " + w : w;
      if (c.measureText(t).width > maxW && cur) { lines.push(cur); cur = w; } else cur = t;
    }
    if (cur) lines.push(cur);
    return lines;
  }
  /** Shrink a label until it fits `maxW`, down to `min` px. */
  function fitFont(c, s, maxW, tpl, px, min, w) {
    let p = px;
    for (; p > min; p--) { c.font = font(tpl, p, w); if (c.measureText(s).width <= maxW) break; }
    return font(tpl, p, w);
  }
  /** As fitFont, and a name still wider than `maxW` at `min` px is cut at its end, with "…", until it fits. It returns the
   *  font and the text to draw: a text that fits comes back unchanged, and at least one character is kept. The cut is by
   *  whole characters (a grapheme where the browser can tell, else a code point), so an emoji or an accent is never split. */
  function fitText(c, s, maxW, tpl, px, min, w) {
    const f = fitFont(c, s, maxW, tpl, px, min, w);
    c.font = f;
    if (c.measureText(s).width <= maxW) return { font: f, text: s };
    const ch = typeof Intl !== "undefined" && Intl.Segmenter ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s), (g) => g.segment) : Array.from(s);
    let n = ch.length - 1;
    while (n > 1 && c.measureText(ch.slice(0, n).join("") + "…").width > maxW) n--;
    return { font: f, text: ch.slice(0, Math.max(1, n)).join("") + "…" };
  }
  const FITW = 700, FITH = 760;
  // v11.87: the operator can narrow an inside to a quarter of the screen. It
  // shrinks with the panel down to FIT_FLOOR of its height-fit, and past that it
  // is cropped at both sides (ox goes negative) rather than drawn smaller.
  const FIT_FLOOR = 0.7;
  function fitOf(w, h) {
    const sh = h / FITH, s = Math.min(sh, Math.max(w / FITW, FIT_FLOOR * sh));
    return { s, ox: (w - FITW * s) / 2, oy: h - FITH * s };
  }
  function addHit(hits, F, x0, y0, x1, y1, kind, data) { hits.push({ x0: F.ox + x0 * F.s, y0: F.oy + y0 * F.s, x1: F.ox + x1 * F.s, y1: F.oy + y1 * F.s, kind, data }); }
  /** v12.55: the tag over a computer (a house's, a factory's, a tower floor's),
   *  so it reads as something to click for the stream. (cx, top): its top centre. */
  function viewTag(c, cx, top) {
    rr(c, cx - 45, top, 90, 15, 4, "#f0dd6e", 2.2);
    tx(c, "CLICK TO VIEW", cx, top + 11, font(SANS, 8.5, 900), OL, "center");
  }
  /** v12.55: finished paperwork piled on a Prop's desk, under a flag. A click on
   *  it opens the finished tasks, which the desk's button calls LOGS since v12.75,
   *  so the flag says LOGS too (review N4). (x, base): the pile's left edge and the desk top. */
  const PILE_DX = [0, 1, -1, 1, 0, -1, 1, 0, -1];
  function paperPile(c, x, base) {
    PILE_DX.forEach((dx, i) => rr(c, x + dx, base - 4 - i * 4, 20, 4, 1, i % 3 === 1 ? "#e9e2d2" : "#fbf8ef", 1.6));
    rr(c, x - 7, base - 53, 32, 13, 3, "#57c28a", 2.2);
    tx(c, "LOGS", x + 9, base - 43, font(SANS, 8.5, 900), OL, "center");
  }
  function starField(c, w, h, seed, n) {
    const r = rng(seed);
    for (let i = 0; i < n; i++) {
      const x = r() * w, y = r() * h, a = 0.25 + r() * 0.6;
      c.fillStyle = "rgba(232,234,255," + a.toFixed(2) + ")";
      c.fillRect(Math.round(x), Math.round(y), r() < 0.12 ? 2 : 1, r() < 0.12 ? 2 : 1);
    }
  }
  /** A resident's look, from a seed: skin, hair, hairstyle, shirt. */
  function lookOf(seed, ink) {
    const r = rng(seed);
    return { skin: pickOf(C.skins, r()), hair: pickOf(C.hairs, r()), style: (r() * 4) | 0, ink: ink || pickOf(Object.values(C.inks), r()), blink: r() * 4 };
  }
  /** A head, radius 26, centred at (x, y). o: dir (0 faces you, 1 faces
   *  right), eyes ("open" | "shut"), mood ("smile" | "flat" | "frown"),
   *  talk, hat ("hard"), t, lw. */
  function head(c, x, y, lk, o) {
    const lw = o.lw, t = o.t || 0, side = o.dir === 1;
    if (lk.style === 2) rr(c, x - 29, y - 20, 58, 52, 18, lk.hair, lw);
    if (!side) { ov(c, x - 25, y + 3, 6, 7, lk.skin, lw); ov(c, x + 25, y + 3, 6, 7, lk.skin, lw); }
    else ov(c, x - 6, y + 3, 6, 7, lk.skin, lw);
    ov(c, x, y, 26, 26, lk.skin, lw);
    c.beginPath(); c.ellipse(x - (side ? 4 : 0), y - 7, 28, 22, 0, Math.PI, 0); c.closePath(); fs(c, lk.hair, lw);
    if (lk.style === 1) ov(c, x - (side ? 10 : 0), y - 30, 11, 10, lk.hair, lw);
    if (lk.style === 3) for (const [dx, dy] of [[-21, -12], [-9, -24], [7, -25], [20, -13]]) ov(c, x + dx, y + dy, 9, 9, lk.hair, 0);
    if (o.hat === "hard") {
      c.beginPath(); c.ellipse(x, y - 12, 29, 25, 0, Math.PI, 0); c.closePath(); fs(c, "#e8b83a", lw);
      rr(c, x - 35, y - 15, 70, 8, 4, "#d4a22c", lw);
      ln(c, x, y - 36, x, y - 16, "rgba(0,0,0,.2)", 3);
    }
    const shut = o.eyes === "shut" || (!o.still && ((t + lk.blink) % 4.2) < 0.13);
    const eyes = side ? [[x + 12, y + 1]] : [[x - 9, y + 1], [x + 9, y + 1]];
    c.fillStyle = OL; c.strokeStyle = OL; c.lineWidth = 2.6; c.lineCap = "round";
    for (const [ex, ey] of eyes) {
      if (shut) { c.beginPath(); c.arc(ex, ey - 1, 4, 0.15 * Math.PI, 0.85 * Math.PI); c.stroke(); }
      else { c.beginPath(); c.ellipse(ex, ey, 3.2, 4.3, 0, 0, Math.PI * 2); c.fill(); c.fillStyle = "#fff"; c.fillRect(ex - 1.6, ey - 2.6, 1.4, 1.4); c.fillStyle = OL; }
    }
    const mx = side ? x + 15 : x, my = y + 13;
    c.fillStyle = "rgba(226,112,112,.3)";
    if (side) { c.beginPath(); c.ellipse(x + 8, y + 10, 5, 3.5, 0, 0, Math.PI * 2); c.fill(); }
    else { c.beginPath(); c.ellipse(x - 16, y + 9, 5, 3.5, 0, 0, Math.PI * 2); c.ellipse(x + 16, y + 9, 5, 3.5, 0, 0, Math.PI * 2); c.fill(); }
    c.strokeStyle = OL; c.lineWidth = 2.4;
    if (o.talk && Math.sin(t * 13) > 0) { c.fillStyle = "#6b2b2b"; c.beginPath(); c.ellipse(mx, my + 1, 4, 3.4, 0, 0, Math.PI * 2); c.fill(); }
    else if (o.mood === "frown") { c.beginPath(); c.arc(mx, my + 7, 6, 1.2 * Math.PI, 1.8 * Math.PI); c.stroke(); }
    else if (o.mood === "flat") ln(c, mx - 4, my + 1, mx + 4, my + 1, OL, 2.4);
    else { c.beginPath(); c.arc(mx, my - 3, 6, 0.2 * Math.PI, 0.8 * Math.PI); c.stroke(); }
  }
  /** A cartoon person, feet at (x, y), s scaling a figure about 175 units
   *  tall. o: pose (stand | sit | lean | wave | cross | work | cup), dir (0
   *  faces you, 1 right, -1 left), type (typing hands), vest, hat, mood,
   *  talk, eyes, t. */
  function person(c, x, y, s, lk, o) {
    const lw = 3 / s, t = o.t || 0, pose = o.pose || "stand";
    const flip = o.dir === -1, dir = flip ? 1 : o.dir || 0;
    c.save(); c.translate(x, y); c.scale(flip ? -s : s, s);
    const ho = Object.assign({}, o, { lw, dir });
    const pants = o.pants || C.pants, shoe = C.shoe, shirt = lk.ink, skin = lk.skin;
    const arm = (x0, y0, x1, y1, x2, y2) => {
      c.lineCap = "round"; c.lineJoin = "round";
      c.strokeStyle = OL; c.lineWidth = 15; c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.lineTo(x2, y2); c.stroke();
      c.strokeStyle = shirt; c.lineWidth = 10; c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke();
      c.strokeStyle = skin; c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
      c.strokeStyle = shirt; c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1 + (x0 - x1) * 0.1, y1 + (y0 - y1) * 0.1); c.stroke();
      ov(c, x2, y2, 6.5, 6.5, skin, lw);
    };
    const vest = () => {
      if (!o.vest) return;
      rr(c, -17, -110, 12, 54, 4, o.vest, 0); rr(c, 5, -110, 12, 54, 4, o.vest, 0);
      rr(c, -17, -80, 34, 5, 0, "#e8e8e0", 0);
    };
    if (pose === "sit" || pose === "lean") {
      const bob = o.type ? Math.sin(t * 17) * 2.2 : 0, bob2 = o.type ? Math.sin(t * 17 + 2) * 2.2 : 0;
      if (pose === "sit") arm(4, -104, 32, -76, 66, -84 + bob2);
      rr(c, -16, -64, 58, 22, 10, pants, lw);
      rr(c, 28, -52, 17, 50, 8, pants, lw);
      ov(c, 44, -4, 14, 6.5, shoe, lw);
      c.save(); c.translate(-2, -56); c.rotate(pose === "lean" ? -0.24 : 0.04);
      rr(c, -22, -62, 42, 66, 16, shirt, lw);
      vest();
      rr(c, -5, -70, 12, 12, 3, skin, 0);
      if (pose === "lean") arm(8, -54, -26, -78, -8, -106);
      head(c, 2, -94, lk, ho);
      c.restore();
      if (pose === "sit") arm(6, -106, 34, -78, 70, -86 + bob);
      else { rr(c, 4, -96, 20, 10, 5, shirt, lw); }
    } else {
      const breathe = o.still ? 0 : Math.sin(t * 2.2) * 1.3;
      if (dir === 1) { rr(c, -14, -64, 14, 62, 7, pants, lw); rr(c, 0, -64, 14, 62, 7, pants, lw); ov(c, -2, -4, 13, 6, shoe, lw); ov(c, 14, -4, 13, 6, shoe, lw); }
      else { rr(c, -17, -64, 14, 62, 7, pants, lw); rr(c, 3, -64, 14, 62, 7, pants, lw); ov(c, -12, -4, 12, 6, shoe, lw); ov(c, 12, -4, 12, 6, shoe, lw); }
      const bob = Math.sin(t * 16) * 2;
      if (pose === "work") arm(0, -112 + breathe, 26, -86, 52, -96 + bob);
      rr(c, -25, -126 + breathe, 50, 68 - breathe, 18, shirt, lw);
      vest();
      rr(c, -6, -136 + breathe, 12, 14, 3, skin, 0);
      if (pose === "stand" || pose === "cup" || pose === "wave") arm(-24, -116 + breathe, -32, -86, -30, -60);
      if (pose === "stand") arm(24, -116 + breathe, 32, -86, 30, -60);
      if (pose === "wave") arm(24, -116 + breathe, 44, -142, 40 + Math.sin(t * 9) * 12, -174);
      if (pose === "cup") {
        arm(24, -116 + breathe, 30, -84, 10, -96);
        rr(c, 2, -110, 20, 22, 4, "#e9e3d6", lw); ln(c, 22, -104, 28, -98, OL, 3);
        if (!o.still) for (let i = 0; i < 2; i++) { const ph = (t * 0.7 + i * 0.5) % 1; c.globalAlpha = 1 - ph; ln(c, 8 + i * 8 + Math.sin(ph * 6) * 3, -114 - ph * 20, 8 + i * 8 + Math.sin(ph * 6 + 1) * 3, -120 - ph * 20, "#d8dce4", 2.4); c.globalAlpha = 1; }
      }
      if (pose === "cross") { rr(c, -30, -100 + breathe, 60, 17, 8, shirt, lw); ov(c, -28, -92 + breathe, 6.5, 6.5, skin, lw); ov(c, 28, -92 + breathe, 6.5, 6.5, skin, lw); }
      if (pose === "work") arm(8, -114 + breathe, 34, -88, 60, -98 - bob);
      head(c, dir ? 3 : 0, -160 + breathe, lk, ho);
    }
    c.restore();
  }
  /** A speech bubble. lead (optional): a small drawing before the words,
   *  { w, draw(c, left, midY) }, given its own width and a 6 px gap. */
  function speech(c, x, y, textStr, f, anchorX, anchorY, maxW, lead) {
    const lines = wrapLines(c, textStr, maxW || 220, f);
    c.font = f;
    const lh = parseInt(f.match(/(\d+)px/)[1], 10) * 1.3, lw = lead ? lead.w + 6 : 0;
    const w = Math.max(...lines.map((l) => c.measureText(l).width)) + 30 + lw, h = lines.length * lh + 22;
    const bx = x - w / 2, by = y - h;
    pg(c, [[anchorX - 12, by + h - 2], [anchorX + 12, by + h - 2], [anchorX, anchorY]], "#fbf8f1", 3);
    rr(c, bx, by, w, h, 18, "#fbf8f1", 3);
    rr(c, anchorX - 11, by + h - 6, 22, 8, 0, "#fbf8f1", 0);
    lines.forEach((l, i) => tx(c, l, x + lw / 2, by + 14 + lh * (i + 0.72), f, "#1d1a26", "center"));
    if (lead) lead.draw(c, bx + 15, by + h / 2);
  }
  /** The held Prop's embarrassed face, drawn (never an emoji, so it
   *  is the same on every system): a round face, dot eyes, a flat mouth, a
   *  blush on each cheek and one sweat drop. (x, cy): its left edge and middle. */
  const SORRY_FACE = { w: 23, draw(c, x, cy) {
    const cx = x + 9;
    ov(c, cx, cy, 9, 9, "#f0c674", 2);
    ov(c, cx - 5.4, cy + 2.6, 2.2, 1.3, "rgba(255,122,150,.85)", 0); ov(c, cx + 5.4, cy + 2.6, 2.2, 1.3, "rgba(255,122,150,.85)", 0);
    ov(c, cx - 3.2, cy - 1.6, 1.3, 1.5, OL, 0); ov(c, cx + 3.2, cy - 1.6, 1.3, 1.5, OL, 0);
    ln(c, cx - 2.6, cy + 4.2, cx + 2.6, cy + 4.2, OL, 1.6);
    const dx = cx + 10, dy = cy - 6;
    c.beginPath(); c.moveTo(dx, dy - 5); c.quadraticCurveTo(dx + 3, dy - 1, dx + 3, dy + 1); c.arc(dx, dy + 1, 3, 0, Math.PI); c.quadraticCurveTo(dx - 3, dy - 1, dx, dy - 5); c.closePath();
    fs(c, "#6fd3ff", 1.4);
  } };
  /** A gear with `n` teeth, turned to angle `a`. */
  function gear(c, x, y, r, n, a, fill, lw) {
    const pts = [], ri = r * 0.8;
    for (let i = 0; i < n * 2; i++) {
      const ang = a + (i / (n * 2)) * Math.PI * 2, rad = i % 2 ? ri : r;
      const half = (Math.PI / (n * 2)) * 0.55;
      pts.push([x + Math.cos(ang - half) * rad, y + Math.sin(ang - half) * rad], [x + Math.cos(ang + half) * rad, y + Math.sin(ang + half) * rad]);
    }
    pg(c, pts, fill, lw);
    ov(c, x, y, r * 0.42, r * 0.42, "rgba(0,0,0,.18)", 0);
    ov(c, x, y, r * 0.18, r * 0.18, "#2a2c31", lw);
  }


  /* ------------------------------ inside: faces ------------------------ */
  // A Prop's avatar, or a cloud folder's (v11.45): the same ten 1-bit
  // sprites the desk draws, in the same ink, drawn cell by cell with an
  // outline and one shade so it reads as a character. The MODEL carries the
  // pixel map (index.html builds it from its own set), so this file owns no
  // second copy of the faces that could drift from the desk's.
  const faceInk = (face) => (face && face.hex) || C.inks[face && face.ink] || C.inks.slate;
  /** PROMPIT's own face (v12.55, redrawn from the operator's picture): a
   *  rounded-square robot head under an antenna with a ball, its eyes shut
   *  in a smile, blush on the cheeks and an open smile, in the logo's green.
   *  City Hall's clerk wears it. Not a Prop face: nothing can choose it.
   *  A 10 x 10 map cannot hold its curves, so the map is the head alone and
   *  `art` draws the rest over it (drawFace calls it last, in cell units). */
  const PROMPIT_FACE = { id: "prompit", hex: "#1fe86a", mo: "bob",
    m: ["..........", "..........", ".########.", "##########", "##########", "##########", "##########", "##########", "##########", ".########."],
    eyes: [],
    art(c, x0, y0, cell, ch) {
      const X = (u) => x0 + u * cell, Y = (v) => y0 + v * ch, dark = "#15131c", lw = Math.max(1.2, cell * 0.3);
      c.fillStyle = OL; c.fillRect(X(4.7) - lw, Y(1), cell * 0.6 + lw * 2, ch * 1.05);
      c.fillStyle = "#19c058"; c.fillRect(X(4.7), Y(1), cell * 0.6, ch * 1.05);
      ov(c, X(5), Y(0.72), cell * 0.66, ch * 0.66, "#1fe86a", lw);
      c.fillStyle = "rgba(255,255,255,.7)"; c.fillRect(X(4.62), Y(0.36), Math.max(1, cell * 0.3), Math.max(1, ch * 0.3));
      c.strokeStyle = dark; c.lineWidth = Math.max(1.4, cell * 0.5); c.lineCap = "round";
      for (const ex of [3.1, 6.9]) { c.beginPath(); c.ellipse(X(ex), Y(5.5), cell * 0.9, ch * 0.9, 0, Math.PI * 1.08, Math.PI * 1.92); c.stroke(); }
      for (const bx of [1.75, 8.25]) ov(c, X(bx), Y(6.7), cell * 0.85, ch * 0.5, "rgba(255,122,150,.8)", 0);
      c.beginPath(); c.ellipse(X(5), Y(6.6), cell * 1.45, ch * 1.6, 0, 0, Math.PI); c.closePath(); c.fillStyle = dark; c.fill();
      c.save(); c.beginPath(); c.ellipse(X(5), Y(6.6), cell * 1.45, ch * 1.6, 0, 0, Math.PI); c.closePath(); c.clip();
      ov(c, X(5), Y(8.3), cell * 0.95, ch * 0.75, "#ff7a96", 0);
      c.restore();
    } };
  /** One concierge for every tower's lobby, not any provider's mascot: the
   *  same face in the company's ink, a little cap above it. */
  const CONCIERGE = { id: "concierge", mo: "bob",
    m: ["...####...", "..######..", "..........", "..######..", ".########.", "##########", "##########", "##########", ".########.", "..######.."],
    eyes: [[3, 5, 1, 1], [6, 5, 1, 1]], marks: [[4, 7, 2, 0.6]] };
  /** (cx, by): the bottom centre of the full 10 x 10 sprite. o: t, move
   *  (its own motion), blink, shut (eyes closed), rows (draw only the top
   *  rows, for a head above a blanket), hop. */
  function drawFace(c, cx, by, cell, face, o) {
    if (!face || !face.m) return;
    const t = o.t || 0, m = face.m, n = o.rows || 10, ink = hx(faceInk(face));
    let dx = 0, dy = 0, sq = 1;
    if (o.move) {
      if (face.mo === "bob") dy = -Math.abs(Math.sin(t * 3.4)) * cell * 0.55;
      else if (face.mo === "sway") dx = Math.sin(t * 2.8) * cell * 0.4;
      else if (face.mo === "squash") sq = 1 + Math.sin(t * 5.2) * 0.06;
      else dy = -Math.abs(Math.sin(t * 2.2)) * cell * 0.3;
    }
    if (o.hop) dy -= Math.abs(Math.sin(t * 6)) * cell * 2.4;
    const ch = cell * sq, x0 = cx - 5 * cell + dx, y0 = by - 10 * ch + dy;
    const on = (x, y) => y >= 0 && y < n && x >= 0 && x < 10 && m[y][x] === "#";
    const gr = Math.max(1.2, cell * 0.3);
    c.fillStyle = OL;
    for (let y = 0; y < n; y++) for (let x = 0; x < 10; x++) if (on(x, y)) c.fillRect(x0 + x * cell - gr, y0 + y * ch - gr, cell + gr * 2, ch + gr * 2);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < 10; x++) {
        if (!on(x, y)) continue;
        const f = !on(x, y - 1) ? 1.16 : (!on(x, y + 1) || y >= 8) ? 0.8 : !on(x + 1, y) ? 0.9 : 1;
        c.fillStyle = css(ink, f);
        c.fillRect(x0 + x * cell, y0 + y * ch, cell + 0.6, ch + 0.6);
      }
    }
    const shut = o.shut || (o.blink && ((t + (o.blinkOff || 0)) % 4.3) < 0.14);
    const scan = face.mo === "scan" && o.move ? Math.round(Math.sin(t * 2)) : 0;
    for (const [ex, ey, ew, eh, ek] of face.eyes) {
      if (ey >= n) continue;
      const X = x0 + (ex + scan) * cell;
      if (shut) { c.fillStyle = "#15131c"; c.fillRect(X, y0 + (ey + eh) * ch - ch * 0.4, ew * cell, ch * 0.4); }
      else {
        c.fillStyle = "#15131c";
        if (ek === "o") { c.beginPath(); c.ellipse(X + ew * cell / 2, y0 + (ey + eh / 2) * ch, ew * cell / 2, eh * ch / 2, 0, 0, Math.PI * 2); c.fill(); }
        else c.fillRect(X, y0 + ey * ch, ew * cell, eh * ch);
        c.fillStyle = "rgba(255,255,255,.85)"; c.fillRect(X, y0 + ey * ch, Math.max(1, cell * 0.38), Math.max(1, ch * 0.38));
      }
    }
    if (face.marks) { c.fillStyle = "#15131c"; for (const [mx, my, mw, mh] of face.marks) c.fillRect(x0 + mx * cell, y0 + my * ch, mw * cell, mh * ch); }
    if (face.art) face.art(c, x0, y0, cell, ch);
  }
  /** A face in an inside (v11.78): drawn once into a bitmap at the panel's
   *  scale and blitted, open-eyed or blinking, instead of re-laying its
   *  hundred-odd pixels every frame. Its motion (bob, sway, squash, a hop)
   *  moves or stretches the bitmap; only a scanning face, whose eyes move
   *  inside it, draws live. */
  const FACE_BMP = new Map();
  function faceStill(c, cx, by, cell, face, o) {
    if (!face || !face.m) return;
    if (o.move && face.mo === "scan") { drawFace(c, cx, by, cell, face, o); return; }
    const k = c.getTransform().a, t = o.t || 0;
    let dx = 0, dy = 0, sq = 1;
    if (o.move) {
      if (face.mo === "bob") dy = -Math.abs(Math.sin(t * 3.4)) * cell * 0.55;
      else if (face.mo === "sway") dx = Math.sin(t * 2.8) * cell * 0.4;
      else if (face.mo === "squash") sq = 1 + Math.sin(t * 5.2) * 0.06;
      else dy = -Math.abs(Math.sin(t * 2.2)) * cell * 0.3;
    }
    if (o.hop) dy -= Math.abs(Math.sin(t * 6)) * cell * 2.4;
    const shut = !!(o.shut || (o.blink && ((t + (o.blinkOff || 0)) % 4.3) < 0.14));
    const key = [face.id, face.ink || "", face.hex || "", cell, k.toFixed(3), shut ? 1 : 0, o.rows || 10].join("|");
    let b = FACE_BMP.get(key);
    if (!b) {
      const pad = Math.ceil(cell * 0.6 + 2), W = 10 * cell + pad * 2, H = 10 * cell + pad * 2;
      const cv = document.createElement("canvas"); cv.width = Math.max(1, Math.ceil(W * k)); cv.height = Math.max(1, Math.ceil(H * k));
      const g = cv.getContext("2d"); g.scale(k, k);
      drawFace(g, W / 2, H - pad, cell, face, { rows: o.rows, shut });
      if (FACE_BMP.size > 96) FACE_BMP.clear();
      b = { cv, W, H, pad };
      FACE_BMP.set(key, b);
    }
    c.drawImage(b.cv, cx - b.W / 2 + dx, by + b.pad - b.H * sq + dy, b.W, b.H * sq);
  }
  /** A hard hat on a face drawn at (cx, by) with this cell size. */
  function hardHat(c, cx, by, cell, t) {
    const top = by - 10 * cell + (t || 0);
    c.beginPath(); c.arc(cx, top + 1.6 * cell, 3.3 * cell, Math.PI, 0); fs(c, "#f0b429", 2.6);
    rr(c, cx - 4.6 * cell, top + 1.3 * cell, 9.2 * cell, 0.9 * cell, 0.4 * cell, "#d99a1c", 2.4);
    rr(c, cx - 0.5 * cell, top - 1.6 * cell, cell, 2.4 * cell, 0.3 * cell, "#d99a1c", 0);
  }
  /** A small face with no outline, for the name chips on the map. */
  function faceChip(c, x, y, cell, face) {
    if (!face || !face.m) return;
    c.fillStyle = faceInk(face);
    for (let yy = 0; yy < 10; yy++) for (let xx = 0; xx < 10; xx++) if (face.m[yy][xx] === "#") c.fillRect(x + xx * cell, y + yy * cell, cell + 0.2, cell + 0.2);
    c.fillStyle = "#15131c";
    for (const [ex, ey, ew, eh] of face.eyes) c.fillRect(x + ex * cell, y + ey * cell, ew * cell, eh * cell);
  }

  /* ------------------------------ inside: pets ------------------------- */
  // Cats and dogs, each from a seeded coat, awake or asleep with the house.
  const CAT_COATS = [
    { base: "#e39a55", dark: "#b8672c", light: "#f7e3c9", stripes: true },
    { base: "#8f949c", dark: "#62676f", light: "#e3e6ea", stripes: true },
    { base: "#2f2c33", dark: "#1a181d", light: "#f0ede6", stripes: false },
    { base: "#efe4d2", dark: "#9c7a58", light: "#fbf7f0", stripes: false, points: true },
  ];
  const DOG_COATS = [
    { base: "#d9a45a", dark: "#b07a36", light: "#f3dcb2", ears: "flop" },
    { base: "#b9773f", dark: "#2d2521", light: "#f6f0e6", ears: "flop", saddle: true },
    { base: "#dd8e40", dark: "#b56a27", light: "#f8efe2", ears: "prick" },
    { base: "#8d949e", dark: "#3b4048", light: "#f3f3f5", ears: "prick", mask: true },
  ];
  const PINK = "#e9a3a8", NOSE = "#e7848f";
  function cat(c, x, y, s, k, o) {
    const t = o.t || 0, lw = 2.6;
    c.save(); c.translate(x, y); c.scale(s, s); c.lineCap = "round"; c.lineJoin = "round";
    if (o.pose === "sleep") {
      const br = o.still ? 0 : Math.sin(t * 1.4) * 1.2;
      ov(c, 2, 1, 32, 5, "rgba(0,0,0,.18)", 0);
      c.strokeStyle = OL; c.lineWidth = 10;
      c.beginPath(); c.moveTo(26, -6); c.quadraticCurveTo(28, 4, 4, 3); c.quadraticCurveTo(-14, 2, -24, -2); c.stroke();
      c.strokeStyle = k.base; c.lineWidth = 6.5; c.stroke();
      ov(c, 5, -12 - br / 2, 28, 14 + br, k.base, lw);
      if (k.stripes) for (const dx of [-4, 6, 16]) { c.beginPath(); c.arc(dx, -10, 10, 1.15 * Math.PI, 1.6 * Math.PI); c.strokeStyle = k.dark; c.lineWidth = 2.6; c.stroke(); }
      pg(c, [[-27, -20], [-25, -35], [-16, -25]], k.base, lw); pg(c, [[-12, -24], [-6, -36], [-3, -21]], k.base, lw);
      pg(c, [[-25, -23], [-24, -31], [-19, -25]], PINK, 0); pg(c, [[-10, -24], [-6.5, -32], [-5.5, -23]], PINK, 0);
      ov(c, -15, -14, 13.5, 11.5, k.base, lw);
      if (k.points) ov(c, -15, -11, 7.5, 5.5, k.dark, 0);
      ov(c, -15, -9.5, 6, 4, k.light, 0);
      c.strokeStyle = OL; c.lineWidth = 1.9;
      c.beginPath(); c.arc(-20, -16, 3, 0.15 * Math.PI, 0.85 * Math.PI); c.stroke();
      c.beginPath(); c.arc(-10, -16, 3, 0.15 * Math.PI, 0.85 * Math.PI); c.stroke();
      pg(c, [[-17, -11.5], [-13, -11.5], [-15, -9.5]], NOSE, 0);
      ov(c, -24, -11, 2.6, 1.8, "rgba(236,120,140,.35)", 0); ov(c, -6, -11, 2.6, 1.8, "rgba(236,120,140,.35)", 0);
    } else {
      const sw = o.still ? 0 : Math.sin(t * 1.8) * 7;
      ov(c, 0, 1, 21, 4, "rgba(0,0,0,.18)", 0);
      c.strokeStyle = OL; c.lineWidth = 9;
      c.beginPath(); c.moveTo(12, -6); c.quadraticCurveTo(30, -4, 30 + sw * 0.3, -22); c.quadraticCurveTo(30 + sw, -36, 22 + sw, -40); c.stroke();
      c.strokeStyle = k.base; c.lineWidth = 5.5; c.stroke();
      ov(c, 0, -20, 16, 20, k.base, lw);
      ov(c, 0, -17, 8.5, 13, k.light, 0);
      if (k.stripes) for (const yy of [-30, -22, -14]) { ln(c, -15, yy, -9, yy + 2, k.dark, 2.4); ln(c, 15, yy, 9, yy + 2, k.dark, 2.4); }
      rr(c, -10, -12, 8, 12, 4, k.base, lw); rr(c, 2, -12, 8, 12, 4, k.base, lw);
      ov(c, -6, -1, 5, 3, k.light, 2); ov(c, 6, -1, 5, 3, k.light, 2);
      pg(c, [[-15, -48], [-13, -66], [-2, -54]], k.base, lw); pg(c, [[15, -48], [13, -66], [2, -54]], k.base, lw);
      pg(c, [[-12, -51], [-11.5, -61], [-5, -54]], PINK, 0); pg(c, [[12, -51], [11.5, -61], [5, -54]], PINK, 0);
      ov(c, 0, -44, 16, 14, k.base, lw);
      if (k.points) ov(c, 0, -40, 9, 7, k.dark, 0);
      if (k.stripes) { ln(c, -5, -57, -4, -51, k.dark, 2.4); ln(c, 0, -58, 0, -52, k.dark, 2.4); ln(c, 5, -57, 4, -51, k.dark, 2.4); }
      ov(c, 0, -38, 7, 5, k.light, 0);
      const blink = !o.still && ((t + 0.7) % 3.7) < 0.14;
      for (const ex of [-6, 6]) {
        if (blink) ln(c, ex - 3, -45, ex + 3, -45, OL, 2);
        else { ov(c, ex, -45, 3.8, 4.4, "#b9cf57", 1.8); ov(c, ex, -45, 1.4, 3.6, "#1d1a26", 0); ov(c, ex - 1.2, -46.5, 1.1, 1.1, "#fff", 0); }
      }
      pg(c, [[-2, -40.5], [2, -40.5], [0, -38.5]], NOSE, 0);
      c.strokeStyle = OL; c.lineWidth = 1.5;
      c.beginPath(); c.arc(-1.8, -37.6, 1.8, 0.1 * Math.PI, 0.9 * Math.PI); c.stroke();
      c.beginPath(); c.arc(1.8, -37.6, 1.8, 0.1 * Math.PI, 0.9 * Math.PI); c.stroke();
      c.strokeStyle = "rgba(29,26,38,.5)"; c.lineWidth = 1;
      for (const [a, b2] of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) { c.beginPath(); c.moveTo(a * 6, -39); c.lineTo(a * 17, -39 + b2 * 2.5); c.stroke(); }
      ov(c, -10, -39, 3, 2, "rgba(236,120,140,.35)", 0); ov(c, 10, -39, 3, 2, "rgba(236,120,140,.35)", 0);
    }
    c.restore();
  }
  function dog(c, x, y, s, k, o) {
    const t = o.t || 0, lw = 2.6;
    c.save(); c.translate(x, y); c.scale(s, s); c.lineCap = "round"; c.lineJoin = "round";
    if (o.pose === "sleep") {
      const br = o.still ? 0 : Math.sin(t * 1.2) * 1.4;
      ov(c, 0, 1, 38, 5, "rgba(0,0,0,.18)", 0);
      ov(c, 30, -8, 8, 4, k.base, lw, -0.4);
      ov(c, 8, -12 - br / 2, 30, 13 + br, k.base, lw);
      if (k.saddle) ov(c, 12, -18, 18, 7, k.dark, 0);
      rr(c, -34, -9, 26, 9, 4.5, k.base, lw);
      ov(c, -22, -17, 15, 12.5, k.base, lw);
      if (k.mask) ov(c, -22, -22, 10, 5, k.dark, 0);
      ov(c, -33, -12, 8.5, 6.5, k.light, 2);
      ov(c, -39.5, -13, 3, 2.4, "#1d1a26", 0);
      if (k.ears === "flop") ov(c, -13, -14, 5.5, 10.5, k.dark, lw, 0.5);
      else pg(c, [[-19, -27], [-13, -38], [-9, -25]], k.base, lw);
      c.strokeStyle = OL; c.lineWidth = 1.9; c.beginPath(); c.arc(-25, -19, 3, 0.15 * Math.PI, 0.85 * Math.PI); c.stroke();
    } else {
      const wag = o.still ? 0 : Math.sin(t * 10) * 0.55;
      ov(c, 0, 1, 25, 4.5, "rgba(0,0,0,.18)", 0);
      c.save(); c.translate(14, -12); c.rotate(-0.9 + wag); ov(c, 0, -12, 4.5, 12.5, k.base, lw); if (k.mask) ov(c, 0, -21, 3, 3.2, k.light, 0); c.restore();
      ov(c, -15, -10, 9, 10, k.base, lw); ov(c, 15, -10, 9, 10, k.base, lw);
      ov(c, 0, -26, 18, 22, k.base, lw);
      if (k.saddle) ov(c, 0, -34, 14, 10, k.dark, 0);
      ov(c, 0, -24, 10, 15, k.light, 0);
      rr(c, -11, -22, 9, 22, 4.5, k.base, lw); rr(c, 2, -22, 9, 22, 4.5, k.base, lw);
      ov(c, -6.5, -1, 5.5, 3, k.light, 2); ov(c, 6.5, -1, 5.5, 3, k.light, 2);
      rr(c, -12, -44, 24, 5, 2.5, o.collar || "#c9403f", 2); ov(c, 0, -37.5, 3, 3, "#e3b84a", 1.6);
      if (k.ears === "prick") {
        pg(c, [[-15, -58], [-12, -76], [-3, -62]], k.base, lw); pg(c, [[15, -58], [12, -76], [3, -62]], k.base, lw);
        pg(c, [[-12, -61], [-11, -71], [-6, -62]], PINK, 0); pg(c, [[12, -61], [11, -71], [6, -62]], PINK, 0);
      }
      ov(c, 0, -56, 17, 15, k.base, lw);
      if (k.mask) ov(c, 0, -62, 12, 7, k.dark, 0);
      if (k.ears === "flop") { ov(c, -17, -54, 6, 12.5, k.dark, lw, 0.3); ov(c, 17, -54, 6, 12.5, k.dark, lw, -0.3); }
      ov(c, 0, -47, 9.5, 7, k.light, 2);
      const pant = o.still ? 0 : (Math.sin(t * 5) > 0 ? 1.6 : 0);
      rr(c, -2.6, -44, 5.2, 6 + pant, 2.6, NOSE, 1.4);
      ln(c, -4.5, -45, 0, -43.5, OL, 1.4); ln(c, 4.5, -45, 0, -43.5, OL, 1.4);
      ov(c, 0, -50.5, 4.2, 3, "#1d1a26", 0); ov(c, -1.3, -51.4, 1.2, 0.8, "#fff", 0);
      const blink = !o.still && ((t + 1.3) % 4.1) < 0.14;
      for (const ex of [-7, 7]) {
        if (blink) ln(c, ex - 3, -58, ex + 3, -58, OL, 2);
        else { ov(c, ex, -58, 3.4, 3.8, "#2a1e16", 0); ov(c, ex - 1, -59.4, 1.1, 1.1, "#fff", 0); }
      }
      if (k.saddle) { ov(c, -7, -64, 2, 1.2, "#e9c49a", 0); ov(c, 7, -64, 2, 1.2, "#e9c49a", 0); }
      ov(c, -11, -51, 3, 2, "rgba(236,120,140,.3)", 0); ov(c, 11, -51, 3, 2, "rgba(236,120,140,.3)", 0);
    }
    c.restore();
  }
  /** Which pets live in a house, from its seed: a cat, a dog, or both. */
  function petsOf(seed) {
    const r = rng(seed + 77), roll = r();
    const catK = pickOf(CAT_COATS, r()), dogK = pickOf(DOG_COATS, r());
    return { cat: roll < 0.4 || roll >= 0.8 ? catK : null, dog: roll >= 0.4 ? dogK : null, collar: pickOf(Object.values(C.inks), r()) };
  }

  /* ------------------------------ inside: the file cabinet ------------- */
  // Every inside has one (v11.45): a click on it shows the folder's tree and
  // its files beside the scene, where the desktop view would show them.
  function cabinet(c, x, y, w, h, drawers) {
    ov(c, x + w / 2, y + h + 2, w * 0.62, 5, "rgba(0,0,0,.2)", 0);
    rr(c, x, y, w, h, 4, "#7c858f", 3);
    rr(c, x + 4, y + 3, w - 8, 4, 2, "#a8b0b9", 0);
    const dh = (h - 12) / drawers;
    for (let i = 0; i < drawers; i++) {
      const dy = y + 9 + i * dh;
      rr(c, x + 5, dy, w - 10, dh - 4, 3, "#8f98a2", 2.2);
      rr(c, x + w / 2 - 9, dy + dh - 12, 18, 4, 2, "#4d545c", 1.6);
      rr(c, x + w / 2 - 11, dy + 4, 22, 9, 1.5, "#efe8d6", 1.4);
      if (i === 0) tx(c, "FILES", x + w / 2, dy + 11.2, font(SANS, 6.5, 900), "#3a3440", "center");
    }
  }
  /** Paint the outside of a scene into its own layer, lay the hour's
   *  darkness over it, and put it down: the rooms drawn after stay lit. */
  function darkLayer(c, draw) {
    const cv = document.createElement("canvas"); cv.width = c.canvas.width; cv.height = c.canvas.height;
    const g = cv.getContext("2d"); g.setTransform(c.getTransform()); g.lineJoin = "round"; g.lineCap = "round";
    draw(g);
    darken(g, cv.width, cv.height);
    c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.drawImage(cv, 0, 0); c.restore();
  }
  /** The sky over a whole panel for the hour, in screen space: the gradient,
   *  the stars at night, the moon or the sun. */
  function panelSky(c, w, h, seed) {
    const L = LIGHT, g = c.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, css(L.sky[0])); g.addColorStop(0.5, css(L.sky[1])); g.addColorStop(0.95, css(L.sky[2]));
    c.fillStyle = g; c.fillRect(0, 0, w, h);
    if (L.stars > 0.05) { c.save(); c.globalAlpha = L.stars; starField(c, w, h * 0.55, seed + 3, 90); c.restore(); }
    // THE panel's one sun and one moon (v11.77), where the city has them: on
    // the right, at the height the hour gives, both at dawn and dusk. This is
    // the only place an inside draws a sky body; a window never does.
    // Noon and midnight at 80% across: at 66% the house's chimney stood in
    // front of the sun at noon and the moon at midnight.
    const P = skyPhase(L.h), at = (a, lo) => [w * (0.8 + 0.14 * Math.cos(a)), h * (lo - 0.26 * Math.max(0, Math.sin(a)))];
    if (P.moonUp) {
      const [mx, my] = at(P.ma, 0.34), bite = css(mixc(L.sky[0], L.sky[1], Math.min(1, my / (h * 0.5))));
      glowSpot(c, mx, my, 60, "240,236,210", 0.25 * L.night);
      ov(c, mx, my, 18, 18, "rgba(239,233,210," + (0.35 + 0.65 * L.night).toFixed(3) + ")", 0);
      ov(c, mx + 8, my - 5, 16, 16, bite, 0);
    }
    if (P.sunUp) {
      const [sx0, sy0] = at(P.sa, 0.36), warm = L.sun < 0.6;
      glowSpot(c, sx0, sy0, 110, warm ? "255,196,130" : "255,250,225", 0.5);
      ov(c, sx0, sy0, 22, 22, warm ? "#ffd29a" : "#fffbe8", 0);
    }
  }
  /** A view through a window for the hour, clipped to the pane: the sky's
   *  colour, stars sized to the pane, a wisp of cloud by day. NEVER a sun or a
   *  moon (v11.77): the scene has one, in its own sky, and a window that drew
   *  its own put four moons in one house and one per floor in the tower. */
  function windowView(c, x, y, w, h, seed) {
    const L = LIGHT, g = c.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, css(L.sky[0])); g.addColorStop(1, css(L.sky[2]));
    c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip();
    c.fillStyle = g; c.fillRect(x, y, w, h);
    if (L.stars > 0.05) { c.globalAlpha = L.stars; c.translate(x, y); starField(c, w, h, seed, Math.max(2, Math.round(w * h / 400))); c.translate(-x, -y); c.globalAlpha = 1; }
    else if (L.night < 0.45 && w >= 60) { ov(c, x + w * 0.35, y + h * 0.45, w * 0.18, h * 0.07, "rgba(255,255,255,.55)", 0); ov(c, x + w * 0.45, y + h * 0.41, w * 0.12, h * 0.07, "rgba(255,255,255,.55)", 0); }
    c.restore();
  }

  /* ------------------------------ inside: the Prop's house ----------- */
  // A dollhouse cutaway: the attic under the roof, the bedroom upstairs with
  // the task board over the bed, the study downstairs with the computer, a
  // file cabinet under the stairs, the pets. The Prop is its own avatar.
  function houseStill(c, w, h, e) {
    const F = fitOf(w, h), L = houseLook(e), ink = inkOf(e, "teal"), seed = L.seed;
    panelSky(c, w, h, seed);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 4, vx1 = (w - F.ox) / F.s + 4;
    // Outside, in the hour's light: the garden, the chimney, the roof and the
    // attic under it, the walls' outer band, the foundation, the porch lamp.
    darkLayer(c, (g) => {
      rr(g, vx0, 704, vx1 - vx0, 80, 0, "#2f4a2c", 0);
      rr(g, vx0, 704, vx1 - vx0, 6, 0, "#3d5c36", 0);
      for (let i = 0; vx0 + i * 60 < vx1; i++) { const bx = vx0 + i * 60 + (i % 2) * 20; if (bx > 30 && bx < 670) continue; ov(g, bx, 700, 30, 20, "#2a4a2e", 3); ov(g, bx - 10, 694, 14, 11, "#3c6a3c", 0); }
      rr(g, 466, 56, 50, 104, 0, "#8a4a38", 3);
      for (let y = 66; y < 150; y += 12) ln(g, 468, y, 514, y, "rgba(0,0,0,.2)", 2);
      rr(g, 458, 48, 66, 14, 3, "#4d3a33", 3);
      pg(g, [[22, 204], [350, 34], [678, 204]], L.roof, 3.5);
      g.save(); path(g, [[22, 204], [350, 34], [678, 204]]); g.clip();
      for (let row = 0, y = 62; y < 214; row++, y += 20) for (let x = (row % 2) * 17 - 17; x < 720; x += 34) { g.beginPath(); g.arc(x, y, 17, 0, Math.PI); g.strokeStyle = "rgba(0,0,0,.22)"; g.lineWidth = 2.2; g.stroke(); }
      g.restore();
      pg(g, [[96, 192], [350, 78], [604, 192]], "#382c2a", 3);
      ln(g, 350, 80, 350, 192, "#5a4336", 8); ln(g, 190, 192, 350, 110, "#5a4336", 7); ln(g, 510, 192, 350, 110, "#5a4336", 7);
      rr(g, 150, 162, 46, 30, 3, "#8a6a48", 2.5); rr(g, 196, 170, 34, 22, 3, "#a3825a", 2.5); rr(g, 470, 168, 50, 24, 4, "#5e6f7d", 2.5);
      rr(g, 60, 192, 580, 512, 0, L.wall, 3.5);
      rr(g, 18, 192, 664, 12, 5, "#4a3a32", 3);
      rr(g, 44, 704, 612, 26, 3, "#6b665f", 3.5);
      for (let x = 90; x < 650; x += 64) ln(g, x, 706, x, 728, "rgba(0,0,0,.22)", 2);
      rr(g, 644, 588, 12, 22, 3, "#2f2b28", 2.5);
      if (e.partner) {
        rr(g, 676, 636, 7, 68, 2, "#4a3322", 2.5);
        rr(g, 660, 614, 40, 28, 7, "#35609f", 3); rr(g, 696, 596, 5, 22, 1, "#d24a4a", 2);
      }
    });
    c.save(); c.beginPath(); c.arc(350, 140, 22, 0, Math.PI * 2); c.clip(); windowView(c, 328, 118, 44, 44, seed + 13); c.restore();
    ov(c, 350, 140, 22, 22, null, 3); ln(c, 328, 140, 372, 140, "#5a4336", 3); ln(c, 350, 118, 350, 162, "#5a4336", 3);
    // The rooms, lit from inside whatever the hour.
    const paper = mixHex(ink, "#e6ddd0", 0.72), paperD = mixHex(ink, "#e6ddd0", 0.45);
    rr(c, 76, 208, 548, 222, 0, paper, 3);
    c.save(); c.beginPath(); c.rect(76, 208, 548, 222); c.clip();
    const pat = seed % 3;
    c.globalAlpha = 0.3; c.fillStyle = paperD;
    if (pat === 0) for (let x = 84; x < 624; x += 34) c.fillRect(x, 208, 12, 222);
    else if (pat === 1) for (let y = 222; y < 430; y += 26) for (let x = 90 + ((y / 26) % 2) * 13; x < 624; x += 26) { c.beginPath(); c.arc(x, y, 3.2, 0, Math.PI * 2); c.fill(); }
    else for (let y = 220; y < 430; y += 30) for (let x = 90 + ((y / 30) % 2) * 15; x < 624; x += 30) { c.beginPath(); c.moveTo(x, y - 6); c.lineTo(x + 6, y); c.lineTo(x, y + 6); c.lineTo(x - 6, y); c.closePath(); c.fill(); }
    c.globalAlpha = 1; c.restore();
    rr(c, 76, 410, 548, 20, 0, "#7a583c", 3);
    for (let x = 110; x < 624; x += 62) ln(c, x, 412, x, 428, "rgba(0,0,0,.25)", 2);
    rr(c, 60, 430, 580, 16, 0, "#533b2c", 3);
    const paint = mixHex(L.wall, "#efe8dc", 0.4);
    rr(c, 76, 446, 548, 258, 0, paint, 3);
    rr(c, 76, 594, 548, 92, 0, "#6c4e36", 3);
    for (let x = 90; x < 610; x += 70) rr(c, x, 608, 54, 64, 4, "rgba(0,0,0,.12)", 0);
    rr(c, 76, 590, 548, 8, 0, "#5a3f2b", 2.5);
    rr(c, 76, 684, 548, 20, 0, "#654630", 3);
    for (let x = 100; x < 624; x += 58) ln(c, x, 686, x, 702, "rgba(0,0,0,.25)", 2);
    // Upstairs: the railing, the window on the hour, the nightstand, the bed,
    // the task board over it.
    ln(c, 76, 380, 176, 380, "#5a3f2b", 7);
    for (let x = 84; x <= 172; x += 14) ln(c, x, 382, x, 410, "#5a3f2b", 4);
    rr(c, 184, 244, 106, 104, 4, "#5e4632", 3);
    windowView(c, 192, 252, 90, 88, seed + 11);
    ln(c, 237, 252, 237, 340, "#5e4632", 5); ln(c, 192, 296, 282, 296, "#5e4632", 5);
    rr(c, 178, 346, 118, 10, 3, "#6d5240", 3);
    rr(c, 226, 330, 18, 16, 3, "#b0604a", 2.5); ov(c, 231, 322, 7, 10, "#4f8a4a", 2, -0.4); ov(c, 240, 320, 6, 9, "#5c9a55", 2, 0.4);
    ln(c, 172, 240, 302, 240, "#3c2c22", 4);
    const cur = mixHex(ink, "#2a1f2a", 0.35);
    pg(c, [[176, 240], [206, 240], [200, 300], [214, 352], [182, 352], [186, 300]], cur, 3);
    pg(c, [[268, 240], [298, 240], [294, 300], [300, 352], [268, 352], [276, 300]], cur, 3);
    rr(c, 318, 366, 50, 46, 4, "#6a4a32", 3); ln(c, 322, 388, 364, 388, "rgba(0,0,0,.3)", 2); ov(c, 343, 396, 3, 3, "#d9b25a", 0);
    rr(c, 336, 348, 16, 18, 3, "#8c7a6a", 2.5);
    rr(c, 376, 314, 20, 98, 6, "#5c3f2b", 3);
    rr(c, 596, 344, 18, 68, 5, "#5c3f2b", 3);
    rr(c, 388, 354, 214, 42, 8, "#e6e1d7", 3);
    ov(c, 428, 350, 30, 14, "#f3efe7", 3);
    ov(c, 500, 424, 104, 8, mixHex(ink, "#d9cdb8", 0.6), 2.5);
    rr(c, 404, 222, 204, 106, 7, "#5a3e28", 3.5);
    rr(c, 412, 230, 188, 90, 3, "#b8895c", 0);
    const cr = rng(seed + 5);
    c.fillStyle = "rgba(90,58,30,.35)"; for (let i = 0; i < 70; i++) c.fillRect(412 + cr() * 186, 230 + cr() * 88, 2, 2);
    c.save(); c.translate(466, 276); c.rotate(-0.025);
    rr(c, -52, -40, 128, 82, 3, "#fbf8ef", 2.5);
    ln(c, -46, -22, 70, -22, "#d25a5a", 2);
    tx(c, "NEXT UP", -46, -27, font(SANS, 11, 800), "#b84848");
    const note = e.note || "queue empty";
    const lines = wrapLines(c, note, 112, font(HAND, 11));
    lines.slice(0, 4).forEach((l, i) => tx(c, i === 3 && lines.length > 4 ? l.slice(0, Math.max(0, l.length - 2)) + "…" : l, -46, -6 + i * 15, font(HAND, 11), "#28324a"));
    ov(c, 12, -36, 5, 5, "#d24a4a", 2);
    c.restore();
    c.save(); c.translate(584, 250); c.rotate(0.08); rr(c, -12, -12, 24, 24, 2, "#f0dd6e", 2); ln(c, -7, -4, 7, -4, "rgba(0,0,0,.3)", 1.6); ln(c, -7, 2, 5, 2, "rgba(0,0,0,.3)", 1.6); c.restore();
    c.save(); c.translate(584, 296); c.rotate(-0.1); rr(c, -12, -12, 24, 24, 2, "#ee9fb6", 2); ln(c, -7, -2, 7, -2, "rgba(0,0,0,.3)", 1.6); c.restore();
    // Downstairs: the stairs with the file cabinet under them, the clock, the
    // desk and computer, the chair, the shelf, the door with the name plate.
    const stairs = [[76, 446], [76, 684], [236, 684]];
    for (let i = 1; i <= 10; i++) { const x = 236 - i * 16, y = 684 - i * 23.8; stairs.push([x, y + 23.8], [x, y]); }
    pg(c, stairs, "#7a5a3f", 3);
    for (let i = 1; i <= 10; i++) { const x = 236 - i * 16, y = 684 - i * 23.8; ln(c, x, y, x + 16, y, "#9a7654", 3); }
    ln(c, 244, 640, 90, 404, "#4a3322", 5); ln(c, 244, 640, 244, 684, "#4a3322", 5);
    rr(c, 84, 596, 84, 88, 0, "rgba(0,0,0,.22)", 0);
    cabinet(c, 128, 606, 50, 78, 3);   // v11.93: inside the band a narrow panel keeps
    ov(c, 262, 486, 22, 22, "#f3efe4", 3.5); ov(c, 262, 486, 2.5, 2.5, OL, 0);
    for (let i = 0; i < 12; i++) { const a = (i / 12) * Math.PI * 2; ln(c, 262 + Math.cos(a) * 16, 486 + Math.sin(a) * 16, 262 + Math.cos(a) * 19, 486 + Math.sin(a) * 19, OL, 2); }
    rr(c, 190, 628, 58, 10, 4, "#2f3440", 3); rr(c, 186, 556, 14, 78, 6, "#2f3440", 3);
    ln(c, 219, 638, 219, 670, "#23262e", 5); ln(c, 196, 680, 242, 680, "#23262e", 5); ov(c, 196, 682, 4, 4, OL, 0); ov(c, 242, 682, 4, 4, OL, 0);
    rr(c, 244, 602, 216, 14, 3, "#7b5a3e", 3);
    rr(c, 254, 616, 10, 68, 2, "#5e4430", 2.5); rr(c, 398, 616, 54, 56, 3, "#6a4d36", 3); ln(c, 402, 644, 448, 644, "rgba(0,0,0,.3)", 2);
    rr(c, 338, 588, 26, 16, 3, "#3a3d45", 3); rr(c, 292, 522, 118, 72, 8, "#24262d", 3.5);
    viewTag(c, 351, 503);
    // v12.55: the mouse and the mug stand a little to the left, which leaves the
    // desk's right end for the pile of finished paperwork.
    rr(c, 300, 596, 92, 6, 3, "#3c3f48", 2.5); ov(c, 403, 599, 6.5, 4, "#3c3f48", 2.5);
    rr(c, 414, 584, 16, 18, 4, "#e6e0d3", 2.5); ln(c, 430, 589, 435, 596, OL, 3);
    paperPile(c, 439, 602);
    rr(c, 466, 468, 76, 216, 4, "#5e4430", 3);
    const br = rng(seed + 21), bookCols = ["#8a3f3f", "#3f6a8a", "#b08a3a", "#4f7a55", "#6e4f86", "#c2a67a", "#3d3d4d"];
    for (const sy0 of [520, 570, 620, 670]) {
      rr(c, 470, sy0, 68, 6, 0, "#4a3322", 0);
      let bx = 474;
      while (bx < 532) { const bw = 7 + br() * 7, bh = 24 + br() * 18; if (bx + bw > 536) break; rr(c, bx, sy0 - bh, bw, bh, 1.5, pickOf(bookCols, br()), 2); bx += bw + 1; }
    }
    rr(c, 486, 440, 26, 28, 4, "#b0604a", 2.5); ov(c, 492, 428, 9, 15, "#4f8a4a", 2.5, -0.4); ov(c, 506, 426, 8, 14, "#5c9a55", 2.5, 0.35);
    rr(c, 552, 546, 72, 140, 3, "#5a3f2b", 3);
    // The door's plate: the Prop's whole name, cut with "…" only when it cannot fit at the smallest size.
    const door = fitText(c, e.butler || "", 60, SANS, 11, 7, 800);
    rr(c, 554, 522, 68, 18, 3, "#b8914a", 2.5);
    tx(c, door.text, 588, 536, door.font, "#2a1e16", "center");
    rr(c, 560, 554, 58, 130, 3, "#6a4430", 3);
    windowView(c, 570, 566, 38, 34, seed + 17);
    ln(c, 589, 566, 589, 600, "#6a4430", 3);
    rr(c, 568, 614, 42, 26, 3, "rgba(0,0,0,.12)", 0); rr(c, 568, 648, 42, 26, 3, "rgba(0,0,0,.12)", 0);
    ov(c, 604, 626, 4, 4, "#d9b25a", 2);
    if (e.partner) rr(c, 574, 632, 30, 5, 2, "#2a1e16", 0);
    ov(c, 588, 694, 40, 7, "#8a3f3f", 2.5);
    ov(c, 360, 694, 120, 9, mixHex(ink, "#c9bba3", 0.55), 2.5);
    c.restore();
  }
  function houseLive(c, w, h, e, now, hits) {
    const F = fitOf(w, h), t = now / 1000, tt = reduced ? 0 : t, st = e.state, L = houseLook(e), Lt = LIGHT;
    const asleep = st === "asleep", working = st === "working", held = st === "halted";
    const face = e.face, pets = petsOf(L.seed);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    if (!reduced) for (let i = 0; i < 4; i++) {
      const ph = (t * 0.18 + i * 0.25) % 1;
      c.fillStyle = "rgba(160,160,176," + ((1 - ph) * (0.4 - 0.2 * Lt.night)).toFixed(3) + ")";
      c.beginPath(); c.arc(492 + ph * 40 + Math.sin(ph * 5) * 6, 44 - ph * 90, 8 + ph * 16, 0, Math.PI * 2); c.fill();
    }
    if (Lt.lamps > 0.02) { glowAt(c, 650, 596, 60, "255,200,130", 0.35 * Lt.lamps); ov(c, 650, 598, 4, 5, "#ffe1a6", 0); }
    // Upstairs: night in the bedroom when the Prop sleeps after dark.
    const lampOn = asleep && Lt.night > 0.45;
    if (asleep && Lt.night > 0.45) { rr(c, 76, 208, 548, 222, 0, "rgba(16,20,52," + (0.42 * Lt.night).toFixed(3) + ")", 0); glowAt(c, 344, 336, 130, "255,196,120", 0.34); }
    pg(c, [[326, 350], [362, 350], [356, 324], [332, 324]], lampOn ? "#ffe0a0" : "#d9ccb2", 3);
    const quilt = mixHex(inkOf(e, "teal"), "#1d2233", 0.12);
    if (asleep) {
      const b = reduced ? 0 : Math.sin(t * 1.3) * 3;
      faceStill(c, 428, 372, 6, face, { t: tt, rows: 7, shut: true });
      c.beginPath(); c.moveTo(446, 398); c.lineTo(444, 356); c.quadraticCurveTo(478, 330 - b, 530, 344 - b * 0.6); c.quadraticCurveTo(578, 350, 604, 354); c.lineTo(604, 398); c.closePath();
      fs(c, quilt, 3);
      if (!reduced) for (let i = 0; i < 3; i++) {
        const ph = (t * 0.35 + i / 3) % 1;
        c.globalAlpha = Math.sin(ph * Math.PI);
        tx(c, "Z", 404 - ph * 40 + i * 3, 316 - ph * 70, font(SANS, 14 + (2 - i) * 5, 900), "#c9d2ff", "center");
        c.globalAlpha = 1;
      }
    } else rr(c, 446, 352, 158, 44, 8, quilt, 3);
    c.save(); c.beginPath(); c.rect(446, 330, 158, 68); c.clip();
    for (let x = 466; x < 604; x += 26) ln(c, x, 330, x, 398, "rgba(255,255,255,.14)", 2);
    c.restore();
    // Downstairs: the screen, the clock, the mug.
    c.save(); c.beginPath(); if (c.roundRect) c.roundRect(300, 530, 102, 56, 3); else c.rect(300, 530, 102, 56); c.clip();
    if (working) {
      c.fillStyle = "#0d1820"; c.fillRect(300, 530, 102, 56);
      const step = tt * 22, base = Math.floor(step / 8), off = step % 8;
      const cols = ["#6fd3ff", "#8ce99a", "#e8e6de", "#f0c674"];
      for (let i = 0; i < 9; i++) {
        const k = base + i, wd = 18 + hash(k, 3, 7) * 64, ind = hash(k, 4, 7) < 0.4 ? 10 : 0;
        c.fillStyle = cols[k % cols.length]; c.fillRect(306 + ind, 580 - i * 8 + off, wd - ind, 3);
      }
    } else if (held) {
      c.fillStyle = "#2a0e14"; c.fillRect(300, 530, 102, 56);
      if (reduced || ((t * 2) | 0) & 1) tx(c, "HELD", 351, 565, font(SANS, 18, 900), "#ff6b6b", "center");
    } else {
      c.fillStyle = "#090c12"; c.fillRect(300, 530, 102, 56);
      c.globalAlpha = reduced ? 0.6 : 0.35 + 0.3 * Math.sin(t * 1.4);
      ov(c, 351, 558, 9, 9, "#8a93b8", 0); ov(c, 356, 554, 8, 8, "#090c12", 0);
      c.globalAlpha = 1;
    }
    c.restore();
    if (working) glowAt(c, 300, 560, 120, "120,200,240", 0.16);
    const d = new Date(), mins = d.getMinutes() + d.getSeconds() / 60, hrs = (d.getHours() % 12) + mins / 60;
    const ha = (hrs / 12) * Math.PI * 2 - Math.PI / 2, ma = (mins / 60) * Math.PI * 2 - Math.PI / 2;
    ln(c, 262, 486, 262 + Math.cos(ha) * 10, 486 + Math.sin(ha) * 10, OL, 3.2);
    ln(c, 262, 486, 262 + Math.cos(ma) * 15, 486 + Math.sin(ma) * 15, OL, 2.2);
    if (working && !reduced) for (let i = 0; i < 3; i++) {
      const ph = (t * 0.6 + i / 3) % 1;
      c.globalAlpha = (1 - ph) * 0.8;
      ln(c, 417 + i * 5 + Math.sin(ph * 7) * 3, 578 - ph * 26, 417 + i * 5 + Math.sin(ph * 7 + 1) * 3, 584 - ph * 26, "#d8dce4", 2.2);
      c.globalAlpha = 1;
    }
    // The pets: asleep with the house, awake with its Prop.
    const petPose = asleep ? "sleep" : "sit";
    if (pets.dog) dog(c, 372, 690, 0.95, pets.dog, { pose: petPose, t: tt, still: reduced, collar: pets.collar });
    if (pets.cat) {
      if (pets.dog) cat(c, 560, asleep ? 356 : 354, 0.62, pets.cat, { pose: petPose, t: tt, still: reduced });
      else cat(c, 404, 688, 0.95, pets.cat, { pose: petPose, t: tt, still: reduced });
    }
    // The Prop, as its own avatar: typing at the desk, or waiting by a held door.
    if (working) {
      faceStill(c, 238, 634, 9, face, { t: tt, move: !reduced, blink: !reduced });
      const bob = reduced ? 0 : Math.sin(t * 17) * 2.5;
      rr(c, 286, 586 + bob, 12, 9, 3, faceInk(face), 2.4); rr(c, 304, 586 - bob, 12, 9, 3, faceInk(face), 2.4);
    }
    if (held) {
      faceStill(c, 500, 684, 10, face, { t: tt, blink: !reduced });
      rr(c, 566, 606, 46, 22, 4, "#c9403f", 2.5); tx(c, "HELD", 589, 622, font(SANS, 12, 900), "#fff", "center");
      if (reduced || ((t * 2) | 0) & 1) { glowAt(c, 350, 458, 70, "255,70,70", 0.45); ov(c, 350, 456, 9, 7, "#ff4d4d", 2.5); }
      // It says sorry, with a drawn embarrassed face, over the lamp's glow. Raised and set right so it
      // clears the CLICK TO VIEW tag, the LOGS flag and the door's name plate; it takes no click.
      speech(c, 510, 516, "Oops. Sorry.", font(HAND, 20), 500, 580, 240, SORRY_FACE);
    }
    if (e.partner && !reduced) {
      const ph = (t % 7) / 1.6;
      if (ph < 1) { const ex = 589 - ph * 6, ey = 632 + ph * 54; c.save(); c.translate(ex, ey); c.rotate(ph * 1.2); rr(c, -12, -8, 24, 16, 2, "#f3efe4", 2.5); ln(c, -12, -8, 0, 1, OL, 1.6); ln(c, 12, -8, 0, 1, OL, 1.6); c.restore(); }
    }
    if (e.partner) { c.save(); c.translate(578, 690); c.rotate(-0.12); rr(c, -12, -7, 24, 14, 2, "#f3efe4", 2); c.restore(); }
    c.restore();
    // v12.55: the Prop itself is a way in to its SETUP, wherever it is (in bed,
    // at the desk, by the held door), and its paperwork to LOGS. First match
    // wins, so the Prop goes before what it stands in front of.
    if (asleep) addHit(hits, F, 396, 310, 460, 356, "person", e);
    else if (working) addHit(hits, F, 190, 542, 286, 638, "person", e);
    else if (held) addHit(hits, F, 448, 582, 552, 686, "person", e);
    addHit(hits, F, 430, 546, 466, 604, "papers", e);
    addHit(hits, F, 124, 600, 182, 688, "cabinet", { folder: e.folder });
    addHit(hits, F, 290, 520, 412, 604, "computer", e);
    addHit(hits, F, 404, 222, 608, 328, "board", e);
  }

  /* ------------------------------ inside: the factory ------------------ */
  function factoryStill(c, w, h, e) {
    const F = fitOf(w, h), seed = hashStr(e.key || "") + 13, Lt = LIGHT;
    c.fillStyle = "#18161a"; c.fillRect(0, 0, w, h);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 10, vx1 = (w - F.ox) / F.s + 10, vy0 = -F.oy / F.s - 10;
    // Brick, one course at a time, each brick its own shade of fired clay.
    const r = rng(seed);
    for (let row = 0, y = Math.floor(vy0 / 24) * 24; y < 650; row++, y += 24) {
      for (let x = Math.floor(vx0 / 60) * 60 - ((row % 2) * 30); x < vx1; x += 60) {
        const k = r();
        rr(c, x + 1.5, y + 1.5, 57, 21, 2, k < 0.33 ? "#6d3a2f" : k < 0.66 ? "#78402f" : "#633428", 0);
      }
    }
    c.fillStyle = "rgba(20,10,10,.25)"; c.fillRect(vx0, vy0, vx1 - vx0, 650 - vy0);
    const lbl = (e.label || "WORKS").toUpperCase().slice(0, 14);
    tx(c, lbl, 350, 372, fitFont(c, lbl, 600, SANS, 86, 30, 900), "rgba(236,222,196,.1)", "center");
    // The arched windows look out on the hour: the skyline dark against day,
    // lit windows in it after dark.
    const skyline = css(mixc(hx("#7a8594"), hx("#2a2230"), Lt.night));
    for (const wx of [70, 290, 510]) {
      const arch = () => { c.beginPath(); c.moveTo(wx, 300); c.lineTo(wx, 120); c.arc(wx + 60, 120, 60, Math.PI, 0); c.lineTo(wx + 120, 300); c.closePath(); };
      arch();
      const sg = c.createLinearGradient(0, 60, 0, 300); sg.addColorStop(0, css(Lt.sky[0])); sg.addColorStop(0.6, css(Lt.sky[1])); sg.addColorStop(1, css(Lt.sky[2]));
      fs(c, sg, 0);
      c.save(); arch(); c.clip();
      if (Lt.stars > 0.05) { c.globalAlpha = Lt.stars; c.translate(wx, 60); starField(c, 120, 170, seed + wx, 14); c.translate(-wx, -60); c.globalAlpha = 1; }
      c.fillStyle = skyline; for (let i = 0; i < 5; i++) c.fillRect(wx + i * 26 + (hash(wx, i, 3) * 8), 240 - hash(wx, i, 4) * 60, 18, 90);
      if (farLit()) { c.fillStyle = "rgba(255,210,140," + (0.75 * Lt.night).toFixed(3) + ")"; for (let i = 0; i < 8; i++) c.fillRect(wx + 6 + hash(wx, i, 5) * 108, 250 - hash(wx, i, 6) * 40, 3, 3); }
      c.restore();
      arch(); fs(c, null, 5);
      for (const gx of [40, 80]) ln(c, wx + gx, 70, wx + gx, 300, "#2e3136", 5);
      for (let gy = 150; gy < 300; gy += 50) ln(c, wx, gy, wx + 120, gy, "#2e3136", 5);
      rr(c, wx - 8, 300, 136, 12, 2, "#8f877d", 3);
    }
    for (const cx of [26, 246, 466, 686]) {
      rr(c, cx - 12, -60, 24, 710, 0, "#474c54", 3);
      for (let y = 20; y < 640; y += 40) { ov(c, cx - 5, y, 2.2, 2.2, "#2c3035", 0); ov(c, cx + 5, y, 2.2, 2.2, "#2c3035", 0); }
    }
    ln(c, vx0, 54, vx1, 54, "#3b3f46", 12);
    for (let x = Math.floor(vx0 / 110) * 110; x < vx1; x += 110) { ln(c, x, 54, x + 55, 4, "#3b3f46", 7); ln(c, x + 55, 4, x + 110, 54, "#3b3f46", 7); }
    rr(c, vx0, 640, vx1 - vx0, 140, 0, "#55565a", 0);
    for (let x = Math.floor(vx0 / 140) * 140; x < vx1; x += 140) ln(c, x, 660, x - 40, 780, "rgba(0,0,0,.2)", 2);
    ln(c, vx0, 700, vx1, 700, "rgba(0,0,0,.2)", 2);
    ov(c, 140, 720, 50, 9, "rgba(0,0,0,.2)", 0); ov(c, 520, 740, 70, 10, "rgba(0,0,0,.16)", 0);
    c.save(); c.beginPath(); c.rect(vx0, 644, vx1 - vx0, 12); c.clip();
    for (let x = Math.floor(vx0 / 28) * 28; x < vx1; x += 28) pg(c, [[x, 644], [x + 14, 644], [x + 26, 656], [x + 12, 656]], "#d9b73a", 0);
    c.restore();
    ln(c, vx0, 644, vx1, 644, OL, 2); ln(c, vx0, 656, vx1, 656, OL, 2);
    // Crates and a pallet on the left.
    for (const [bx, by, bw] of [[4, 572, 64], [70, 588, 50], [22, 516, 56]]) { rr(c, bx, by, bw, 640 - by > 70 ? 56 : 640 - by, 3, "#9c7a4e", 3); ln(c, bx + 4, by + 4, bx + bw - 4, by + 52, "#7a5c37", 3); ln(c, bx + bw - 4, by + 4, bx + 4, by + 52, "#7a5c37", 3); }
    rr(c, 0, 628, 124, 12, 2, "#7a5c37", 3);
    // The machine the gears live on, the press, the conveyor, the console, and
    // the file cabinet beside it.
    rr(c, 176, 380, 168, 170, 10, "#56655c", 3.5);
    rr(c, 190, 396, 140, 8, 2, "rgba(0,0,0,.18)", 0);
    for (const [bx, by] of [[186, 390], [334, 390], [186, 540], [334, 540]]) ov(c, bx, by, 3, 3, "#2c3330", 0);
    rr(c, 190, 506, 60, 28, 3, "#d9b73a", 2.5); tx(c, "CAUTION", 220, 525, font(SANS, 10, 900), "#1d1a26", "center");
    ov(c, 300, 522, 17, 17, "#e9e3d6", 3);
    rr(c, 396, 356, 84, 104, 6, "#4a5058", 3.5);
    rr(c, 404, 364, 68, 20, 3, "#d9b73a", 2.5);
    for (let i = 0; i < 6; i++) pg(c, [[406 + i * 12, 364], [412 + i * 12, 364], [406 + i * 12, 384], [400 + i * 12, 384]], "#1d1a26", 0);
    rr(c, 140, 566, 440, 18, 5, "#2d2e33", 3.5);
    for (const lx of [160, 300, 440, 560]) rr(c, lx - 6, 584, 12, 56, 2, "#3a3d42", 3);
    rr(c, 520, 460, 130, 100, 8, "#3f454d", 3.5);
    pg(c, [[512, 470], [658, 470], [646, 440], [524, 440]], "#4f5660", 3);
    for (const [bx, col] of [[540, "#e25b52"], [562, "#57c28a"], [584, "#e0b43f"]]) ov(c, bx, 455, 7, 5, col, 2.5);
    rr(c, 604, 448, 38, 12, 3, "#23262c", 2.5);
    ln(c, 586, 440, 586, 404, "#3a3d42", 6);
    rr(c, 536, 330, 100, 76, 6, "#24262d", 3.5);
    viewTag(c, 586, 313);
    // The cabinet stands on the foreground floor at the CENTRE (v11.93). At the
    // right edge it was the first thing a narrow panel cropped away.
    cabinet(c, 327, 646, 46, 92, 3);
    ln(c, 150, 54, 150, 150, "#2e3136", 3); ln(c, 350, 54, 350, 150, "#2e3136", 3); ln(c, 550, 54, 550, 150, "#2e3136", 3);
    rr(c, 250, 322, 200, 50, 6, "#1f2227", 3.5);
    tx(c, "PUMP", 360, 366, font(SANS, 9, 800), "#9aa3ad", "center");
    c.restore();
  }
  function factoryLive(c, w, h, e, now, hits) {
    const F = fitOf(w, h), t = now / 1000, on = e.state === "working", tt = reduced ? 0 : t, Lt = LIGHT;
    const seed = hashStr(e.key || ""), lk = lookOf(seed + 29, "#4b6a8a");
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    // The lamps: swinging a little, pooling light when the floor is running.
    [150, 350, 550].forEach((lx, i) => {
      const ang = on ? Math.sin(tt * 0.9 + i) * 0.05 : Math.sin(tt * 0.5 + i) * 0.015;
      c.save(); c.translate(lx, 150); c.rotate(ang);
      if (on) { c.fillStyle = "rgba(255,214,150,.09)"; c.beginPath(); c.moveTo(-16, 18); c.lineTo(16, 18); c.lineTo(110, 490); c.lineTo(-110, 490); c.closePath(); c.fill(); }
      pg(c, [[-26, 20], [26, 20], [12, 0], [-12, 0]], "#3d434a", 3);
      ov(c, 0, 22, 12, 5, on ? "#ffe2a8" : "#6b6258", 2.5);
      if (on) glowAt(c, 0, 26, 50, "255,214,150", 0.35);
      c.restore();
    });
    // Gears that mesh: the small one turns faster and the other way.
    const a = on ? tt * 1.2 : 0.3;
    gear(c, 234, 446, 46, 12, a, "#9aa1ab", 3);
    gear(c, 306, 420, 28, 8, -a * (12 / 8) + 0.2, "#b1b7bf", 3);
    gear(c, 300, 486, 26, 8, -a * (12 / 8), "#8a919a", 3);
    const nd = on ? -0.4 + Math.sin(tt * 3) * 0.7 : -2.3;
    ln(c, 300, 522, 300 + Math.cos(nd) * 13, 522 + Math.sin(nd) * 13, "#c9403f", 3);
    // The press ram, and sparks when it lands on the belt.
    const ram = on ? Math.abs(Math.sin(tt * 2.1)) : 0;
    rr(c, 424, 384, 28, 60 + ram * 100, 3, "#8a929c", 3);
    rr(c, 412, 440 + ram * 100, 52, 16, 3, "#6d747d", 3);
    if (on && ram > 0.93) {
      for (let i = 0; i < 10; i++) {
        const k = Math.floor(tt * 8), an = -Math.PI * (0.1 + hash(k, i, 60) * 0.8), dd = 16 + hash(k, i, 61) * 50;
        ln(c, 438, 562, 438 + Math.cos(an) * dd, 562 + Math.sin(an) * dd, "#ffd36a", 2.5);
      }
      glowAt(c, 438, 562, 40, "255,200,120", 0.5);
    }
    // The belt and what rides on it.
    c.save(); c.beginPath(); c.rect(140, 566, 440, 18); c.clip();
    const off = on ? (tt * 40) % 22 : 0;
    for (let x = 140 - 22 + off; x < 580; x += 22) ln(c, x, 568, x + 6, 582, "rgba(255,255,255,.12)", 3);
    c.restore();
    for (const rx of [150, 570]) { ov(c, rx, 575, 10, 10, "#6d747d", 3); ln(c, rx, 575, rx + Math.cos(a * 3) * 8, 575 + Math.sin(a * 3) * 8, OL, 2); }
    for (let i = 0; i < 4; i++) {
      const pos = on ? (tt * 40 + i * 110) % 440 : 30 + i * 110, bx = 140 + pos - 16;
      if (bx < 130 || bx > 560) continue;
      rr(c, bx, 534, 32, 32, 3, "#b08a58", 3); ln(c, bx + 16, 534, bx + 16, 566, "#e0c9a0", 4);
    }
    if (on && !reduced) for (let i = 0; i < 4; i++) {
      const ph = (tt * 0.5 + i / 4) % 1;
      c.fillStyle = "rgba(220,220,228," + ((1 - ph) * 0.5).toFixed(3) + ")";
      c.beginPath(); c.arc(120 + ph * 30, 380 - ph * 120, 10 + ph * 22, 0, Math.PI * 2); c.fill();
    }
    rr(c, 108, 386, 24, 40, 3, "#474c54", 3);
    // The shop cat, when this factory keeps one, asleep on the crates.
    if (rng(seed + 91)() < 0.6) cat(c, 50, 517, 0.72, pickOf(CAT_COATS, rng(seed + 92)()), { pose: "sleep", t: tt, still: reduced });
    // The status sign and the console screen.
    ov(c, 272, 347, 9, 9, on ? (reduced || ((tt * 2) | 0) & 1 ? "#57d38c" : "#2e6a4a") : "#8a6a2a", 2.5);
    if (on) glowAt(c, 272, 347, 26, "87,211,140", 0.35);
    tx(c, on ? "RUNNING" : "IDLE", 360, 349, font(SANS, 16, 900), on ? "#8ee8b4" : "#e0b865", "center");
    c.save(); c.beginPath(); c.rect(544, 338, 84, 60); c.clip();
    c.fillStyle = on ? "#0d1a14" : "#0b0c10"; c.fillRect(544, 338, 84, 60);
    if (on) {
      const step = tt * 16, base = Math.floor(step / 7), o2 = step % 7;
      for (let i = 0; i < 9; i++) { const k = base + i; c.fillStyle = k % 5 === 0 ? "#f0c674" : "#8ce99a"; c.fillRect(550, 392 - i * 7 + o2, 14 + hash(k, 9, 1) * 56, 2.5); }
    } else if (reduced || ((tt * 1.2) | 0) & 1) { c.fillStyle = "#8ce99a"; c.fillRect(550, 386, 8, 3); }
    c.restore();
    if (on) glowAt(c, 586, 368, 70, "140,233,154", 0.12);
    const wf = e.face;
    if (wf) {
      const wx = on ? 478 : 492, bobY = on && !reduced ? -Math.abs(Math.sin(tt * 3.4)) * 3 : 0;
      faceStill(c, wx, 640, 8.4, wf, { t: tt, move: on && !reduced, blink: !reduced });
      hardHat(c, wx, 640, 8.4, wf.mo === "bob" ? bobY : 0);
      if (on) { const k = reduced ? 0 : Math.sin(tt * 17) * 2.5; rr(c, wx + 34, 596 + k, 12, 9, 3, faceInk(wf), 2.4); rr(c, wx + 50, 596 - k, 12, 9, 3, faceInk(wf), 2.4); }
      else { rr(c, wx + 30, 606, 22, 26, 4, "#e9e2d4", 2.6); c.beginPath(); c.arc(wx + 54, 618, 7, -1.2, 1.2); c.strokeStyle = OL; c.lineWidth = 2.6; c.stroke(); rr(c, wx + 22, 612, 10, 9, 3, faceInk(wf), 2.2); }
    } else if (on) person(c, 486, 640, 1, lk, { pose: "work", dir: 1, hat: "hard", vest: "#e6862e", t: tt, still: reduced });
    else person(c, 500, 640, 1, lk, { pose: "cup", dir: 0, hat: "hard", vest: "#e6862e", t: tt, still: reduced });
    // An idle floor after dark keeps only the light from outside.
    if (!on && Lt.night > 0.3) { c.fillStyle = "rgba(8,10,28," + (0.4 * Lt.night).toFixed(3) + ")"; c.fillRect(-2000, -2000, 4700, 4760); }
    c.restore();
    addHit(hits, F, 323, 642, 377, 742, "cabinet", { folder: e.folder });
    addHit(hits, F, 520, 330, 650, 560, "computer", e);
  }

  /* ------------------------------ inside: the street ------------------- */
  const SHOPS = ["CAFÉ", "BOOKS", "BAKERY", "FLOWERS", "RECORDS", "TEA", "PLANTS", "NOODLES"];
  const FACADES = ["#7a4b3d", "#566770", "#6c674d", "#6f566a", "#4d6155", "#7d6448"];
  function streetStill(c, w, h, e) {
    const F = fitOf(w, h), seed = hashStr(e.key || "") + 41, Lt = LIGHT;
    panelSky(c, w, h, seed);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 10, vx1 = (w - F.ox) / F.s + 10;
    // The far skyline: grey against the day, dark with lit windows at night.
    const sk = css(mixc(hx("#8793a3"), hx("#1f2338"), Lt.night));
    for (let x = Math.floor(vx0 / 70) * 70; x < vx1; x += 70) {
      const hh = 150 + hash(x, 1, seed) * 190, top = 380 - hh;
      rr(c, x, top, 66, hh + 20, 0, sk, 0);
      if (farLit()) for (let wy = top + 12; wy < 370; wy += 18) for (let wx = x + 8; wx < x + 60; wx += 14) if (hash(wx, wy, seed) < 0.22) { c.fillStyle = "rgba(240,190,110," + (0.75 * Lt.night).toFixed(3) + ")"; c.fillRect(wx, wy, 6, 8); }
    }
    const shopW = 260, first = Math.floor((vx0 - 30) / shopW) - 1, shops = [];
    for (let i = first; i * shopW + 30 < vx1; i++) shops.push(i);
    // The street itself, in the hour's light.
    darkLayer(c, (g) => {
      for (const i of shops) {
        const x = i * shopW + 30, k = hash(i, 7, seed);
        const fac = pickOf(FACADES, k), aw = pickOf(Object.values(C.inks), hash(i, 8, seed)), word = pickOf(SHOPS, hash(i, 9, seed));
        rr(g, x, 150, shopW, 460, 0, fac, 3.5);
        rr(g, x - 6, 142, shopW + 12, 14, 3, mixHex(fac, "#000000", 0.35), 3);
        for (let j = 0; j < 3; j++) {
          const wx = x + 26 + j * 76;
          rr(g, wx, 190, 54, 74, 4, "#3c2e28", 3);
          const gg = g.createLinearGradient(0, 196, 0, 258); gg.addColorStop(0, "#3a4760"); gg.addColorStop(1, "#1a2136");
          rr(g, wx + 6, 196, 42, 62, 2, gg, 0);
          ln(g, wx + 27, 196, wx + 27, 258, "#3c2e28", 3);
          rr(g, wx - 4, 264, 62, 8, 2, mixHex(fac, "#ffffff", 0.2), 2.5);
          if (hash(i, 30 + j, seed) < 0.4) { ov(g, wx + 12, 262, 9, 7, "#4f8a4a", 2); ov(g, wx + 26, 260, 8, 7, "#c8718f", 2); }
        }
        rr(g, x + 20, 300, shopW - 40, 36, 5, "#2a2230", 3);
        tx(g, word, x + shopW / 2, 326, font(SANS, 20, 900), "#f3e6c8", "center");
        const sw0 = x + 22, sw1 = x + shopW - 22;
        g.save(); g.beginPath(); g.rect(sw0 - 4, 344, sw1 - sw0 + 8, 44); g.clip();
        for (let sx0 = sw0 - 4, n = 0; sx0 < sw1 + 4; sx0 += 22, n++) rr(g, sx0, 344, 22, 44, 0, n % 2 ? "#efe6d6" : aw, 0);
        g.restore();
        pg(g, [[sw0 - 4, 344], [sw1 + 4, 344], [sw1 + 4, 388], [sw0 - 4, 388]], null, 3);
        for (let sx0 = sw0 - 4, n = 0; sx0 < sw1 + 4; sx0 += 22, n++) { g.beginPath(); g.arc(sx0 + 11, 388, 11, 0, Math.PI); fs(g, n % 2 ? "#efe6d6" : aw, 3); }
        rr(g, x + 20, 404, 150, 160, 4, "#3c2e28", 3.5);
        rr(g, x + 186, 420, 54, 144, 4, "#3c2e28", 3.5);
      }
      rr(g, vx0, 596, vx1 - vx0, 16, 0, "#3a3438", 3);
      rr(g, vx0, 612, vx1 - vx0, 86, 0, "#6c6862", 0);
      for (let x = Math.floor(vx0 / 64) * 64; x < vx1; x += 64) ln(g, x, 612, x - 20, 698, "rgba(0,0,0,.14)", 2);
      ln(g, vx0, 654, vx1, 654, "rgba(0,0,0,.12)", 2);
      rr(g, vx0, 698, vx1 - vx0, 12, 0, "#8b867e", 3);
      rr(g, vx0, 710, vx1 - vx0, 80, 0, "#2c3035", 0);
      for (let x = Math.floor(vx0 / 90) * 90; x < vx1; x += 90) rr(g, x, 740, 46, 5, 1, "#b8b19a", 0);
      // Street furniture: a bench, a bin, a hydrant, a lamp carrying the
      // street sign. The files travel with the resident (v11.78).
      rr(g, 70, 628, 150, 12, 3, "#7a5638", 3); rr(g, 70, 648, 150, 12, 3, "#7a5638", 3);
      ln(g, 84, 660, 80, 690, "#2c2c30", 6); ln(g, 206, 660, 210, 690, "#2c2c30", 6); ln(g, 84, 640, 84, 660, "#2c2c30", 5); ln(g, 206, 640, 206, 660, "#2c2c30", 5);
      rr(g, 250, 640, 36, 52, 5, "#3e5a45", 3); rr(g, 246, 634, 44, 10, 3, "#2f4636", 3);
      rr(g, 488, 656, 22, 34, 6, "#b33f37", 3); ov(g, 499, 654, 13, 7, "#c9493f", 3); ov(g, 486, 670, 5, 5, "#c9493f", 2.5); ov(g, 512, 670, 5, 5, "#c9493f", 2.5);
      ln(g, 610, 694, 610, 420, "#2a2c31", 9); ln(g, 610, 424, 574, 412, "#2a2c31", 7);
      pg(g, [[556, 414], [590, 414], [584, 400], [562, 400]], "#2a2c31", 3);
      const sign = (e.label || "").slice(0, 18), sw = Math.max(90, Math.min(200, sign.length * 11));
      rr(g, 616, 470, 12 + sw, 28, 3, "#2f6b4f", 3);
      tx(g, sign, 622, 489, font(SANS, 13, 800), "#f3efe4");
      tx(g, "ST", 622 + sw - 16, 489, font(SANS, 9, 800), "#cfe7da");
    });
    // What gives its own light: the shop windows and doors, brighter after
    // dark, and the flats upstairs where someone is home.
    for (const i of shops) {
      const x = i * shopW + 30;
      for (let j = 0; j < 3; j++) {
        if (!(hash(i, 20 + j, seed) < 0.55 && farLit())) continue;
        const wx = x + 26 + j * 76, gg = c.createLinearGradient(0, 196, 0, 258);
        gg.addColorStop(0, "#f2c47e"); gg.addColorStop(1, "#c98a4a");
        rr(c, wx + 6, 196, 42, 62, 2, gg, 0);
        ln(c, wx + 27, 196, wx + 27, 258, "#3c2e28", 3);
      }
      const wg = c.createLinearGradient(0, 404, 0, 560);
      wg.addColorStop(0, css(mixc(hx("#dfe6ea"), hx("#f7d59a"), 0.4 + 0.6 * Lt.night))); wg.addColorStop(1, css(mixc(hx("#aeb9c2"), hx("#d0914f"), 0.4 + 0.6 * Lt.night)));
      rr(c, x + 28, 412, 134, 144, 2, wg, 0);
      for (const sy0 of [456, 506]) { rr(c, x + 28, sy0, 134, 5, 0, "#6a4a32", 0); for (let q = 0; q < 5; q++) rr(c, x + 34 + q * 25, sy0 - 14 - hash(i, q + sy0, seed) * 16, 16, 14 + hash(i, q + sy0, seed) * 16, 2, pickOf(["#8a3f3f", "#3f6a8a", "#4f7a55", "#b08a3a", "#6e4f86"], hash(q, i, sy0)), 2); }
      rr(c, x + 194, 430, 38, 90, 2, "rgba(247,213,154," + (0.35 + 0.35 * Lt.night).toFixed(3) + ")", 0);
      ov(c, x + 228, 530, 3.5, 3.5, "#d9b25a", 0);
    }
    c.restore();
  }
  function streetLive(c, w, h, e, now, hits) {
    const F = fitOf(w, h), t = now / 1000, tt = reduced ? 0 : t, working = e.state === "working", Lt = LIGHT;
    const seed = hashStr(e.key || ""), lk = lookOf(seed + 53, inkOf(e, "sky"));
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 10, vx1 = (w - F.ox) / F.s + 10;
    if (Lt.lamps > 0.02) {
      glowAt(c, 573, 418, 150, "255,206,140", 0.3 * Lt.lamps);
      c.fillStyle = "rgba(255,206,140," + (0.08 * Lt.lamps).toFixed(3) + ")"; c.beginPath(); c.moveTo(562, 418); c.lineTo(584, 418); c.lineTo(660, 698); c.lineTo(480, 698); c.closePath(); c.fill();
      ov(c, 573, 416, 12, 5, "#ffe4ae", 2.5);
    } else ov(c, 573, 416, 12, 5, "#b9bec4", 2.5);
    // Pigeons pecking by the lamp.
    for (const [px, k] of [[544, 0], [576, 1.3]]) {
      const peck = reduced ? 0 : Math.max(0, Math.sin(tt * 3 + k * 2)) * 8;
      ov(c, px, 684, 14, 9, tinted("#7c7f8a"), 2.5);
      ov(c, px + 12, 676 + peck, 6.5, 6.5, tinted("#8b8e99"), 2.5);
      pg(c, [[px + 18, 676 + peck], [px + 24, 678 + peck], [px + 18, 680 + peck]], "#d9a23a", 1.5);
      ln(c, px - 2, 692, px - 2, 698, "#d9a23a", 2); ln(c, px + 4, 692, px + 4, 698, "#d9a23a", 2);
    }
    if (!reduced) for (let i = 0; i < 6; i++) {
      const ph2 = (tt * 0.07 + i / 6) % 1, lx = vx0 + (hash(i, 1, 77) * (vx1 - vx0)) + Math.sin(tt * 1.3 + i) * 30, ly = -40 + ph2 * 760;
      c.save(); c.translate(lx, ly); c.rotate(tt * 1.7 + i); ov(c, 0, 0, 7, 3.5, i % 2 ? "#c8783a" : "#a8532f", 1.5); c.restore();
    }
    // The dog that keeps this resident company, and the resident.
    dog(c, 318, 696, 1.05, pickOf(DOG_COATS, rng(seed + 61)()), { pose: "sit", t: tt, still: reduced, collar: inkOf(e, "sky") });
    const face = e.face;
    if (face) {
      // The resident is this chat's own face, like a Prop or a tower
      // worker, holding its folder: the folder is where its files are.
      faceStill(c, 400, 696, 14, face, { t: tt, move: working && !reduced, blink: !reduced });
      const fx = 360, fy = 648, lift = working && !reduced ? Math.sin(tt * 3) * 2 : 0;
      rr(c, fx + 6, fy - 10 + lift, 30, 13, 3, "#c98f2e", 2.5);
      rr(c, fx, fy + lift, 80, 46, 4, "#e8b24a", 3);
      rr(c, fx + 11, fy + 13 + lift, 58, 20, 2, "#fbf3dc", 1.8);
      tx(c, "FILES", fx + 40, fy + 27.5 + lift, font(SANS, 12, 900), "#3a3440", "center");
      rr(c, fx - 9, fy + 14 + lift, 15, 12, 4, faceInk(face), 2.4); rr(c, fx + 74, fy + 14 + lift, 15, 12, 4, faceInk(face), 2.4);
    } else person(c, 400, 694, 1.3, lk, { pose: "stand", dir: 0, t: tt, still: reduced, talk: working });
    const msg = working ? "Working on it" + ".".repeat(1 + (Math.floor(tt * 2.5) % 3)) : "How can I help you?";
    speech(c, 470, 400, msg, font(HAND, 20), 418, face ? 548 : 452, 240);
    c.restore();
    if (face) addHit(hits, F, 348, 620, 452, 696, "cabinet", { folder: e.folder });
    addHit(hits, F, 326, face ? 552 : 440, 474, 700, "person", e);
  }

  /* ------------------------------ inside: the tower X-ray ------------- */
  // One floor per folder, top floor first; the column scrolls, and only the
  // floors inside the visible band are drawn. The elevator is the scroll bar
  // (v11.45): it runs in a shaft on the right, where it stands is where you
  // are in the tower, and dragging it scrolls.
  const TW = { crown: 320, floor: 250, lobby: 300 };
  // Width-fitted, and it scrolls. Past TOWER_FLOOR it stops shrinking and is
  // cropped on the LEFT (towerOx), so the elevator, which is the scroll bar,
  // stays on screen however narrow the inside is dragged (v11.87).
  const TOWER_FLOOR = 0.6;
  const towerScale = (w) => Math.min(1.25, Math.max(w / FITW, TOWER_FLOOR));
  const towerOx = (w, s) => (FITW * s > w ? w - FITW * s : (w - FITW * s) / 2);
  const towerHeight = (e, w) => Math.round((TW.crown + Math.max(1, (e.levels || []).length) * TW.floor + TW.lobby) * towerScale(w));
  const WALLPAINT = ["#c9d0d6", "#d4cbbf", "#c6d0c2", "#d2c6d0", "#c4ccd8", "#d6cfbd"];
  const CARPET = ["#4a5566", "#5a4a4a", "#46584c", "#56506a", "#4f5a5f"];
  // Offices are drawn in their original frame and shifted left to make room
  // for the shaft; OFS is that shift, SHAFT the shaft's span, CAR its height.
  const OFS = -66, SHAFT = [552, 618], CAR = 140;   // v11.68: tall enough for the worker it carries
  /** v12.75 (review P4): the most pixels the tower's painted bands may hold together (about 64 MB at 4 bytes a pixel). */
  const TOWER_BAND_BUDGET_PX = 16_000_000;
  function towerLive(c, w, vh, top, e, now, hits, ui) {
    const s = towerScale(w), ox = towerOx(w, s), t = now / 1000, tt = reduced ? 0 : t, dpr = DPR(), Lt = LIGHT;
    const levels = e.levels || [], n = levels.length, rows = Math.max(1, n), ink = inkOf(e, "amber");
    const LOB = TW.crown + rows * TW.floor, full = Math.max(vh, towerHeight(e, w));
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = "#0b1422"; c.fillRect(0, 0, w, vh);
    c.setTransform(dpr * s, 0, 0, dpr * s, dpr * ox, -top * dpr);
    const y0 = top / s - 20, y1 = (top + vh) / s + 20, vx0 = -ox / s, vx1 = (w - ox) / s;
    const hitX = (x) => ox + (x + OFS) * s;
    // Where the car stands: the scroll position, mapped onto the shaft the way
    // a scroll bar's thumb is, and kept inside the shaft at the ends.
    const range = Math.max(0, full - vh), frac = range ? Math.min(1, top / range) : 0;
    const carY = Math.max(300, Math.min(LOB + 234 - CAR, (top + frac * (vh - CAR * s)) / s));
    ui.shaft = { x0: ox + SHAFT[0] * s, x1: ox + SHAFT[1] * s, carY0: carY * s - top, carH: CAR * s, full, vh };
    // Blueprint grid behind the X-ray.
    c.strokeStyle = "rgba(111,195,255,.07)"; c.lineWidth = 1;
    c.beginPath();
    for (let x = Math.floor(vx0 / 40) * 40; x < vx1; x += 40) { c.moveTo(x, y0); c.lineTo(x, y1); }
    for (let y = Math.floor(y0 / 40) * 40; y < y1; y += 40) { c.moveTo(vx0, y); c.lineTo(vx1, y); }
    c.stroke();
    const vis = (a, b) => b >= y0 && a <= y1;
    const TBC = ui.tc || (ui.tc = new Map());
    // v12.75 (review P4): the painted bands are bounded by their PIXELS, not their count. The count test (more bands than
    // floors + 6) could never be met, since a tower has a band per floor, so every floor scrolled past kept its canvas: about
    // 150 MB for a 40-floor tower. Past TOWER_BAND_BUDGET_PX the bands not drawn in this frame go, the longest unseen first;
    // a band on screen is never one of them.
    const frame = ui.tcFrame = (ui.tcFrame || 0) + 1;
    const trimBands = () => {
      let px = 0;
      for (const b of TBC.values()) px += b.cv.width * b.cv.height;
      if (px <= TOWER_BAND_BUDGET_PX) return;
      for (const [id, b] of [...TBC.entries()].sort((p, q) => p[1].seen - q[1].seen)) {
        if (px <= TOWER_BAND_BUDGET_PX || b.seen === frame) break;
        px -= b.cv.width * b.cv.height;
        b.cv.width = 0; b.cv.height = 0;
        TBC.delete(id);
      }
    };
    const blitBand = (id, key, bx0, by0, bw, bh, paint) => {
      let b = TBC.get(id);
      if (!b || b.key !== key) {
        if (!b) { b = { cv: document.createElement("canvas"), key: "", seen: frame }; TBC.set(id, b); }
        const k = s * dpr;
        b.cv.width = Math.max(1, Math.ceil(bw * k)); b.cv.height = Math.max(1, Math.ceil(bh * k));
        const g = b.cv.getContext("2d");
        g.setTransform(k, 0, 0, k, -bx0 * k, -by0 * k); g.lineJoin = c.lineJoin; g.lineCap = "round";
        paint(g); b.key = key;
        b.seen = frame;
        trimBands();
      }
      b.seen = frame;
      c.save(); c.setTransform(1, 0, 0, 1, 0, 0);
      c.drawImage(b.cv, Math.round(dpr * ox + bx0 * s * dpr), Math.round(-top * dpr + by0 * s * dpr));
      c.restore();
    };
    // The crown: the spire and its beacon, the name, the roof plant.
    if (vis(0, TW.crown)) {
      // Painted once per hour and name (v11.77); the beacon and the fan blades move.
      blitBand("crown", [e.key, e.label, ink, s, dpr, LIGHT.key].join("|"), 0, 0, 700, 320, (g) => {
        if (Lt.stars > 0.05) { g.save(); g.globalAlpha = Lt.stars; starField(g, 700, 240, hashStr(e.key || "") + 1, 60); g.restore(); }
        ln(g, 350, 16, 350, 112, "#8f98a2", 5);
        rr(g, 232, 108, 236, 128, 10, ink, 3.5);
        rr(g, 232, 206, 236, 10, 0, "rgba(255,255,255,.65)", 0);
        const nm = (e.label || "").toUpperCase();
        tx(g, nm, 350, 172, fitFont(g, nm, 210, SANS, 34, 12, 900), "#fbf6ea", "center");
        rr(g, 96, 244, 92, 56, 5, "#3a4250", 3);
        for (const fx of [120, 164]) ov(g, fx, 272, 16, 16, "#2a303b", 2.5);
        for (const lx of [416, 488]) ln(g, lx, 300, lx, 254, "#5a6370", 5);
        rr(g, 404, 206, 96, 52, 8, "#6d5f52", 3);
        ln(g, 530, 300, 530, 232, "#8f98a2", 3); ov(g, 530, 226, 14, 8, "#c9cfd6", 2.5, -0.5);
        rr(g, 552, 250, 66, 50, 4, "#3a4250", 3); ov(g, 585, 272, 14, 14, "#2a303b", 2.5); ov(g, 585, 272, 4, 4, "#8f98a2", 0);
        rr(g, 56, 300, 588, 20, 0, "#263041", 3);
        ln(g, 56, 300, 644, 300, "rgba(111,195,255,.6)", 2);
      });
      if (reduced || ((tt * 1.5) | 0) & 1) { glowAt(c, 350, 16, 26, "255,80,80", 0.6); ov(c, 350, 16, 6, 6, "#ff5a5a", 2.5); }
      for (const fx of [120, 164]) { const fa = tt * 6 + fx; for (let b = 0; b < 3; b++) ln(c, fx, 272, fx + Math.cos(fa + b * 2.09) * 13, 272 + Math.sin(fa + b * 2.09) * 13, "#8f98a2", 3); }
    }
    // The shell: glass walls with a mullion every 50 units, and the shaft.
    const shellTop = Math.max(y0, 300), shellBot = Math.min(y1, LOB + TW.lobby - 30);
    if (shellBot > shellTop) {
      for (const gx of [56, 618]) {
        rr(c, gx, shellTop, 26, shellBot - shellTop, 0, "rgba(111,195,255,.09)", 0);
        ln(c, gx, shellTop, gx, shellBot, "rgba(111,195,255,.55)", 2); ln(c, gx + 26, shellTop, gx + 26, shellBot, "rgba(111,195,255,.55)", 2);
        for (let y = Math.ceil(shellTop / 50) * 50; y < shellBot; y += 50) ln(c, gx, y, gx + 26, y, "rgba(111,195,255,.3)", 2);
      }
      rr(c, SHAFT[0], shellTop, SHAFT[1] - SHAFT[0], shellBot - shellTop, 0, "#101826", 0);
      ln(c, 560, shellTop, 560, shellBot, "#2d394c", 3); ln(c, 610, shellTop, 610, shellBot, "#2d394c", 3);
    }
    // The floors. Each one's furniture, glass, sky and labels is painted ONCE
    // into its own band and blitted (v11.77): the tower was the one inside with
    // no still layer, and repainted every visible floor, its window's sky and
    // its stars thirty times a second. What moves is drawn over the band.
    for (let k = 0; k < rows; k++) {
      const fy = TW.crown + k * TW.floor;
      if (!vis(fy, fy + TW.floor)) continue;
      const lv = n ? levels[n - 1 - k] : null, key = lv ? lv.folder || lv.label : "";
      const hs = hashStr(key || "vacant");
      const st = lv ? lv.state : "idle", busy = st === "working", lit = st === "lit";
      // The prop is chosen by the same draws as before, so a floor keeps its plant or its shelf.
      const pr = rng(hs); pr(); pr();
      const kind = (pr() * 5) | 0, px = 554, fl = fy + 214;
      const bkey = [k, key, st, lv ? lv.label : "", n, s, dpr, LIGHT.key, ink].join("|");
      blitBand("f" + k, bkey, 56, fy, 588, 250, (g) => {
        const rr0 = rng(hs);
        g.save(); g.translate(OFS, 0);
        rr(g, 150, fy, 468, 234, 0, pickOf(WALLPAINT, rr0()), 0);
        // The back glass looks out on the city at this hour.
        rr(g, 166, fy + 22, 436, 72, 3, css(Lt.sky[1]), 3);
        windowView(g, 166, fy + 22, 436, 72, hs + 8);
        g.save(); g.beginPath(); g.rect(166, fy + 22, 436, 72); g.clip();
        const skyline = css(mixc(hx("#8a97a8"), hx("#0d1426"), Lt.night));
        for (let x = 166; x < 602; x += 26) { const bh = 20 + hash(x, k, hs) * 40; rr(g, x, fy + 94 - bh, 22, bh, 0, skyline, 0); if (farLit() && hash(x, k + 5, hs) < 0.5) { g.fillStyle = "rgba(240,190,110," + (0.8 * Lt.night).toFixed(3) + ")"; g.fillRect(x + 6, fy + 94 - bh + 8, 4, 5); } }
        g.restore();
        rr(g, 166, fy + 22, 436, 72, 3, null, 3);
        for (let x = 166 + 62; x < 602; x += 62) ln(g, x, fy + 22, x, fy + 94, "#3a4658", 4);
        rr(g, 170, fy + 4, 428, 8, 3, busy || lit ? "#f4f6f8" : "#8a929c", 2);
        if (busy || lit) { g.fillStyle = "rgba(255,255,240,.1)"; g.beginPath(); g.moveTo(190, fy + 12); g.lineTo(578, fy + 12); g.lineTo(618, fy + 214); g.lineTo(150, fy + 214); g.closePath(); g.fill(); }
        rr(g, 150, fy + 214, 468, 20, 0, pickOf(CARPET, rr0()), 2);
        if (kind === 0) { rr(g, px + 10, fl - 30, 34, 30, 5, "#b0604a", 3); ov(g, px + 18, fl - 52, 12, 22, "#4f8a4a", 3, -0.4); ov(g, px + 36, fl - 56, 11, 22, "#5c9a55", 3, 0.4); ov(g, px + 27, fl - 66, 10, 20, "#3f7a40", 3); }
        else if (kind === 1) { rr(g, px + 8, fl - 60, 38, 60, 4, "#dfe3e8", 3); ov(g, px + 27, fl - 74, 15, 16, "rgba(140,200,240,.7)", 3); rr(g, px + 14, fl - 40, 8, 6, 2, "#3f6a8a", 0); }
        else if (kind === 2) { rr(g, px, fl - 70, 58, 70, 4, "#23262d", 3); for (let j = 0; j < 4; j++) rr(g, px + 6, fl - 63 + j * 16, 46, 10, 2, "#343844", 0); }
        else if (kind === 3) { rr(g, px, fl - 70, 58, 70, 3, "#6a4d36", 3); for (const yy of [fl - 46, fl - 22]) { rr(g, px + 4, yy, 50, 4, 0, "#4a3322", 0); for (let q = 0; q < 4; q++) rr(g, px + 7 + q * 11, yy - 20, 9, 20, 1, pickOf(["#8a3f3f", "#3f6a8a", "#b08a3a", "#4f7a55"], hash(q, k, hs)), 1.5); } }
        else { rr(g, px, fl - 44, 60, 44, 4, "#7a6a5a", 3); rr(g, px + 14, fl - 70, 30, 26, 4, "#2f3238", 3); }
        if (lv) {
          cabinet(g, 266, fl - 72, 54, 72, 3);   // v11.93: clear of the left crop
          rr(g, 164, fy + 98, 156, 44, 6, "#1a2231", 3);
          const lvl = "L" + (n - k);
          tx(g, lvl, 174, fy + 130, fitFont(g, lvl, 38, SANS, 22, 12, 900), ink);
          const fname = fitText(g, lv.label || "", 98, SANS, 12, 8, 800);
          tx(g, fname.text, 216, fy + 118, fname.font, "#e8ecf2");
          tx(g, lit ? "NEEDS YOU" : busy ? "WORKING" : "IDLE", 216, fy + 134, font(SANS, 10, 800), lit ? "#f0bd4a" : busy ? "#7cc4e2" : "#8a93a2");
          rr(g, 392, fy + 160, 150, 12, 3, "#7b5a3e", 3);
          rr(g, 400, fy + 172, 8, 42, 2, "#5e4430", 2.5); rr(g, 526, fy + 172, 8, 42, 2, "#5e4430", 2.5);
          rr(g, 456, fy + 146, 22, 14, 2, "#3a3d45", 2.5);
          rr(g, 420, fy + 90, 92, 60, 6, "#24262d", 3);
          g.fillStyle = lit ? "#1f1608" : busy ? "#0d1820" : "#0a0c11"; g.fillRect(426, fy + 96, 80, 48);
          viewTag(g, 566, fy + 107);   // v12.55: where STREAMING stands once the floor is picked, which covers it
          rr(g, 338, fy + 170, 46, 9, 4, "#2f3440", 2.5); rr(g, 332, fy + 112, 12, 62, 5, "#2f3440", 2.5); ln(g, 361, fy + 179, 361, fy + 206, "#23262e", 4); ln(g, 344, fy + 210, 378, fy + 210, "#23262e", 4);
          if (lit) speech(g, 336, fy + 96, "needs you!", font(HAND, 15), 332, fy + 122, 140);
        } else {
          for (const [bx, by, bw] of [[330, 180, 56], [380, 194, 40], [352, 150, 44]]) { rr(g, bx, fy + by, bw, 214 - by + (by === 150 ? -34 : 0), 3, "#b08a58", 3); ln(g, bx, fy + by + 10, bx + bw, fy + by + 10, "#8a6a40", 3); }
          rr(g, 226, fy + 110, 250, 40, 6, "#f4f0e6", 3);
          tx(g, "VACANT · book a floor in the lobby", 351, fy + 135, font(SANS, 11, 800), "#3a3440", "center");
        }
        g.restore();
        rr(g, 56, fy + 234, 588, 16, 0, "#263041", 3);
        ln(g, 56, fy + 234, 644, fy + 234, "rgba(111,195,255,.55)", 2);
        rr(g, 558, fy + 84, 54, 130, 3, "#2f3a4b", 2.5); ln(g, 585, fy + 84, 585, fy + 214, "#1c2431", 2);
      });
      // What moves on this floor, over its band.
      c.save(); c.translate(OFS, 0);
      if (kind === 2) for (let j = 0; j < 4; j++) ov(c, px + 44, fl - 58 + j * 16, 2.5, 2.5, (tt * 3 + j * 1.7 + k) % 2 < 1 ? "#57d38c" : "#2a3a30", 0);
      else if (kind === 4 && busy && !reduced) { const ph2 = (tt * 0.6) % 1; c.globalAlpha = 1 - ph2; ln(c, px + 29, fl - 76 - ph2 * 20, px + 31, fl - 84 - ph2 * 20, "#d8dce4", 2); c.globalAlpha = 1; }
      if (lv) {
        c.save(); c.beginPath(); c.rect(426, fy + 96, 80, 48); c.clip();
        if (busy) {
          const step = tt * 18, base = Math.floor(step / 7), o2 = step % 7;
          for (let i = 0; i < 8; i++) { const q = base + i; c.fillStyle = q % 6 === 0 ? "#f0c674" : q % 3 === 0 ? "#e8e6de" : "#6fd3ff"; c.fillRect(430 + (hash(q, 2, hs) < 0.3 ? 8 : 0), fy + 138 - i * 7 + o2, 10 + hash(q, 1, hs) * 50, 2.5); }
        } else if (lit) {
          if (reduced || ((tt * 2) | 0) & 1) tx(c, "?", 466, fy + 134, font(SANS, 34, 900), "#f0bd4a", "center");
        } else if (reduced || ((tt * 1.1) | 0) & 1) { c.fillStyle = "#6fd3ff"; c.fillRect(432, fy + 132, 8, 3); }
        c.restore();
        if (busy) glowAt(c, 466, fy + 120, 80, "120,200,240", 0.14);
        // The worker is this folder's face: typing, sitting still, or
        // hopping for attention when the terminal waits.
        const face = lv.face;
        if (lit) {
          faceStill(c, 330, fl, 7.4, face, { t: tt, move: !reduced, blink: !reduced, hop: !reduced });
          c.fillStyle = "rgba(240,189,74," + (0.07 + 0.06 * Math.sin(tt * 5)).toFixed(3) + ")"; c.fillRect(150, fy, 468, 234);
          const ba = tt * 4;
          glowAt(c, 584, fy + 18, 40, "240,189,74", 0.5);
          ov(c, 584, fy + 18, 9, 7, "#f0bd4a", 2.5);
          ln(c, 584, fy + 18, 584 + Math.cos(ba) * 30, fy + 18 + Math.sin(ba) * 10, "rgba(240,189,74,.6)", 6);
        } else {
          faceStill(c, 360, fy + 178, 6.6, face, { t: tt, move: busy && !reduced, blink: !reduced });
          if (busy) { const bob = reduced ? 0 : Math.sin(t * 17) * 2.2; rr(c, 394, fy + 150 + bob, 10, 8, 3, faceInk(face), 2.2); rr(c, 408, fy + 150 - bob, 10, 8, 3, faceInk(face), 2.2); }
        }
        if (!busy && !lit) { c.fillStyle = "rgba(8,12,28,.3)"; c.fillRect(150, fy, 468, 214); }
        const selOn = ui.sel && lv.folder && ui.sel === lv.folder, hovOn = ui.hov && lv.folder && ui.hov === lv.folder;
        if (selOn || hovOn) {
          c.strokeStyle = selOn ? ink : "rgba(255,255,255,.7)"; c.lineWidth = selOn ? 5 : 3;
          c.beginPath(); if (c.roundRect) c.roundRect(153, fy + 3, 462, 228, 6); else c.rect(153, fy + 3, 462, 228); c.stroke();
        }
        if (selOn) { rr(c, 520, fy + 104, 92, 22, 5, ink, 2.5); tx(c, "STREAMING →", 566, fy + 119, font(SANS, 9.5, 900), "#1d1a26", "center"); }
        // First match wins, so the cabinet and the worker go before the floor.
        if (lv.folder) {
          hits.push({ x0: hitX(262), y0: (fl - 76) * s, x1: hitX(324), y1: (fl + 2) * s, kind: "cabinet", data: { folder: lv.folder } });
          hits.push({ x0: hitX(312), y0: (fy + 96) * s, x1: hitX(404), y1: fl * s, kind: "worker", data: lv });
          hits.push({ x0: hitX(150), y0: fy * s, x1: hitX(618), y1: (fy + 234) * s, kind: "level", data: lv });
        }
      }
      c.restore();
    }
    // The car, which is also the scroll bar's thumb.
    if (vis(carY - 20, carY + CAR + 10)) {
      ln(c, 585, Math.max(300, y0), 585, carY, "#5a6370", 2.5);
      rr(c, 556, carY, 58, CAR, 6, ui.drag ? "#eef2f6" : ui.carHov ? "#dde2e8" : "#c9cfd6", 3);
      rr(c, 562, carY + 10, 46, CAR - 44, 3, litNight() ? "#f3dfa0" : "#e8d9a8", 2);
      ln(c, 585, carY + 10, 585, carY + CAR - 34, "#b9bfc7", 2);
      const kk = Math.floor((carY + CAR / 2 - TW.crown) / TW.floor);
      const flLabel = carY + CAR / 2 >= LOB ? "G" : n ? "L" + (n - Math.max(0, Math.min(rows - 1, kk))) : "–";
      rr(c, 568, carY + CAR - 28, 34, 16, 3, "#1d2433", 2);
      tx(c, flLabel, 585, carY + CAR - 15.5, font(SANS, 10.5, 900), "#f0c674", "center");
      for (const gy of [CAR - 8, CAR - 4]) ln(c, 574, carY + gy, 596, carY + gy, "#8f98a2", 1.6);
    }
    // The lobby: marble, the company's name, reception, a revolving door.
    if (vis(LOB, LOB + TW.lobby)) {
      c.save(); c.translate(OFS, 0);
      rr(c, 150, LOB, 468, 250, 0, "#dcd4c6", 0);
      for (let x = 150; x < 618; x += 78) ln(c, x, LOB, x, LOB + 250, "rgba(0,0,0,.05)", 2);
      rr(c, 150, LOB, 468, 16, 0, "#f4f0e8", 2);
      const nm = (e.label || "").toUpperCase();
      tx(c, nm, 384, LOB + 62, fitFont(c, nm, 300, SANS, 36, 14, 900), ink, "center");
      rr(c, 290, LOB + 74, 188, 5, 0, ink, 0);
      faceStill(c, 384, LOB + 184, 8.2, Object.assign({ ink: e.ink }, CONCIERGE), { t: tt, blink: !reduced });
      rr(c, 290, LOB + 170, 190, 64, 8, "#6d5d4f", 3.5); rr(c, 290, LOB + 170, 190, 12, 4, "#8f7c69", 3);
      for (const plx of [196, 514]) { rr(c, plx - 18, LOB + 190, 36, 44, 5, "#40434a", 3); ov(c, plx - 8, LOB + 168, 14, 26, "#4f8a4a", 3, -0.3); ov(c, plx + 10, LOB + 164, 13, 28, "#3f7a40", 3, 0.3); }
      ov(c, 579, LOB + 234, 34, 8, "rgba(0,0,0,.12)", 0);
      rr(c, 548, LOB + 124, 62, 110, 30, "rgba(160,210,240,.25)", 3);
      for (let q = 0; q < 2; q++) { const aa = tt * 0.9 + q * (Math.PI / 2), dx = Math.cos(aa) * 28; ln(c, 579 - dx, LOB + 130, 579 + dx, LOB + 230, "rgba(111,195,255,.8)", 3); }
      for (let x = 150; x < 618; x += 40) rr(c, x, LOB + 234, 40, 16, 0, ((x - 150) / 40) % 2 ? "#e8e2d6" : "#c9c1b2", 0);
      // BOOK A FLOOR (v11.70): a plaque on the lobby wall. A click picks a
      // folder the way PROJECTS does, puts it on this tower and starts its CLI.
      const bh = !!ui.hovBook;
      if (bh) glowAt(c, 220, LOB + 110, 90, "255,236,190", 0.35);
      rr(c, 158, LOB + 88, 124, 44, 7, ink, 3);
      ov(c, 180, LOB + 110, 11, 11, "#fbf6ea", 2.5);
      ln(c, 174, LOB + 110, 186, LOB + 110, ink, 3); ln(c, 180, LOB + 104, 180, LOB + 116, ink, 3);
      tx(c, "BOOK A FLOOR", 234, LOB + 114.5, fitFont(c, "BOOK A FLOOR", 84, SANS, 12, 8, 900), "#fbf6ea", "center");
      if (bh) { c.strokeStyle = "rgba(255,255,255,.85)"; c.lineWidth = 3; c.beginPath(); if (c.roundRect) c.roundRect(154, LOB + 84, 132, 52, 9); else c.rect(154, LOB + 84, 132, 52); c.stroke(); }
      c.restore();
      hits.push({ x0: hitX(154), y0: (LOB + 84) * s, x1: hitX(286), y1: (LOB + 136) * s, kind: "book", data: { company: e.provider || "" } });
      const atLobby = carY >= LOB + 233 - CAR;
      rr(c, 556, LOB + 234 - CAR, 58, CAR, 3, "#9aa1ab", 3);
      if (atLobby) { rr(c, 560, LOB + 238 - CAR, 50, CAR - 6, 2, "#e8d9a8", 0); rr(c, 556, LOB + 234 - CAR, 10, CAR, 2, "#9aa1ab", 2.5); rr(c, 604, LOB + 234 - CAR, 10, CAR, 2, "#9aa1ab", 2.5); }
      else ln(c, 585, LOB + 234 - CAR, 585, LOB + 234, "#5a6370", 2.5);
      rr(c, vx0, LOB + 250, vx1 - vx0, 18, 0, "#6c6862", 2.5);
      rr(c, vx0, LOB + 268, vx1 - vx0, 60, 0, "#2c3035", 0);
    }
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /* ------------------------------ inside: city hall -------------------- */
  // A civic cutaway (v11.70): the dome, the pediment with the city's clock, and
  // behind the facade the SETTINGS office (v12.85; it held six offices, one per
  // rail panel, until the others got buildings of their own). Its parts are
  // stations (settingsOffice), and a click on one opens SETTINGS there.
  function hallStill(c, w, h, e) {
    const F = fitOf(w, h), seed = hashStr(e.key || "cityhall"), ink = inkOf(e, "amber"), night = LIGHT.night > 0.4;
    panelSky(c, w, h, seed);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 4, vx1 = (w - F.ox) / F.s + 4;
    // The stone, in the hour's light: the plaza and steps, the dome, the
    // pediment, the name, the pilasters and the floor between the storeys.
    darkLayer(c, (g) => {
      rr(g, vx0, 736, vx1 - vx0, 40, 0, "#8d877c", 0);
      for (let x = Math.floor(vx0 / 48) * 48; x < vx1; x += 48) ln(g, x, 740, x - 18, 760, "rgba(0,0,0,.12)", 2);
      rr(g, vx0, 736, vx1 - vx0, 4, 0, "#a39c8f", 0);
      for (const [x0, x1, y] of [[110, 590, 724], [130, 570, 712], [150, 550, 700]]) rr(g, x0, y, x1 - x0, 12, 2, "#b7b0a2", 3);
      for (const px of [52, 648]) { rr(g, px - 16, 712, 32, 24, 4, "#8a8274", 3); ov(g, px, 704, 20, 13, "#3f6a3c", 3); ov(g, px - 7, 699, 9, 7, "#4f7d42", 0); }
      rr(g, 276, 58, 148, 52, 0, "#d9cfbb", 3);
      for (let x = 290; x < 420; x += 26) ln(g, x, 60, x, 108, "rgba(255,250,236,.7)", 3);
      rr(g, 266, 52, 168, 10, 3, "#e8e0cf", 3);
      g.beginPath(); g.moveTo(270, 54); g.ellipse(350, 54, 80, 52, 0, Math.PI, Math.PI * 2, false); g.closePath();
      const dg = g.createLinearGradient(270, 0, 430, 0); dg.addColorStop(0, "#7cb3a0"); dg.addColorStop(0.6, "#5f9a88"); dg.addColorStop(1, "#44786a");
      g.fillStyle = dg; g.fill(); g.strokeStyle = OL; g.lineWidth = 3; g.stroke();
      for (const k of [-0.62, -0.3, 0, 0.3, 0.62]) { g.beginPath(); g.moveTo(350 + k * 80, 54); g.quadraticCurveTo(350 + k * 76, 10, 350, 2); g.strokeStyle = "rgba(20,40,34,.35)"; g.lineWidth = 2; g.stroke(); }
      rr(g, 270, 50, 160, 6, 3, ink, 2);
      rr(g, 340, -12, 20, 16, 3, "#e8e0cf", 2.5); ov(g, 350, -12, 11, 7, ink, 2.5);
      pg(g, [[18, 184], [350, 96], [682, 184]], "#e4dccb", 3.5);
      pg(g, [[66, 176], [350, 106], [634, 176]], "#d6cdb8", 2.5);
      rr(g, 10, 180, 680, 12, 3, "#ece5d6", 3);
      rr(g, 20, 192, 660, 36, 0, "#ddd4c1", 3);
      tx(g, "CITY HALL", 350, 218, font(SANS, 22, 900), "#433a30", "center");
      rr(g, 20, 224, 660, 5, 0, ink, 0);
      rr(g, 20, 229, 660, 451, 0, "#d9cfbb", 3);
      for (const [px, pw] of [[20, 20], [236, 16], [448, 16], [660, 20]]) { rr(g, px, 229, pw, 451, 0, "#e3dac7", 2); rr(g, px - 3, 229, pw + 6, 8, 2, "#ece5d6", 2); }
      rr(g, 20, 442, 660, 28, 0, "#e2d9c6", 3);
      for (let x = 30; x < 670; x += 24) { ln(g, x, 450, x + 12, 450, "rgba(0,0,0,.22)", 2); ln(g, x + 12, 450, x + 12, 462, "rgba(0,0,0,.22)", 2); ln(g, x + 12, 462, x + 24, 462, "rgba(0,0,0,.22)", 2); }
      rr(g, 12, 680, 676, 20, 3, "#c9c0ad", 3);
    });
    // The drum's windows, lit after dark (drawn after the darkness, so they glow).
    for (let x = 290; x < 410; x += 26) { rr(c, x + 7, 70, 12, 24, 6, night ? "#f0c982" : "#28374a", 2); if (night) glowAt(c, x + 13, 82, 22, "255,214,150", 0.25); }
    // The office, lit: always, whatever the hour.
    settingsOffice(c, e);
    c.restore();
  }
  function hallLive(c, w, h, e, now, hits, ui) {
    const F = fitOf(w, h), t = now / 1000, tt = reduced ? 0 : t, ink = inkOf(e, "amber");
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    // The city's clock, on this computer's time.
    const d = new Date(), hr = (d.getHours() % 12) + d.getMinutes() / 60, mn = d.getMinutes() + d.getSeconds() / 60;
    ov(c, 350, 150, 26, 26, "#f6f0e2", 3); ov(c, 350, 150, 29, 29, null, 2.5);
    for (let k = 0; k < 12; k++) { const a = (k / 12) * Math.PI * 2; ln(c, 350 + Math.sin(a) * 20, 150 - Math.cos(a) * 20, 350 + Math.sin(a) * 23, 150 - Math.cos(a) * 23, "#433a30", k % 3 ? 1.4 : 2.6); }
    const ha = (hr / 12) * Math.PI * 2, ma = (mn / 60) * Math.PI * 2;
    ln(c, 350, 150, 350 + Math.sin(ha) * 12, 150 - Math.cos(ha) * 12, "#2a2430", 3.5);
    ln(c, 350, 150, 350 + Math.sin(ma) * 18, 150 - Math.cos(ma) * 18, "#2a2430", 2.4);
    ov(c, 350, 150, 3, 3, ink, 0);
    settingsLive(c, F, e, tt, hits, ui);
    c.restore();
  }

  /* THE LIBRARY, inside (v11.88): a reading room. Every sealed library is a
     book on the shelves with its file name on the spine; files waiting for a
     seal lie on the cart; the librarian keeps the desk. A click anywhere on the
     shelves or the desk opens the LIBRARY panel beside it. */
  const LIB_SPINES = ["#7a3b3b", "#2f5b6e", "#556b3a", "#6e4f2a", "#4a3f6e", "#8a6a2a", "#3e5a4f", "#6a3a5a"];
  const LIB_CASE = { x: 196, y: 70, w: 308, h: 470, rows: 5 };
  /** A shelf that cannot show every book says how many it leaves out, on a plate, "+16 MORE" (the library and the university).
   *  `books` are those that stand, in order, each with its row and x0..x1; `total` counts them all. The plate stands after the
   *  last book: on that book's row when it fits, else at the start of the next row, else in place of books taken off the end of
   *  the last row, which it then counts. It never overlaps a book. `sh`: rows, x0 (where a row starts), xEnd (no book passes
   *  it), the plate's w and h, and base(row). A shelf that shows everything gets no plate and the same books. */
  function shelfMore(books, total, sh) {
    if (books.length >= total) return { books, more: null };
    const out = books.slice();
    let row = 0, x = sh.x0;
    for (;;) {
      const last = out[out.length - 1];
      if (!last) break;
      if (last.x1 + 2 + sh.w <= sh.xEnd) { row = last.row; x = last.x1 + 2; break; }
      if (last.row + 1 < sh.rows) { row = last.row + 1; break; }
      out.pop();
    }
    const base = sh.base(row);
    return { books: out, more: { key: "more", n: total - out.length, row, x0: x, y0: base - sh.h, x1: x + sh.w, y1: base } };
  }
  /** The plate itself, in the still layer: cream card, dark ink, its words fitted. */
  function morePlate(c, m, px) {
    const t = fitText(c, "+" + m.n + " MORE", m.x1 - m.x0 - 6, SANS, px, 5.5, 900);
    rr(c, m.x0, m.y0, m.x1 - m.x0, m.y1 - m.y0, 3, "#f3ead8", 2);
    tx(c, t.text, (m.x0 + m.x1) / 2, (m.y0 + m.y1) / 2 + px * 0.36, t.font, "#433a30", "center");
  }
  /** Where each sealed file's book stands: at most 32, on five rows, as many as fit; and the plate for the rest. */
  function libBooks(e) {
    const K = LIB_CASE, rowH = K.h / K.rows, all = e.books || [], out = [];
    const books = all.slice(0, 32);
    let row = 0, bx = K.x + 8;
    for (let i = 0; i < books.length; i++) {
      const name = books[i], r = rng(hashStr(name) + i), bw = 20 + Math.floor(r() * 10), bh = rowH - 18 - Math.floor(r() * 16);
      if (bx + bw > K.x + K.w - 6) { row++; bx = K.x + 8; }
      if (row >= K.rows) break;
      const base = K.y + (row + 1) * rowH - 5;
      out.push({ name, row, x0: bx, y0: base - bh, x1: bx + bw, y1: base, col: LIB_SPINES[(hashStr(name) >>> 0) % LIB_SPINES.length] });
      bx += bw + 2;
    }
    return shelfMore(out, all.length, { rows: K.rows, x0: K.x + 8, xEnd: K.x + K.w - 6, w: 64, h: 22, base: (rw) => K.y + (rw + 1) * rowH - 5 });
  }
  function libraryStill(c, w, h, e) {
    const F = fitOf(w, h), seed = hashStr(e.key || "library");
    c.fillStyle = "#1a1714"; c.fillRect(0, 0, w, h);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 4, vx1 = (w - F.ox) / F.s + 4;
    // The room: plaster above, panelling below, a plank floor.
    rr(c, vx0, 0, vx1 - vx0, 540, 0, "#e7d9bf", 0);
    rr(c, vx0, 540, vx1 - vx0, 100, 0, "#7a5236", 0);
    for (let x = Math.floor(vx0 / 70) * 70; x < vx1; x += 70) rr(c, x + 8, 552, 54, 76, 3, "#86603f", 2);
    rr(c, vx0, 538, vx1 - vx0, 6, 0, "#5e3d27", 0);
    rr(c, vx0, 640, vx1 - vx0, 120, 0, "#9a6e45", 0);
    for (let y = 652; y < 760; y += 22) ln(c, vx0, y, vx1, y, "rgba(0,0,0,.14)", 1.5);
    // Two tall arched windows on the hour's sky.
    for (const wx of [44, 546]) {
      c.save(); c.beginPath(); c.moveTo(wx, 360); c.lineTo(wx, 140); c.arc(wx + 55, 140, 55, Math.PI, 0); c.lineTo(wx + 110, 360); c.closePath(); c.clip();
      windowView(c, wx, 80, 110, 280, seed + wx);
      c.restore();
      c.beginPath(); c.moveTo(wx, 360); c.lineTo(wx, 140); c.arc(wx + 55, 140, 55, Math.PI, 0); c.lineTo(wx + 110, 360); c.closePath();
      c.strokeStyle = OL; c.lineWidth = 4; c.stroke();
      ln(c, wx + 55, 88, wx + 55, 360, "#f3ead8", 4); ln(c, wx, 230, wx + 110, 230, "#f3ead8", 4);
      rr(c, wx - 8, 360, 126, 12, 3, "#f3ead8", 3);
    }
    // The bookcase, and the sealed libraries on it.
    const K = LIB_CASE, rowH = K.h / K.rows;
    rr(c, K.x - 14, K.y - 22, K.w + 28, K.h + 34, 6, "#5a3a24", 3.5);
    rr(c, K.x - 6, K.y - 30, K.w + 12, 14, 4, "#6e482e", 3);
    rr(c, K.x, K.y, K.w, K.h, 2, "#2e1f15", 2.5);
    for (let i = 1; i < K.rows; i++) rr(c, K.x - 4, K.y + i * rowH - 5, K.w + 8, 10, 2, "#6e482e", 2.5);
    const lay = libBooks(e);
    for (const b of lay.books) {
      const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
      rr(c, b.x0, b.y0, bw, bh, 2, b.col, 2);
      rr(c, b.x0 + 2, b.y0 + 6, bw - 4, 3, 0, "rgba(255,236,190,.55)", 0);
      rr(c, b.x0 + 2, b.y1 - 11, bw - 4, 3, 0, "rgba(255,236,190,.55)", 0);
      c.save(); c.translate(b.x0 + bw / 2, b.y1 - bh / 2); c.rotate(-Math.PI / 2);
      const label = fitText(c, b.name.replace(/\.(m?js|css)$/, ""), bh - 20, SANS, 11, 6, 800);
      tx(c, label.text, 0, 4, label.font, "#f3ead8", "center");
      c.restore();
    }
    if (lay.more) morePlate(c, lay.more, 11);
    if (!lay.books.length && !lay.more) {
      rr(c, K.x + 44, K.y + 190, K.w - 88, 76, 6, "#f3ead8", 3);
      tx(c, "EMPTY SHELF", K.x + K.w / 2, K.y + 222, font(SANS, 16, 900), "#433a30", "center");
      tx(c, "add libraries in the panel", K.x + K.w / 2, K.y + 248, font(SANS, 12, 700), "#6a5f52", "center");
    }
    // The ladder leaning on the case.
    ln(c, K.x + K.w + 2, K.y + 10, K.x + K.w + 36, 560, "#8a5a36", 5); ln(c, K.x + K.w - 20, K.y + 10, K.x + K.w + 12, 560, "#8a5a36", 5);
    for (let k = 1; k < 10; k++) { const f = k / 10; ln(c, K.x + K.w - 20 + f * 32, K.y + 10 + f * 490, K.x + K.w + 2 + f * 34, K.y + 10 + f * 490, "#8a5a36", 3.5); }
    // The cart of files waiting for a seal.
    const waiting = e.waiting || 0;
    rr(c, 70, 604, 120, 12, 3, "#5a3a24", 2.5); rr(c, 76, 616, 108, 28, 2, "#6e482e", 2.5);
    ov(c, 88, 652, 8, 8, "#2f343c", 2); ov(c, 172, 652, 8, 8, "#2f343c", 2);
    for (let k = 0; k < Math.min(waiting, 5); k++) rr(c, 82 + k * 4, 594 - k * 9, 90, 9, 2, LIB_SPINES[k % LIB_SPINES.length], 2);
    if (waiting) { rr(c, 60, 668, 140, 22, 5, "#f0bd4a", 2.5); tx(c, waiting + " TO SEAL", 130, 683, font(SANS, 11, 900), "#3a3440", "center"); }
    // The librarian's desk (the librarian is live), and a green reading lamp.
    rr(c, 256, 600, 188, 18, 5, "#8f6a48", 3);
    rr(c, 262, 618, 176, 70, 4, "#7b5a3e", 3);
    rr(c, 330, 628, 40, 24, 3, "#f3ead8", 2); tx(c, "SEALS", 350, 645, font(SANS, 9, 900), "#433a30", "center");
    ln(c, 420, 600, 412, 568, "#39414f", 3); pg(c, [[396, 568], [430, 568], [424, 552], [402, 552]], "#2f7a4a", 2.5);
    c.restore();
  }
  function libraryLive(c, w, h, e, now, hits, ui) {
    const F = fitOf(w, h), t = now / 1000, tt = reduced ? 0 : t;
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    glowAt(c, 413, 566, 60, "255,236,190", reduced ? 0.3 : 0.26 + 0.05 * Math.sin(tt * 2.1));
    // The librarian: the concierge's face in the building's ink, by NAME (the
    // face table resolves the name; a hex here drew it grey).
    faceStill(c, 350, 604, 5.2, Object.assign({ ink: e.ink || "teal" }, CONCIERGE), { t: tt, blink: !reduced });
    // Dust in the window light.
    if (!reduced) for (let k = 0; k < 8; k++) { const ph = (tt * 0.05 + k / 8) % 1; ov(c, 80 + (k * 37) % 60 + Math.sin(tt + k) * 6, 340 - ph * 220, 1.4, 1.4, "rgba(255,244,220,.5)", 0); }
    const K = LIB_CASE, onCase = ui.hovRoom === "shelf", onDesk = ui.hovRoom === "desk";
    if (onCase) { c.strokeStyle = "rgba(255,255,255,.8)"; c.lineWidth = 3; c.strokeRect(K.x - 16, K.y - 34, K.w + 32, K.h + 48); }
    if (onDesk) { c.strokeStyle = "rgba(255,255,255,.8)"; c.lineWidth = 3; c.strokeRect(252, 540, 196, 152); }
    addHit(hits, F, K.x - 14, K.y - 30, K.x + K.w + 14, K.y + K.h + 12, "room", { room: "shelf" });
    addHit(hits, F, 252, 540, 448, 692, "room", { room: "desk" });
    c.restore();
  }

  /* ------------------------------ inside: the civic quarter ------------ */
  // v12.85: each civic building is a room furnished from its own panel. A STATION is one part of that panel, named on
  // a plaque, and a click on it hands `{ room: key }` to the page, which opens the panel at that part (a document, a
  // guide entry, a skill, a section). The page decides what a key opens; the scene only draws and reports the click.
  const MONO = "{w} {px}px ui-monospace, Consolas, monospace";
  /** A name plate: (x, y) its top centre. */
  function plate(c, x, y, w, text, bg, fg) {
    rr(c, x - w / 2, y, w, 20, 4, bg || "#2a2f3a", 2.5);
    tx(c, text, x, y + 14, fitFont(c, text, w - 10, SANS, 10.5, 6, 900), fg || "#f0dfb0", "center");
  }
  /** The stations' hover ring, the open one's ring and tag, and their hits. */
  function stationsLive(c, F, hits, ui, list, ink) {
    for (const st of list) {
      const on = ui.sel === st.key, hov = ui.hovRoom === st.key;
      if (on || hov) {
        c.strokeStyle = on ? ink : "rgba(255,255,255,.85)"; c.lineWidth = on ? 5 : 3;
        c.beginPath(); if (c.roundRect) c.roundRect(st.x0, st.y0, st.x1 - st.x0, st.y1 - st.y0, 6); else c.rect(st.x0, st.y0, st.x1 - st.x0, st.y1 - st.y0); c.stroke();
      }
      if (on) { rr(c, st.x1 - 80, st.y0 - 9, 78, 18, 5, ink, 2.5); tx(c, "OPEN →", st.x1 - 41, st.y0 + 4, font(SANS, 9.5, 900), "#1d1a26", "center"); }
      addHit(hits, F, st.x0, st.y0, st.x1, st.y1, "room", { room: st.key });
    }
  }
  /** A pointed window on the hour's sky, for the university's walls. */
  function archWindow(c, x, y, w, h, seed) {
    const shape = () => { c.beginPath(); c.moveTo(x, y + h); c.lineTo(x, y + w * 0.6); c.quadraticCurveTo(x, y, x + w / 2, y - w * 0.15); c.quadraticCurveTo(x + w, y, x + w, y + w * 0.6); c.lineTo(x + w, y + h); c.closePath(); };
    c.save(); shape(); c.clip(); windowView(c, x, y - w * 0.2, w, h + w * 0.2, seed); c.restore();
    shape(); c.strokeStyle = OL; c.lineWidth = 4; c.stroke();
    ln(c, x + w / 2, y - w * 0.1, x + w / 2, y + h, "#efe7d6", 3.5); ln(c, x, y + h * 0.55, x + w, y + h * 0.55, "#efe7d6", 3.5);
    rr(c, x - 8, y + h, w + 16, 10, 3, "#efe7d6", 3);
  }

  /* THE MUSEUM, inside: the credits as a gallery. */
  const MUS = {
    ack: { key: "ack", x0: 24, y0: 150, x1: 236, y1: 488 },
    licence: { key: "licence", x0: 262, y0: 300, x1: 438, y1: 640 },
    third: { key: "third-party", x0: 462, y0: 150, x1: 676, y1: 440 },
    xterm: { key: "xterm", x0: 486, y0: 462, x1: 660, y1: 648 },
  };
  function museumStill(c, w, h, e) {
    const F = fitOf(w, h), seed = hashStr(e.key || "museum");
    c.fillStyle = "#e9e3d7"; c.fillRect(0, 0, w, h);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 4, vx1 = (w - F.ox) / F.s + 4;
    // The skylight across the top, on the hour's sky, with white beams.
    windowView(c, vx0, 0, vx1 - vx0, 96, seed);
    for (let x = Math.floor(vx0 / 70) * 70; x < vx1; x += 70) rr(c, x, 0, 8, 96, 0, "#f4f0e8", 0);
    rr(c, vx0, 92, vx1 - vx0, 14, 0, "#f4f0e8", 3);
    // The walls: travertine, a picture rail, a dado; a chequered marble floor.
    rr(c, vx0, 106, vx1 - vx0, 540, 0, "#ece6da", 0);
    for (let y = 140; y < 640; y += 46) ln(c, vx0, y, vx1, y, "rgba(120,100,80,.08)", 1.5);
    rr(c, vx0, 138, vx1 - vx0, 5, 0, "#d8cfbf", 0);
    rr(c, vx0, 560, vx1 - vx0, 86, 0, "#ddd5c6", 0); rr(c, vx0, 556, vx1 - vx0, 6, 0, "#c9bfac", 0);
    rr(c, vx0, 646, vx1 - vx0, 114, 0, "#d6cebf", 0);
    for (let x = Math.floor(vx0 / 48) * 48, k = 0; x < vx1; x += 48, k++) for (let y = 646, j = 0; y < 760; y += 38, j++) if ((k + j) % 2) rr(c, x, y, 48, 38, 0, "#bfb5a3", 0);
    ln(c, vx0, 646, vx1, 646, "#a89d88", 3);
    // The skeleton hung from the skylight, as on the street: wires, spine, ribs, skull.
    for (const x of [300, 400]) ln(c, x, 106, x, 196, "#8f98a2", 1.6);
    const bone = (draw, lw) => { c.lineCap = "round"; c.strokeStyle = OL; c.lineWidth = lw + 3; draw(); c.strokeStyle = "#efe6d0"; c.lineWidth = lw; draw(); };
    bone(() => { c.beginPath(); c.moveTo(250, 240); c.quadraticCurveTo(320, 196, 400, 208); c.quadraticCurveTo(440, 186, 446, 152); c.stroke(); }, 6);
    for (let i = 0; i < 8; i++) { const x = 300 + i * 12, y = 204 - i * 0.4; bone(() => { c.beginPath(); c.moveTo(x, y); c.quadraticCurveTo(x + 6, y + 20, x + 2, y + 34); c.stroke(); }, 3); }
    for (const [x, d] of [[316, -6], [338, 4], [384, -4], [404, 6]]) bone(() => { c.beginPath(); c.moveTo(x, 210); c.lineTo(x + d, 262); c.stroke(); }, 4);
    ov(c, 452, 146, 13, 8, "#efe6d0", 2.5, -0.4); ov(c, 456, 144, 2.4, 2.4, OL, 0);
    // ACKNOWLEDGEMENTS: a bronze wall of names under three portraits.
    { const S = MUS.ack;
      rr(c, S.x0 + 6, S.y0 + 10, S.x1 - S.x0 - 12, S.y1 - S.y0 - 40, 4, "#7a5a36", 3.5);
      rr(c, S.x0 + 16, S.y0 + 20, S.x1 - S.x0 - 32, S.y1 - S.y0 - 60, 2, "#a07a48", 2);
      for (let k = 0; k < 3; k++) {
        const px = S.x0 + 30 + k * 60;
        rr(c, px, S.y0 + 34, 44, 54, 3, "#d8b24f", 2.5); rr(c, px + 5, S.y0 + 39, 34, 44, 1, ["#3f5a7a", "#6a3f5a", "#3f6a55"][k], 0);
        ov(c, px + 22, S.y0 + 56, 8, 9, "rgba(255,236,200,.55)", 0); rr(c, px + 11, S.y0 + 66, 22, 17, 8, "rgba(255,236,200,.45)", 0);
      }
      const r = rng(seed + 11);
      for (let row = 0; row < 11; row++) {
        const y = S.y0 + 112 + row * 21;
        for (const col of [0, 1]) { const x = S.x0 + 30 + col * 92, len = 40 + Math.floor(r() * 38); rr(c, x, y, len, 5, 2, "rgba(58,40,22,.6)", 0); }
      }
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 26, 186, "ACKNOWLEDGEMENTS"); }
    // THIRD-PARTY NOTICES: a vitrine of artifacts, each with its card.
    { const S = MUS.third;
      rr(c, S.x0 + 8, S.y0 + 8, S.x1 - S.x0 - 16, S.y1 - S.y0 - 40, 4, "#5c4630", 3.5);
      rr(c, S.x0 + 16, S.y0 + 16, S.x1 - S.x0 - 32, S.y1 - S.y0 - 56, 2, "rgba(190,214,226,.55)", 2);
      const arts = [["#b8433a", "jar"], ["#3f6fa0", "box"], ["#6a8f3a", "gem"], ["#d8b24f", "cup"], ["#7b7ee8", "box"], ["#c8718f", "jar"]];
      arts.forEach(([col, kind], i) => {
        const x = S.x0 + 46 + (i % 3) * 58, base = S.y0 + 96 + Math.floor(i / 3) * 104;
        rr(c, S.x0 + 18, base, S.x1 - S.x0 - 36, 6, 1, "#5c4630", 0);
        if (kind === "jar") { rr(c, x - 12, base - 34, 24, 34, 8, col, 2.5); rr(c, x - 8, base - 40, 16, 7, 2, "#8a6a4a", 2); }
        else if (kind === "box") { rr(c, x - 15, base - 26, 30, 26, 2, col, 2.5); ln(c, x - 15, base - 18, x + 15, base - 18, "rgba(0,0,0,.3)", 2); }
        else if (kind === "gem") pg(c, [[x, base - 34], [x + 14, base - 18], [x, base], [x - 14, base - 18]], col, 2.5);
        else { pg(c, [[x - 13, base - 30], [x + 13, base - 30], [x + 7, base - 8], [x - 7, base - 8]], col, 2.5); rr(c, x - 9, base - 8, 18, 8, 2, col, 2.5); }
        rr(c, x - 14, base + 9, 28, 9, 1.5, "#fbf6ea", 1.5);
      });
      for (let k = 1; k < 4; k++) ln(c, S.x0 + 16 + k * (S.x1 - S.x0 - 32) / 4, S.y0 + 16, S.x0 + 16 + k * (S.x1 - S.x0 - 32) / 4, S.y1 - 40, "rgba(255,255,255,.4)", 1.5);
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 26, 196, "THIRD-PARTY NOTICES"); }
    // XTERM.JS LICENCE (MIT): an old terminal on a plinth, with its placard.
    { const S = MUS.xterm, cx = (S.x0 + S.x1) / 2;
      rr(c, cx - 58, S.y1 - 92, 116, 80, 3, "#ddd5c6", 3); rr(c, cx - 64, S.y1 - 98, 128, 10, 3, "#f4f0e8", 3);
      rr(c, cx - 50, S.y0 + 16, 100, 80, 10, "#d8cdb2", 3); rr(c, cx - 40, S.y0 + 26, 80, 58, 6, "#14201a", 2.5);
      rr(c, cx - 30, S.y0 + 96, 60, 8, 2, "#c4b99d", 2.5); rr(c, cx - 44, S.y0 + 104, 88, 14, 3, "#cfc4a8", 2.5);
      tx(c, "> xterm", cx - 34, S.y0 + 46, font(MONO, 10, 700), "#57d38c");
      rr(c, cx + 34, S.y1 - 86, 22, 30, 2, "#fbf6ea", 2); tx(c, "MIT", cx + 45, S.y1 - 67, font(SANS, 8, 900), "#433a30", "center");
      plate(c, cx, S.y1 - 46, 160, "XTERM.JS LICENCE (MIT)"); }
    // THE PROMPIT LICENCE: the charter under glass, roped off.
    { const S = MUS.licence, cx = (S.x0 + S.x1) / 2;
      rr(c, cx - 50, S.y0 + 150, 100, 150, 3, "#e4dccb", 3); rr(c, cx - 58, S.y0 + 142, 116, 12, 3, "#f4f0e8", 3); rr(c, cx - 58, S.y0 + 296, 116, 12, 3, "#c9bfac", 3);
      rr(c, cx - 62, S.y0 + 20, 124, 124, 4, "rgba(200,222,232,.45)", 3);
      rr(c, cx - 36, S.y0 + 32, 72, 98, 2, "#f3e6c4", 2.5);
      ov(c, cx, S.y0 + 32, 40, 6, "#e6d4a8", 2); ov(c, cx, S.y0 + 130, 40, 6, "#e6d4a8", 2);
      tx(c, "PROMPIT", cx, S.y0 + 56, font(SANS, 10, 900), "#5a4a30", "center");
      for (let k = 0; k < 5; k++) ln(c, cx - 24, S.y0 + 68 + k * 9, cx + 24 - (k % 2) * 10, S.y0 + 68 + k * 9, "rgba(90,74,48,.5)", 1.6);
      ov(c, cx + 16, S.y0 + 116, 9, 9, "#b8433a", 2);
      ln(c, cx - 58, S.y0 + 26, cx - 40, S.y0 + 40, "rgba(255,255,255,.7)", 3);
      for (const px of [S.x0 + 6, S.x1 - 6]) { rr(c, px - 4, S.y1 - 64, 8, 52, 2, "#b08a3a", 2); ov(c, px, S.y1 - 66, 6, 6, "#d8b24f", 2); }
      c.strokeStyle = "#8a2a3a"; c.lineWidth = 5; c.beginPath(); c.moveTo(S.x0 + 6, S.y1 - 58); c.quadraticCurveTo(cx, S.y1 - 30, S.x1 - 6, S.y1 - 58); c.stroke();
      plate(c, cx, S.y1 - 22, 150, "PROMPIT LICENCE"); }
    // The docent's info desk (the docent is live).
    rr(c, 40, 584, 150, 14, 4, "#8f6a48", 3); rr(c, 46, 598, 138, 46, 3, "#7b5a3e", 3);
    rr(c, 92, 608, 46, 18, 3, "#f3ead8", 2); tx(c, "INFO", 115, 621, font(SANS, 9, 900), "#433a30", "center");
    c.restore();
  }
  function museumLive(c, w, h, e, now, hits, ui) {
    const F = fitOf(w, h), tt = reduced ? 0 : now / 1000;
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    faceStill(c, 115, 588, 4.4, Object.assign({ ink: e.ink || "amber" }, CONCIERGE), { t: tt, blink: !reduced });
    // The terminal's cursor blinks.
    { const S = MUS.xterm, cx = (S.x0 + S.x1) / 2; if (reduced || tt % 1.1 < 0.6) rr(c, cx - 34, S.y0 + 52, 8, 11, 0, "#57d38c", 0); }
    // The charter's seal catches the light.
    { const S = MUS.licence, cx = (S.x0 + S.x1) / 2, a = reduced ? 0.5 : 0.35 + 0.35 * Math.abs(Math.sin(tt * 1.6)); glowAt(c, cx + 16, S.y0 + 116, 18, "255,220,160", a); }
    stationsLive(c, F, hits, ui, [MUS.ack, MUS.licence, MUS.third, MUS.xterm], inkOf(e, "amber"));
    c.restore();
  }

  /* THE UNIVERSITY, inside: the skills as a lecture hall. Each skill is a book on the case. */
  const UNI = {
    board: { key: "advice", x0: 150, y0: 60, x1: 550, y1: 318 },
    shelf: { x0: 18, y0: 330, x1: 196, y1: 650 },
    desk: { key: "new", x0: 500, y0: 452, x1: 686, y1: 650 },
  };
  const UNI_SPINES = ["#7a3b3b", "#2f5b6e", "#556b3a", "#6e4f2a", "#4a3f6e", "#8a6a2a", "#3e5a4f", "#6a3a5a"];
  /** Where each skill's book stands: four rows, as many as fit; and the plate that counts the skills with no book. The still
   *  draws from it and the live takes each click area from it, so the two always agree. */
  function uniBooks(e) {
    const S = UNI.shelf, rows = 4, rowH = (S.y1 - S.y0 - 60) / rows, all = e.skills || [], out = [];
    let row = 0, bx = S.x0 + 14;
    for (const name of all.slice(0, 40)) {
      const h = hashStr(name), r = rng(h), bw = 18 + Math.floor(r() * 8), bh = rowH - 14 - Math.floor(r() * 12);
      if (bx + bw > S.x1 - 12) { row++; bx = S.x0 + 14; }
      if (row >= rows) break;
      const base = S.y0 + 46 + (row + 1) * rowH - 4;
      out.push({ key: "skill:" + name, name, row, x0: bx, y0: base - bh, x1: bx + bw, y1: base, col: UNI_SPINES[h % UNI_SPINES.length] });
      bx += bw + 2;
    }
    return shelfMore(out, all.length, { rows, x0: S.x0 + 14, xEnd: S.x1 - 12, w: 50, h: 18, base: (rw) => S.y0 + 46 + (rw + 1) * rowH - 4 });
  }
  function universityStill(c, w, h, e) {
    const F = fitOf(w, h), seed = hashStr(e.key || "university");
    c.fillStyle = "#e3d6bc"; c.fillRect(0, 0, w, h);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 4, vx1 = (w - F.ox) / F.s + 4;
    // Plaster over oak panelling; a ribbed vault line; a plank floor.
    rr(c, vx0, 0, vx1 - vx0, 40, 0, "#c9b896", 0);
    for (let x = Math.floor(vx0 / 120) * 120; x < vx1; x += 120) { c.strokeStyle = "rgba(90,70,40,.25)"; c.lineWidth = 4; c.beginPath(); c.moveTo(x, 40); c.quadraticCurveTo(x + 60, -10, x + 120, 40); c.stroke(); }
    rr(c, vx0, 40, vx1 - vx0, 500, 0, "#e7dcc4", 0);
    rr(c, vx0, 540, vx1 - vx0, 110, 0, "#6e4a30", 0);
    for (let x = Math.floor(vx0 / 64) * 64; x < vx1; x += 64) rr(c, x + 7, 552, 50, 84, 3, "#7a553a", 2);
    rr(c, vx0, 536, vx1 - vx0, 6, 0, "#53351f", 0);
    rr(c, vx0, 650, vx1 - vx0, 110, 0, "#8f6640", 0);
    for (let y = 662; y < 760; y += 20) ln(c, vx0, y, vx1, y, "rgba(0,0,0,.14)", 1.5);
    archWindow(c, 34, 80, 90, 210, seed + 1); archWindow(c, 578, 80, 90, 210, seed + 2);
    // THE BOARD: what the panel says makes a skill help, in chalk.
    { const S = UNI.board;
      rr(c, S.x0, S.y0, S.x1 - S.x0, S.y1 - S.y0 - 18, 6, "#7b5a3e", 3.5); rr(c, S.x0 + 10, S.y0 + 10, S.x1 - S.x0 - 20, S.y1 - S.y0 - 38, 3, "#2f4a3c", 0);
      tx(c, "Writing a skill that actually helps", (S.x0 + S.x1) / 2, S.y0 + 42, font(HAND, 17), "#efece2", "center");
      ln(c, S.x0 + 60, S.y0 + 50, S.x1 - 60, S.y0 + 50, "rgba(239,236,226,.5)", 2);
      ["1. First line: when to use it", "2. Short rules, one per line", "3. Be specific: say the surprises", "4. One topic, about a page", "5. Advice, not a rule → PROJECT RULES"].forEach((l, i) =>
        tx(c, l, S.x0 + 34, S.y0 + 84 + i * 30, font(HAND, 14), "#e8e6de"));
      rr(c, S.x0 + 6, S.y1 - 26, S.x1 - S.x0 - 12, 8, 2, "#6a4d36", 2);
      rr(c, S.x0 + 40, S.y1 - 32, 18, 6, 2, "#f6f3ea", 1.5); rr(c, S.x0 + 70, S.y1 - 31, 26, 7, 2, "#d8cfa8", 1.5); }
    // THE CASE: one book per skill.
    { const S = UNI.shelf, rows = 4, rowH = (S.y1 - S.y0 - 60) / rows;
      rr(c, S.x0, S.y0 + 30, S.x1 - S.x0, S.y1 - S.y0 - 30, 5, "#5a3a24", 3.5); rr(c, S.x0 + 8, S.y0 + 40, S.x1 - S.x0 - 16, S.y1 - S.y0 - 52, 2, "#2e1f15", 2);
      for (let i = 1; i <= rows; i++) rr(c, S.x0 + 4, S.y0 + 46 + i * rowH - 4, S.x1 - S.x0 - 8, 8, 2, "#6e482e", 2);
      const { books, more } = uniBooks(e);
      for (const b of books) {
        rr(c, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 2, b.col, 2);
        rr(c, b.x0 + 2, b.y0 + 5, b.x1 - b.x0 - 4, 3, 0, "rgba(255,236,190,.55)", 0);
        c.save(); c.translate((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2); c.rotate(-Math.PI / 2);
        const spine = fitText(c, b.name, b.y1 - b.y0 - 14, SANS, 10, 5.5, 800); tx(c, spine.text, 0, 4, spine.font, "#f3ead8", "center"); c.restore();
      }
      if (more) morePlate(c, more, 9);
      if (!books.length && !more) { rr(c, S.x0 + 18, S.y0 + 150, S.x1 - S.x0 - 36, 60, 5, "#f3ead8", 2.5); tx(c, "NO SKILLS YET", (S.x0 + S.x1) / 2, S.y0 + 176, font(SANS, 12, 900), "#433a30", "center"); tx(c, "write one at the desk", (S.x0 + S.x1) / 2, S.y0 + 196, font(SANS, 9.5, 700), "#6a5f52", "center"); }
      plate(c, (S.x0 + S.x1) / 2, S.y0 + 4, 120, "SKILLS"); }
    // THE DESK: a blank notebook, a quill and the sign.
    { const S = UNI.desk;
      rr(c, S.x0 + 8, S.y1 - 92, S.x1 - S.x0 - 16, 14, 4, "#8f6a48", 3); rr(c, S.x0 + 16, S.y1 - 78, 12, 78, 2, "#6e4a30", 2.5); rr(c, S.x1 - 28, S.y1 - 78, 12, 78, 2, "#6e4a30", 2.5);
      pg(c, [[S.x0 + 40, S.y1 - 94], [S.x0 + 120, S.y1 - 94], [S.x0 + 112, S.y1 - 112], [S.x0 + 48, S.y1 - 112]], "#fbf8ef", 2);
      ln(c, S.x0 + 80, S.y1 - 112, S.x0 + 80, S.y1 - 94, "rgba(0,0,0,.25)", 1.5);
      rr(c, S.x0 + 132, S.y1 - 108, 16, 14, 4, "#2a2f3a", 2);
      rr(c, S.x0 + 26, S.y0 + 10, S.x1 - S.x0 - 52, 46, 6, "#f0bd4a", 3);
      tx(c, "＋ NEW SKILL", (S.x0 + S.x1) / 2, S.y0 + 40, font(SANS, 15, 900), OL, "center");
      ln(c, (S.x0 + S.x1) / 2, S.y0 + 56, (S.x0 + S.x1) / 2, S.y1 - 120, "#6e4a30", 3); }
    // The lectern (the professor is live), and the front row's desks.
    rr(c, 300, 560, 100, 12, 4, "#8f6a48", 3); pg(c, [[310, 572], [390, 572], [380, 650], [320, 650]], "#7b5a3e", 3);
    for (const x of [214, 330, 446]) { rr(c, x, 700, 96, 12, 3, "#7b5a3e", 2.5); rr(c, x + 8, 712, 80, 40, 2, "#6e4a30", 2); }
    c.restore();
  }
  function universityLive(c, w, h, e, now, hits, ui) {
    const F = fitOf(w, h), tt = reduced ? 0 : now / 1000, ink = inkOf(e, "slate");
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    faceStill(c, 350, 566, 5, Object.assign({ ink: "indigo" }, CONCIERGE), { t: tt, blink: !reduced });
    // Chalk still writing under the last rule.
    { const S = UNI.board, len = reduced ? 120 : (tt * 26) % 170; ln(c, S.x0 + 34, S.y0 + 236, S.x0 + 34 + len, S.y0 + 236, "rgba(239,236,226,.8)", 2); }
    // The quill sways over the notebook.
    { const S = UNI.desk, a = reduced ? -0.5 : -0.5 + Math.sin(tt * 1.4) * 0.12, qx = S.x0 + 140, qy = S.y1 - 108;
      ln(c, qx, qy, qx + Math.cos(a - 1.2) * 46, qy + Math.sin(a - 1.2) * 46, "#fbf6ea", 3.5); }
    // Each book is its own station: a click opens that skill. The "+N MORE" plate's key ("more") is one the page does not
    // know, so a click on it opens SKILLS itself.
    const lay = uniBooks(e);
    for (const b of lay.more ? lay.books.concat(lay.more) : lay.books) {
      const on = ui.sel === b.key, hov = ui.hovRoom === b.key;
      if (on || hov) { c.strokeStyle = on ? ink : "#fff"; c.lineWidth = on ? 3.5 : 2.5; c.strokeRect(b.x0 - 2, b.y0 - 2, b.x1 - b.x0 + 4, b.y1 - b.y0 + 4); }
      addHit(hits, F, b.x0, b.y0, b.x1, b.y1, "room", { room: b.key });
    }
    stationsLive(c, F, hits, ui, [UNI.board, UNI.desk], ink);
    c.restore();
  }

  /* PROMPORT PD, inside: DEPLOY as a police station. Its four groups are four stations. */
  const PD = {
    install: { key: "install", x0: 22, y0: 96, x1: 196, y1: 326 },
    alerts: { key: "alerts", x0: 214, y0: 96, x1: 486, y1: 326 },
    connectors: { key: "connectors", x0: 504, y0: 96, x1: 680, y1: 326 },
    extra: { key: "extra", x0: 470, y0: 400, x1: 686, y1: 652 },
    desk: { key: "desk", x0: 196, y0: 470, x1: 446, y1: 652 },
  };
  function policeStill(c, w, h) {
    const F = fitOf(w, h);
    c.fillStyle = "#cdd6e1"; c.fillRect(0, 0, w, h);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 4, vx1 = (w - F.ox) / F.s + 4;
    rr(c, vx0, 0, vx1 - vx0, 380, 0, "#d3dbe6", 0);
    // The check band, a navy dado, a tiled floor.
    for (let x = Math.floor(vx0 / 20) * 20, k = 0; x < vx1; x += 20, k++) for (let j = 0; j < 2; j++) rr(c, x, 340 + j * 14, 20, 14, 0, (k + j) % 2 ? "#1f3866" : "#f2f4f7", 0);
    rr(c, vx0, 368, vx1 - vx0, 280, 0, "#bfc9d6", 0);
    rr(c, vx0, 560, vx1 - vx0, 88, 0, "#1f3866", 0); rr(c, vx0, 556, vx1 - vx0, 5, 0, "#2c4a80", 0);
    rr(c, vx0, 648, vx1 - vx0, 112, 0, "#8d939b", 0);
    for (let x = Math.floor(vx0 / 50) * 50; x < vx1; x += 50) ln(c, x, 648, x - 20, 760, "rgba(0,0,0,.12)", 1.5);
    for (let y = 680; y < 760; y += 30) ln(c, vx0, y, vx1, y, "rgba(0,0,0,.12)", 1.5);
    // The station's name over everything, with the badge.
    rr(c, 240, 18, 220, 46, 6, "#1f3866", 3); tx(c, "PROMPORT PD", 362, 49, font(SANS, 19, 900), "#f2f5fa", "center");
    ov(c, 264, 41, 15, 15, "#d7b04a", 2.5);
    c.fillStyle = "#1f3866"; c.beginPath(); for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, r = i % 2 ? 4.5 : 10; c[i ? "lineTo" : "moveTo"](264 + Math.cos(a) * r, 41 + Math.sin(a) * r); } c.closePath(); c.fill();
    // THIS INSTALL: the key vault, the signing key and its fingerprint.
    { const S = PD.install;
      rr(c, S.x0 + 10, S.y0 + 20, S.x1 - S.x0 - 20, 160, 6, "#8d939b", 3.5); rr(c, S.x0 + 22, S.y0 + 32, S.x1 - S.x0 - 44, 136, 4, "#a7aeb7", 2.5);
      ov(c, S.x0 + 60, S.y0 + 100, 26, 26, "#d9dde2", 3); ov(c, S.x0 + 60, S.y0 + 100, 8, 8, "#5d636c", 2);
      for (let k = 0; k < 12; k++) { const a = k * Math.PI / 6; ln(c, S.x0 + 60 + Math.cos(a) * 20, S.y0 + 100 + Math.sin(a) * 20, S.x0 + 60 + Math.cos(a) * 24, S.y0 + 100 + Math.sin(a) * 24, "#5d636c", 1.5); }
      rr(c, S.x0 + 100, S.y0 + 60, 50, 66, 3, "#fbf6ea", 2.5);
      c.strokeStyle = "#3a4a66"; c.lineWidth = 1.4; for (let k = 1; k < 6; k++) { c.beginPath(); c.ellipse(S.x0 + 125, S.y0 + 92, k * 3.6, k * 4.6, 0, Math.PI * 0.1, Math.PI * 1.9); c.stroke(); }
      ov(c, S.x0 + 125, S.y0 + 150, 7, 7, "#d7b04a", 2); rr(c, S.x0 + 130, S.y0 + 147, 22, 6, 2, "#d7b04a", 2); rr(c, S.x0 + 146, S.y0 + 153, 4, 6, 1, "#d7b04a", 1.5);
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 40, 140, "THIS INSTALL"); }
    // PHONE ALERTS: the dispatch console. The bell (Gotify), the locked line (Tailscale), the courier's bag.
    { const S = PD.alerts;
      rr(c, S.x0 + 10, S.y0 + 110, S.x1 - S.x0 - 20, 70, 6, "#39414f", 3); rr(c, S.x0 + 4, S.y0 + 102, S.x1 - S.x0 - 8, 12, 4, "#4a5464", 3);
      rr(c, S.x0 + 22, S.y0 + 18, 110, 84, 5, "#1b2230", 3);
      for (let j = 0; j < 4; j++) rr(c, S.x0 + 32, S.y0 + 30 + j * 16, 60 + (j * 17) % 26, 6, 2, "#51607a", 0);
      pg(c, [[S.x0 + 150, S.y0 + 98], [S.x0 + 196, S.y0 + 98], [S.x0 + 192, S.y0 + 70], [S.x0 + 154, S.y0 + 70]], "#d7b04a", 2.5);
      c.strokeStyle = OL; c.lineWidth = 2.5; c.beginPath(); c.arc(S.x0 + 173, S.y0 + 70, 19, Math.PI, 0); c.stroke();
      c.fillStyle = "#d7b04a"; c.beginPath(); c.arc(S.x0 + 173, S.y0 + 70, 19, Math.PI, 0); c.fill(); c.stroke();
      ov(c, S.x0 + 173, S.y0 + 102, 5, 5, "#b08a3a", 2);
      rr(c, S.x0 + 206, S.y0 + 56, 50, 40, 5, "#3a6ee0", 2.5); c.strokeStyle = OL; c.lineWidth = 3; c.beginPath(); c.arc(S.x0 + 231, S.y0 + 56, 12, Math.PI, 0); c.stroke();
      ov(c, S.x0 + 231, S.y0 + 74, 5, 5, "#f2f5fa", 0); rr(c, S.x0 + 229, S.y0 + 76, 4, 10, 1, "#f2f5fa", 0);
      rr(c, S.x0 + 40, S.y0 + 120, 70, 26, 8, "#2a2f3a", 2.5); ov(c, S.x0 + 48, S.y0 + 133, 9, 11, "#2a2f3a", 2.5); ov(c, S.x0 + 102, S.y0 + 133, 9, 11, "#2a2f3a", 2.5);
      pg(c, [[S.x0 + 150, S.y0 + 176], [S.x0 + 230, S.y0 + 176], [S.x0 + 222, S.y0 + 124], [S.x0 + 158, S.y0 + 124]], "#8a6a4a", 2.5);
      ln(c, S.x0 + 158, S.y0 + 136, S.x0 + 222, S.y0 + 136, "#6a4a2a", 2.5); tx(c, "COURIER", S.x0 + 190, S.y0 + 160, font(SANS, 9, 900), "#f3ead8", "center");
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 40, 150, "PHONE ALERTS"); }
    // CONNECTORS: the switchboard, a column of jacks per service.
    { const S = PD.connectors;
      rr(c, S.x0 + 8, S.y0 + 14, S.x1 - S.x0 - 16, 170, 6, "#6a4d36", 3.5); rr(c, S.x0 + 18, S.y0 + 24, S.x1 - S.x0 - 36, 150, 3, "#2a2f3a", 2);
      ["DISCORD", "TELEGRAM", "EMAIL"].forEach((nm, k) => {
        const x = S.x0 + 44 + k * 46;
        tx(c, nm, x, S.y0 + 40, fitFont(c, nm, 44, SANS, 8, 5.5, 900), "#f3ead8", "center");
        for (let j = 0; j < 4; j++) ov(c, x, S.y0 + 62 + j * 22, 5.5, 5.5, "#14161b", 2);
      });
      c.strokeStyle = "#b8433a"; c.lineWidth = 2.5; c.beginPath(); c.moveTo(S.x0 + 44, S.y0 + 84); c.quadraticCurveTo(S.x0 + 70, S.y0 + 200, S.x0 + 90, S.y0 + 128); c.stroke();
      c.strokeStyle = "#3a6ee0"; c.beginPath(); c.moveTo(S.x0 + 136, S.y0 + 62); c.quadraticCurveTo(S.x0 + 110, S.y0 + 190, S.x0 + 90, S.y0 + 106); c.stroke();
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 40, 140, "CONNECTORS"); }
    // EXTRA PROTECTION: the Prop user's locker and the watchdog's kennel.
    { const S = PD.extra;
      rr(c, S.x0 + 12, S.y0 + 20, 70, 200, 4, "#5e6b7c", 3); rr(c, S.x0 + 22, S.y0 + 34, 50, 6, 2, "#3f4a58", 0); rr(c, S.x0 + 22, S.y0 + 46, 50, 6, 2, "#3f4a58", 0);
      ov(c, S.x0 + 66, S.y0 + 120, 4, 4, "#d9dde2", 1.5);
      rr(c, S.x0 + 20, S.y0 + 70, 54, 24, 3, "#fbf6ea", 2); tx(c, "PROP USER", S.x0 + 47, S.y0 + 86, fitFont(c, "PROP USER", 48, SANS, 8.5, 5.5, 900), "#1f3866", "center");
      pg(c, [[S.x0 + 100, S.y0 + 220], [S.x0 + 200, S.y0 + 220], [S.x0 + 200, S.y0 + 130], [S.x0 + 150, S.y0 + 92], [S.x0 + 100, S.y0 + 130]], "#8a5a36", 3);
      pg(c, [[S.x0 + 92, S.y0 + 134], [S.x0 + 150, S.y0 + 86], [S.x0 + 208, S.y0 + 134], [S.x0 + 200, S.y0 + 140], [S.x0 + 150, S.y0 + 98], [S.x0 + 100, S.y0 + 140]], "#b8433a", 2.5);
      c.beginPath(); c.moveTo(S.x0 + 126, S.y0 + 220); c.lineTo(S.x0 + 126, S.y0 + 168); c.arc(S.x0 + 150, S.y0 + 168, 24, Math.PI, 0); c.lineTo(S.x0 + 174, S.y0 + 220); c.closePath(); c.fillStyle = "#2a1d15"; c.fill();
      rr(c, S.x0 + 120, S.y0 + 108, 60, 18, 3, "#fbf6ea", 2); tx(c, "WATCHDOG", S.x0 + 150, S.y0 + 121, fitFont(c, "WATCHDOG", 54, SANS, 9, 5.5, 900), "#433a30", "center");
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 28, 170, "EXTRA PROTECTION"); }
    // The front desk (the officer is live), with its sign.
    { const S = PD.desk;
      rr(c, S.x0 + 6, S.y1 - 104, S.x1 - S.x0 - 12, 16, 5, "#2c4a80", 3); rr(c, S.x0 + 14, S.y1 - 88, S.x1 - S.x0 - 28, 88, 4, "#1f3866", 3);
      for (let x = S.x0 + 30; x < S.x1 - 30; x += 22) rr(c, x, S.y1 - 60, 11, 10, 0, (x / 22 | 0) % 2 ? "#f2f4f7" : "#3a6ee0", 0);
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 34, 120, "FRONT DESK", "#f2f4f7", "#1f3866"); }
    // A bench by the door.
    rr(c, 30, 600, 140, 12, 3, "#8a6a4a", 2.5); rr(c, 40, 612, 10, 36, 2, "#5a6370", 2); rr(c, 150, 612, 10, 36, 2, "#5a6370", 2);
    c.restore();
  }
  function policeLive(c, w, h, e, now, hits, ui) {
    const F = fitOf(w, h), tt = reduced ? 0 : now / 1000;
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    faceStill(c, 321, PD.desk.y1 - 98, 5, Object.assign({ ink: "indigo" }, CONCIERGE), { t: tt, blink: !reduced });
    // The console's screen scrolls; the switchboard's lamps are neutral (they show activity, never a status).
    { const S = PD.alerts, off = reduced ? 0 : Math.floor(tt * 2) % 4; for (let j = 0; j < 4; j++) rr(c, S.x0 + 32, S.y0 + 30 + j * 16, 6, 6, 1, j === off ? "#57d38c" : "#2f3a4c", 0); }
    { const S = PD.connectors; for (let k = 0; k < 3; k++) for (let j = 0; j < 4; j++) if (!reduced && (Math.floor(tt * 1.3) + k * 3 + j) % 7 === 0) ov(c, S.x0 + 44 + k * 46, S.y0 + 62 + j * 22, 3, 3, "#f2f5fa", 0); }
    // The watchdog in its doorway: head and a wagging tail.
    { const S = PD.extra, x = S.x0 + 150, y = S.y0 + 206, wag = reduced ? 0 : Math.sin(tt * 7) * 0.5;
      ov(c, x, y - 4, 22, 13, "#c9a36a", 2.5); ov(c, x - 14, y - 18, 11, 11, "#c9a36a", 2.5); ov(c, x - 22, y - 26, 5, 8, "#7a4a26", 2, -0.4); ov(c, x - 6, y - 26, 5, 8, "#7a4a26", 2, 0.4);
      ov(c, x - 17, y - 18, 1.8, 1.8, OL, 0); ov(c, x - 10, y - 18, 1.8, 1.8, OL, 0); ov(c, x - 14, y - 12, 2.6, 2, OL, 0);
      ln(c, x + 20, y - 8, x + 20 + Math.cos(-1 + wag) * 14, y - 8 + Math.sin(-1 + wag) * 14, "#c9a36a", 4); }
    stationsLive(c, F, hits, ui, [PD.install, PD.alerts, PD.connectors, PD.extra, PD.desk], inkOf(e, "sky"));
    c.restore();
  }

  /* THE COURT, inside: PROJECT RULES as a courtroom. Advice is heard at the lectern; what PROMPIT checks sits in the jury
     box; what it refuses is stamped at the clerk's table; the judge keeps PROMPIT.md. */
  const CT = {
    bench: { key: "bench", x0: 216, y0: 150, x1: 484, y1: 420 },
    guidance: { key: "guidance", x0: 20, y0: 330, x1: 200, y1: 610 },
    done: { key: "done", x0: 500, y0: 330, x1: 684, y1: 610 },
    enforce: { key: "enforce", x0: 220, y0: 470, x1: 480, y1: 690 },
  };
  function courtStill(c, w, h, e) {
    const F = fitOf(w, h);
    c.fillStyle = "#3a2a20"; c.fillRect(0, 0, w, h);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 4, vx1 = (w - F.ox) / F.s + 4;
    // Coffered ceiling, walnut panelling, a red carpet up the aisle.
    rr(c, vx0, 0, vx1 - vx0, 60, 0, "#5a4434", 0);
    for (let x = Math.floor(vx0 / 70) * 70; x < vx1; x += 70) rr(c, x + 8, 8, 54, 40, 3, "#4a382a", 2);
    rr(c, vx0, 60, vx1 - vx0, 590, 0, "#6e4f38", 0);
    for (let x = Math.floor(vx0 / 70) * 70; x < vx1; x += 70) { rr(c, x + 8, 120, 54, 180, 3, "#7a583e", 2); rr(c, x + 8, 440, 54, 150, 3, "#7a583e", 2); }
    rr(c, vx0, 650, vx1 - vx0, 110, 0, "#5a4434", 0);
    pg(c, [[300, 650], [400, 650], [430, 760], [270, 760]], "#8a2a3a", 0);
    // The curtain behind the bench, the scales over it (live), the docket board.
    rr(c, 190, 66, 320, 110, 0, "#7a1f2e", 3); for (let x = 206; x < 506; x += 22) ln(c, x, 68, x, 174, "rgba(0,0,0,.22)", 3);
    rr(c, 186, 62, 328, 12, 3, "#b08a3a", 2.5);
    { const folder = e.folder || "no folder open";
      rr(c, 20, 80, 160, 70, 5, "#2a2f3a", 3); tx(c, "CASE", 100, 102, font(SANS, 10, 900), "#d8b24f", "center");
      const fit = fitText(c, folder, 140, SANS, 14, 7, 900); tx(c, fit.text, 100, 128, fit.font, "#f3ead8", "center"); }
    // THE BENCH: raised, with PROMPIT.md on its front (the judge is live).
    { const S = CT.bench;
      rr(c, S.x0 + 4, S.y0 + 110, S.x1 - S.x0 - 8, 22, 4, "#8f6a48", 3); rr(c, S.x0 + 14, S.y0 + 132, S.x1 - S.x0 - 28, S.y1 - S.y0 - 140, 3, "#5e4430", 3);
      for (let x = S.x0 + 30; x < S.x1 - 40; x += 52) rr(c, x, S.y0 + 150, 40, 90, 3, "#6e4f38", 2);
      rr(c, (S.x0 + S.x1) / 2 - 66, S.y0 + 176, 132, 34, 4, "#f3ead8", 3);
      tx(c, "PROMPIT.md", (S.x0 + S.x1) / 2, S.y0 + 199, font(SANS, 15, 900), "#3a3440", "center");
      rr(c, S.x0 + 40, S.y0 + 98, 34, 12, 3, "#5a3a24", 2); }
    // GUIDANCE: the lectern, advice in a speech bubble, never checked.
    { const S = CT.guidance;
      pg(c, [[S.x0 + 50, S.y1 - 20], [S.x0 + 130, S.y1 - 20], [S.x0 + 120, S.y0 + 170], [S.x0 + 60, S.y0 + 170]], "#7b5a3e", 3);
      rr(c, S.x0 + 40, S.y0 + 160, 100, 16, 4, "#8f6a48", 3);
      rr(c, S.x0 + 8, S.y0 + 14, S.x1 - S.x0 - 16, 76, 10, "#fbf8ef", 3);
      pg(c, [[S.x0 + 70, S.y0 + 89], [S.x0 + 96, S.y0 + 89], [S.x0 + 80, S.y0 + 106]], "#fbf8ef", 0);
      ln(c, S.x0 + 70, S.y0 + 90, S.x0 + 80, S.y0 + 106, OL, 3); ln(c, S.x0 + 96, S.y0 + 90, S.x0 + 80, S.y0 + 106, OL, 3);
      tx(c, "“no libraries”", (S.x0 + S.x1) / 2, S.y0 + 42, font(HAND, 13), "#3a3440", "center");
      tx(c, "“no placeholders”", (S.x0 + S.x1) / 2, S.y0 + 68, font(HAND, 13), "#3a3440", "center");
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 14, 170, "GUIDANCE · ADVICE ONLY", "#f0e2c0", "#433a30"); }
    // DONE WHEN: the jury, six checks PROMPIT runs itself.
    { const S = CT.done;
      rr(c, S.x0 + 6, S.y0 + 162, S.x1 - S.x0 - 12, 98, 4, "#5e4430", 3); rr(c, S.x0 + 2, S.y0 + 154, S.x1 - S.x0 - 4, 12, 3, "#8f6a48", 3);
      plate(c, (S.x0 + S.x1) / 2, S.y0 + 214, 160, "DONE WHEN", "#2a2f3a", "#9be8b4");
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 14, 176, "CHECKED BY PROMPIT", "#2a2f3a", "#f0dfb0"); }
    // ENFORCE: the clerk's table, a DENIED file and its stamp, and the scale's weight.
    { const S = CT.enforce;
      rr(c, S.x0 + 10, S.y0 + 90, S.x1 - S.x0 - 20, 16, 4, "#8f6a48", 3); rr(c, S.x0 + 20, S.y0 + 106, S.x1 - S.x0 - 40, 70, 3, "#6e4f38", 3);
      rr(c, S.x0 + 36, S.y0 + 26, 96, 64, 2, "#fbf8ef", 2.5);
      tx(c, "deny-write:", S.x0 + 44, S.y0 + 44, font(MONO, 9, 700), "#3a3440"); tx(c, "dist/**", S.x0 + 44, S.y0 + 58, font(MONO, 9, 700), "#3a3440");
      c.save(); c.translate(S.x0 + 86, S.y0 + 74); c.rotate(-0.18); rr(c, -38, -11, 76, 22, 3, null, 0);
      c.strokeStyle = "#c0392b"; c.lineWidth = 3; c.strokeRect(-38, -11, 76, 22); tx(c, "DENIED", 0, 7, font(SANS, 15, 900), "#c0392b", "center"); c.restore();
      pg(c, [[S.x0 + 170, S.y0 + 90], [S.x0 + 226, S.y0 + 90], [S.x0 + 216, S.y0 + 44], [S.x0 + 180, S.y0 + 44]], "#5d636c", 2.5);
      rr(c, S.x0 + 188, S.y0 + 36, 20, 10, 3, "#5d636c", 2); tx(c, "MAX", S.x0 + 198, S.y0 + 74, font(SANS, 9, 900), "#f3ead8", "center");
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 24, 190, "ENFORCE · NOT WRITTEN", "#7a1f2e", "#fbe6c0"); }
    // The public's benches along the front.
    for (const x of [20, 500]) { rr(c, x, 700, 180, 12, 3, "#8f6a48", 2.5); rr(c, x + 6, 712, 168, 40, 2, "#6e4f38", 2); }
    c.restore();
  }
  function courtLive(c, w, h, e, now, hits, ui) {
    const F = fitOf(w, h), tt = reduced ? 0 : now / 1000;
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    // The scales over the bench sway.
    { const px = 350, py = 104, a = reduced ? 0 : Math.sin(tt * 1.2) * 0.1;
      ln(c, px, 150, px, py, "#d8b24f", 4); ov(c, px, py, 5, 5, "#d8b24f", 2);
      const lx = px - Math.cos(a) * 46, ly = py - Math.sin(a) * 46, rx = px + Math.cos(a) * 46, ry = py + Math.sin(a) * 46;
      ln(c, lx, ly, rx, ry, "#d8b24f", 3.5);
      for (const [x, y] of [[lx, ly], [rx, ry]]) { ln(c, x, y, x - 10, y + 22, "#b08a3a", 1.6); ln(c, x, y, x + 10, y + 22, "#b08a3a", 1.6); ov(c, x, y + 24, 14, 4, "#d8b24f", 2); } }
    // The judge: PROMPIT itself, and its gavel.
    { const S = CT.bench; faceStill(c, (S.x0 + S.x1) / 2, S.y0 + 112, 5.4, PROMPIT_FACE, { t: tt, blink: !reduced });
      const up = reduced ? 0 : Math.max(0, Math.sin(tt * 2.4)) * 0.6, gx = S.x0 + 57, gy = S.y0 + 96;
      c.save(); c.translate(gx, gy); c.rotate(-up); ln(c, 0, 0, 26, -10, "#5a3a24", 4); rr(c, 22, -20, 16, 22, 3, "#7a4a2a", 2.5); c.restore(); }
    // The jurors, each holding the name of a check PROMPIT can run: a name, not a result, so no tick and no green.
    { const S = CT.done, names = ["exists", "script", "contains", "absent", "absent-in", "smoke"];
      names.forEach((nm, i) => {
        const x = S.x0 + 34 + (i % 3) * 58, by = S.y0 + (i < 3 ? 72 : 134), bob = reduced ? 0 : Math.sin(tt * 2 + i) * 1.5;
        faceStill(c, x, by + bob, 2.8, Object.assign({ ink: ["teal", "sky", "amber", "orchid", "indigo", "slate"][i] }, CONCIERGE), { t: tt + i, blink: !reduced });
        rr(c, x - 26, by - 4 + bob, 52, 16, 3, "#fbf8ef", 2); tx(c, nm, x, by + 8 + bob, fitFont(c, nm, 48, SANS, 8.5, 5.5, 900), "#3a3440", "center");
      }); }
    stationsLive(c, F, hits, ui, [CT.bench, CT.guidance, CT.done, CT.enforce], inkOf(e, "amber"));
    c.restore();
  }

  /* THE HELP STAND, inside: the GUIDE as a kiosk at the bridge. Its three sections are three brochure pockets. */
  const HS = {
    start: { key: "start", x0: 24, y0: 110, x1: 124, y1: 430 },
    faq: { key: "faq", x0: 132, y0: 110, x1: 232, y1: 430 },
    issues: { key: "issues", x0: 240, y0: 110, x1: 340, y1: 430 },
    map: { key: "map", x0: 370, y0: 70, x1: 682, y1: 360 },
    desk: { key: "guide", x0: 220, y0: 540, x1: 480, y1: 700 },
  };
  function helpStill(c, w, h, e) {
    const F = fitOf(w, h), seed = hashStr(e.key || "help");
    c.fillStyle = "#2f9b8e"; c.fillRect(0, 0, w, h);
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    const vx0 = -F.ox / F.s - 4, vx1 = (w - F.ox) / F.s + 4;
    // The booth: teal boards, a white awning stripe at the top, a window onto the bridge.
    rr(c, vx0, 0, vx1 - vx0, 640, 0, "#3aa597", 0);
    for (let x = Math.floor(vx0 / 30) * 30; x < vx1; x += 30) ln(c, x, 40, x, 640, "rgba(0,0,0,.08)", 2);
    for (let x = Math.floor(vx0 / 40) * 40, k = 0; x < vx1; x += 40, k++) rr(c, x, 0, 40, 36, 0, k % 2 ? "#eef0ec" : "#2f9b8e", 0);
    ln(c, vx0, 36, vx1, 36, OL, 3);
    // The window onto the bridge, on the hour's sky.
    windowView(c, 380, 392, 290, 116, seed);
    { const L = (x0, y0, x1, y1, col, lw) => ln(c, x0, y0, x1, y1, col, lw);
      L(380, 488, 670, 476, "#bd4430", 5); for (const x of [450, 600]) { L(x, 488 - (x - 380) * 0.04, x, 410, "#bd4430", 5); }
      c.strokeStyle = "#bd4430"; c.lineWidth = 2; c.beginPath(); c.moveTo(380, 440); c.quadraticCurveTo(525, 500, 670, 430); c.stroke(); }
    rr(c, 380, 392, 290, 116, 0, null, 4); ln(c, 525, 392, 525, 508, "#eef0ec", 4);
    // THE BROCHURES: START HERE, FAQ, ISSUES AND FIXES.
    [[HS.start, "#57c28a", "START HERE"], [HS.faq, "#5a9fe0", "FAQ"], [HS.issues, "#e3a24a", "ISSUES AND FIXES"]].forEach(([S, col, nm]) => {
      rr(c, S.x0, S.y0 + 30, S.x1 - S.x0, S.y1 - S.y0 - 60, 5, "#eef0ec", 3);
      for (let k = 0; k < 3; k++) {
        const y = S.y0 + 50 + k * 80;
        rr(c, S.x0 + 12, y + 30, S.x1 - S.x0 - 24, 34, 3, "rgba(0,0,0,.12)", 2);
        for (let j = 0; j < 3; j++) rr(c, S.x0 + 18 + j * 3, y + 4 - j * 4, S.x1 - S.x0 - 40, 52, 2, j === 2 ? col : "#fbf8ef", 2);
        tx(c, k === 0 ? nm.split(" ")[0] : "", S.x0 + (S.x1 - S.x0) / 2 + 3, y + 26, font(SANS, 9, 900), "#1d1a26", "center");
      }
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 24, S.x1 - S.x0 - 4, nm, "#1f6b61", "#eef0ec");
    });
    // THE MAP: the island, the bridge, and YOU ARE HERE at its end (the pin is live).
    { const S = HS.map;
      rr(c, S.x0, S.y0, S.x1 - S.x0, S.y1 - S.y0, 6, "#eef0ec", 3.5); rr(c, S.x0 + 12, S.y0 + 12, S.x1 - S.x0 - 24, S.y1 - S.y0 - 52, 3, "#4f8fb0", 2);
      pg(c, [[S.x0 + 110, S.y0 + 70], [S.x0 + 250, S.y0 + 40], [S.x0 + 290, S.y0 + 150], [S.x0 + 220, S.y0 + 220], [S.x0 + 90, S.y0 + 200]], "#6a9a52", 2.5);
      pg(c, [[S.x0 + 12, S.y0 + 30], [S.x0 + 40, S.y0 + 26], [S.x0 + 50, S.y0 + 120], [S.x0 + 12, S.y0 + 130]], "#6a9a52", 2);
      ln(c, S.x0 + 46, S.y0 + 96, S.x0 + 104, S.y0 + 110, "#bd4430", 4);
      ov(c, S.x0 + 220, S.y0 + 150, 26, 16, "#4f8fb0", 2);
      rr(c, S.x0 + 160, S.y0 + 80, 10, 40, 1, "#9fb5c8", 1.5);
      plate(c, (S.x0 + S.x1) / 2, S.y1 - 32, 150, "THE ISLAND", "#1f6b61", "#eef0ec"); }
    // The counter (the clerk is live), its bell, and the word on its front.
    { const top = 580, bx = 430;
      rr(c, vx0, top, vx1 - vx0, 20, 4, "#eef0ec", 3); rr(c, vx0, top + 20, vx1 - vx0, 120, 0, "#237569", 3);
      tx(c, "HELP", 350, top + 94, font(SANS, 40, 900), "#eef0ec", "center");
      pg(c, [[bx - 20, top], [bx + 20, top], [bx + 14, top - 16], [bx - 14, top - 16]], "#d8b24f", 2);
      c.fillStyle = "#d8b24f"; c.beginPath(); c.arc(bx, top - 16, 13, Math.PI, 0); c.fill(); c.strokeStyle = OL; c.lineWidth = 2; c.stroke();
      ov(c, bx, top - 31, 3, 3, "#b08a3a", 1.5); }
    c.restore();
  }
  function helpLive(c, w, h, e, now, hits, ui) {
    const F = fitOf(w, h), tt = reduced ? 0 : now / 1000;
    c.save(); c.translate(F.ox, F.oy); c.scale(F.s, F.s);
    faceStill(c, 350, 584, 5.2, PROMPIT_FACE, { t: tt, blink: !reduced });
    // YOU ARE HERE bounces at the bridge's end.
    { const S = HS.map, b = reduced ? 0 : Math.abs(Math.sin(tt * 3)) * 6, x = S.x0 + 106, y = S.y0 + 108 - b;
      pg(c, [[x, y], [x - 7, y - 12], [x + 7, y - 12]], "#c0392b", 0); ov(c, x, y - 15, 8, 8, "#c0392b", 2); ov(c, x, y - 15, 3, 3, "#fbf8ef", 0);
      rr(c, x + 10, y - 26, 82, 16, 4, "#c0392b", 2); tx(c, "YOU ARE HERE", x + 51, y - 14.5, font(SANS, 8, 900), "#fbf8ef", "center"); }
    stationsLive(c, F, hits, ui, [HS.start, HS.faq, HS.issues, HS.map, HS.desk], inkOf(e, "teal"));
    c.restore();
  }

  /* CITY HALL, inside (v12.85): one office, SETTINGS, behind the facade. Each of its parts is a station. */
  const SET = {
    version: { key: "version", x0: 40, y0: 250, x1: 220, y1: 430 },
    theme: { key: "theme", x0: 260, y0: 250, x1: 440, y1: 430 },
    paths: { key: "paths", x0: 480, y0: 250, x1: 660, y1: 470 },
    subagents: { key: "subagents", x0: 40, y0: 470, x1: 300, y1: 676 },
    panels: { key: "panels", x0: 420, y0: 490, x1: 660, y1: 676 },
  };
  /** A version is drawn only when it looks like one: "v", digits and dots, at most 16 characters. Anything else draws nothing. */
  const versionShown = (v) => (typeof v === "string" && v.length <= 16 && /^v[0-9.]+$/.test(v) ? v : "");
  function settingsOffice(c, e) {
    const x0 = 20, y0 = 229, x1 = 680, y1 = 680;
    rr(c, x0, y0, x1 - x0, y1 - y0, 0, "#cbd2c5", 0);
    rr(c, x0, y1 - 80, x1 - x0, 60, 0, "rgba(0,0,0,.06)", 0); ln(c, x0, y1 - 80, x1, y1 - 80, "rgba(0,0,0,.18)", 2);
    rr(c, x0, y1 - 20, x1 - x0, 20, 0, "#8a6a4a", 0);
    for (let px = x0 + 24; px < x1; px += 28) ln(c, px, y1 - 18, px, y1, "rgba(0,0,0,.18)", 1.5);
    rr(c, x0, y0, x1 - x0, 6, 0, "#f3eee4", 0);
    for (const lx of [180, 350, 520]) { glowAt(c, lx, y0 + 20, 90, "255,236,190", 0.35); ln(c, lx, y0 + 6, lx, y0 + 14, "#5a5360", 2); ov(c, lx, y0 + 18, 13, 5, "#f3e6c0", 2); }
    plate(c, 350, y0 + 22, 150, "SETTINGS");
    // VERSION: the certificate. Its seal is green with a tick only when the files are signed and match (the check says "ok");
    // otherwise it is an empty disc in the frame's gold. SETTINGS says the check in words.
    { const S = SET.version, cx = (S.x0 + S.x1) / 2;
      rr(c, cx - 66, S.y0 + 30, 132, 100, 4, "#b08a3a", 3); rr(c, cx - 58, S.y0 + 38, 116, 84, 2, "#fbf6ea", 2);
      tx(c, "PROMPIT", cx, S.y0 + 62, font(SANS, 13, 900), "#433a30", "center");
      // The version this server runs, as the page was told it (canvas text, never markup), between the name and the lines.
      { const v = versionShown(e && e.version); if (v) { const f = fitText(c, v, 96, SANS, 9, 6, 800); tx(c, f.text, cx, S.y0 + 72.5, f.font, "#433a30", "center"); } }
      for (let k = 0; k < 3; k++) ln(c, cx - 40, S.y0 + 76 + k * 10, cx + 40 - k * 12, S.y0 + 76 + k * 10, "rgba(67,58,48,.45)", 1.6);
      if (e && e.integrity === "ok") { ov(c, cx + 36, S.y0 + 110, 13, 13, "#2f7a4a", 2.5); tx(c, "✓", cx + 36, S.y0 + 115, font(SANS, 13, 900), "#fbf6ea", "center"); }
      else ov(c, cx + 36, S.y0 + 110, 13, 13, "#b08a3a", 2.5);
      plate(c, cx, S.y1 - 34, 120, "VERSION"); }
    // THEME: the two finishes, Void and Neutral, the one in use ringed in the certificate's gold, and the switch at rest
    // where that theme puts it: up for Void, down for Neutral.
    { const S = SET.theme, cx = (S.x0 + S.x1) / 2, neutral = !!(e && e.theme === "neutral");
      rr(c, (neutral ? cx + 6 : cx - 70) - 5, S.y0 + 25, 74, 106, 7, "#b08a3a", 0);
      rr(c, cx - 70, S.y0 + 30, 64, 96, 4, "#050506", 3); tx(c, "VOID", cx - 38, S.y0 + 116, font(SANS, 9, 900), "#1fe86a", "center");
      rr(c, cx + 6, S.y0 + 30, 64, 96, 4, "#d9dbdf", 3); tx(c, "NEUTRAL", cx + 38, S.y0 + 116, font(SANS, 8, 900), "#127a3a", "center");
      rr(c, cx + 74, S.y0 + 62, 18, 28, 4, "#f3eee4", 2); rr(c, cx + 79, neutral ? S.y0 + 77 : S.y0 + 66, 8, 9, 2, "#3a3440", 0);
      plate(c, cx, S.y1 - 34, 110, "THEME"); }
    // ENGINE PATHS: the filing cabinet, a drawer for llama-server and one for the models.
    { const S = SET.paths, cx = (S.x0 + S.x1) / 2;
      rr(c, cx - 62, S.y0 + 20, 124, 176, 5, "#5a6370", 3);
      [["llama-server", "#e3dccd"], ["models", "#e3dccd"], ["", "#e3dccd"]].forEach(([nm, col], k) => {
        const y = S.y0 + 32 + k * 54;
        rr(c, cx - 52, y, 104, 46, 3, "#6c7684", 2.5); rr(c, cx - 30, y + 18, 60, 8, 3, "#3a4048", 0);
        if (nm) { rr(c, cx - 40, y + 4, 80, 12, 2, col, 1.5); tx(c, nm, cx, y + 13.5, fitFont(c, nm, 74, MONO, 9, 6, 700), "#3a3440", "center"); }
      });
      plate(c, cx, S.y1 - 14, 140, "ENGINE PATHS"); }
    // SUBAGENTS: a big attachment in, a small summary out.
    { const S = SET.subagents;
      rr(c, S.x0 + 10, S.y1 - 92, S.x1 - S.x0 - 20, 14, 4, "#7b5a3e", 3); rr(c, S.x0 + 22, S.y1 - 78, 10, 58, 2, "#5e4430", 2); rr(c, S.x1 - 32, S.y1 - 78, 10, 58, 2, "#5e4430", 2);
      for (let k = 0; k < 7; k++) rr(c, S.x0 + 30 + (k % 2), S.y1 - 100 - k * 7, 70, 7, 1, k % 3 ? "#fbf8ef" : "#e9e2d2", 1.5);
      tx(c, "@ big file", S.x0 + 66, S.y1 - 156, font(SANS, 9.5, 900), "#3a3440", "center");
      ln(c, S.x0 + 112, S.y1 - 128, S.x0 + 168, S.y1 - 128, "#3a3440", 3); pg(c, [[S.x0 + 168, S.y1 - 134], [S.x0 + 178, S.y1 - 128], [S.x0 + 168, S.y1 - 122]], "#3a3440", 0);
      rr(c, S.x0 + 190, S.y1 - 110, 46, 18, 2, "#fbf8ef", 2); tx(c, "summary", S.x0 + 213, S.y1 - 98, font(SANS, 7.5, 900), "#3a3440", "center");
      plate(c, (S.x0 + S.x1) / 2, S.y0 + 4, 130, "SUBAGENTS"); }
    // PANELS: a folding screen, and the arrows to drag its seams.
    { const S = SET.panels, cx = (S.x0 + S.x1) / 2;
      for (let k = 0; k < 3; k++) pg(c, [[cx - 84 + k * 56, S.y0 + 50 + (k % 2) * 8], [cx - 28 + k * 56, S.y0 + 50 + ((k + 1) % 2) * 8], [cx - 28 + k * 56, S.y1 - 30 + ((k + 1) % 2) * 6], [cx - 84 + k * 56, S.y1 - 30 + (k % 2) * 6]], ["#a7b8c8", "#c2d0dc", "#a7b8c8"][k], 3);
      ln(c, cx - 70, S.y0 + 30, cx + 70, S.y0 + 30, "#3a3440", 3);
      pg(c, [[cx - 78, S.y0 + 30], [cx - 66, S.y0 + 23], [cx - 66, S.y0 + 37]], "#3a3440", 0); pg(c, [[cx + 78, S.y0 + 30], [cx + 66, S.y0 + 23], [cx + 66, S.y0 + 37]], "#3a3440", 0);
      plate(c, cx, S.y1 - 14, 110, "PANELS"); }
    rr(c, x0, y0, x1 - x0, y1 - y0, 0, null, 3);
  }
  function settingsLive(c, F, e, tt, hits, ui) {
    // The clerk keeps the middle of the office, behind its desk.
    faceStill(c, 350, 600, 4.6, PROMPIT_FACE, { t: tt, blink: !reduced });
    rr(c, 300, 596, 100, 50, 5, "#7b5a3e", 3); rr(c, 296, 590, 108, 10, 4, "#8f6a48", 2.5);
    // SUBAGENTS' gear turns. (THEME's switch is in the still layer, at rest where the theme in use puts it.)
    { const S = SET.subagents; gear(c, S.x0 + 140, S.y1 - 160, 16, 8, tt * 0.9, "#8f98a2", 2.5); }
    stationsLive(c, F, hits, ui, [SET.version, SET.theme, SET.paths, SET.subagents, SET.panels], inkOf(e, "amber"));
  }

  const SCENES = { house: { still: houseStill, live: houseLive }, factory: { still: factoryStill, live: factoryLive }, walker: { still: streetStill, live: streetLive }, cityhall: { still: hallStill, live: hallLive }, library: { still: libraryStill, live: libraryLive },
    museum: { still: museumStill, live: museumLive }, university: { still: universityStill, live: universityLive }, police: { still: policeStill, live: policeLive },
    court: { still: courtStill, live: courtLive }, helpstand: { still: helpStill, live: helpLive } };
  /** The inside of one building, on its own canvas inside a scroller. The
   *  canvas is sticky and only as tall as the panel; a spacer gives the
   *  scroller the full height, and every draw reads scrollTop, so a tall
   *  tower never needs a canvas taller than the screen. */
  function makeInside(cv, scroller, spacer, entity, io) {
    const c = cv.getContext("2d"), hits = [];
    let still = null, stillKey = "";
    // hov is the tower floor under the pointer (a folder name); hovBook and
    // hovRoom are the lobby's BOOK A FLOOR plaque and a City Hall office. Kept
    // apart so a folder named like a room can never light the wrong thing.
    const me = { entity, hov: null, hovBook: false, hovRoom: null, sel: null, shaft: null, drag: null, carHov: false, dragged: false };
    me.height = (w, vh) => (me.entity.kind === "tower" ? Math.max(vh, towerHeight(me.entity, w)) : vh);
    me.draw = (now) => {
      const w = scroller.clientWidth, vh = scroller.clientHeight;
      if (!w || !vh) return;
      const e = me.entity, dpr = DPR(), full = me.height(w, vh);
      const sp = Math.max(0, full - vh) + "px";
      if (spacer.style.height !== sp) spacer.style.height = sp;
      const bw = Math.round(w * dpr), bh = Math.round(vh * dpr);
      if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; cv.style.height = vh + "px"; stillKey = ""; }
      const top = Math.max(0, Math.min(scroller.scrollTop, full - vh));
      hits.length = 0; me.shaft = null;
      if (e.kind === "tower") { towerLive(c, w, vh, top, e, now, hits, me); return; }
      const sc = SCENES[e.kind];
      c.setTransform(1, 0, 0, 1, 0, 0);
      if (!sc) { c.fillStyle = "#16151c"; c.fillRect(0, 0, bw, bh); return; }
      const fk = e.face ? e.face.id + e.face.ink : "";
      // City Hall's version, theme and seal are in the key beside the note (they are not a note: the city's hover prints a note).
      const key = [e.kind, bw, bh, e.key, e.state, e.note, e.version, e.theme, e.integrity, e.label, e.partner ? 1 : 0, e.butler, e.ink, fk, LIGHT.key].join("|");
      if (key !== stillKey) {
        if (!still) still = document.createElement("canvas");
        still.width = bw; still.height = bh;
        const g = still.getContext("2d");
        g.setTransform(dpr, 0, 0, dpr, 0, 0); g.lineJoin = "round"; g.lineCap = "round";
        sc.still(g, w, vh, e);
        stillKey = key;
      }
      c.drawImage(still, 0, 0);
      c.setTransform(dpr, 0, 0, dpr, 0, 0); c.lineJoin = "round";
      sc.live(c, w, vh, e, now, hits, me);
    };
    const local = (ev) => { const r = cv.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; };
    const at = (ev) => {
      const p = local(ev), y = p.y + (me.entity.kind === "tower" ? scroller.scrollTop : 0);
      for (const h of hits) if (p.x >= h.x0 && p.x <= h.x1 && y >= h.y0 && y <= h.y1) return h;
      return null;
    };
    const redraw = () => { if (reduced || !raf) me.draw(performance.now()); };
    const inShaft = (p) => !!me.shaft && p.x >= me.shaft.x0 && p.x <= me.shaft.x1;
    const onCar = (p) => inShaft(p) && p.y >= me.shaft.carY0 && p.y <= me.shaft.carY0 + me.shaft.carH;
    // The elevator as a scroll bar: grab the car and drag, or click the
    // shaft to send the car (and the view) there.
    cv.onpointerdown = (ev) => {
      if (ev.button !== 0) return;
      me.dragged = false;
      const p = local(ev);
      if (!inShaft(p)) return;
      const sh = me.shaft, span = Math.max(1, sh.vh - sh.carH), range = Math.max(0, sh.full - sh.vh);
      if (!onCar(p)) scroller.scrollTop = Math.max(0, Math.min(range, ((p.y - sh.carH / 2) / span) * range));
      me.drag = { y0: p.y, top0: scroller.scrollTop, k: range / span };
      try { cv.setPointerCapture(ev.pointerId); } catch { /* a synthetic event has no capture to take */ }
      cv.style.cursor = "grabbing";
      ev.preventDefault();
      redraw();
    };
    cv.onpointerup = (ev) => {
      if (!me.drag) return;
      me.drag = null; me.dragged = true;
      try { cv.releasePointerCapture(ev.pointerId); } catch { /* already released */ }
      cv.style.cursor = onCar(local(ev)) ? "grab" : "default";
      redraw();
    };
    cv.onclick = (ev) => {
      if (me.dragged) { me.dragged = false; return; }
      const h = at(ev); if (!h) return;
      if (h.kind === "level" && h.data && h.data.folder) me.sel = h.data.folder;
      if (h.kind === "room" && h.data && h.data.room) me.sel = h.data.room;
      if (io && io.onHit) io.onHit(h.kind, h.data, { clientX: ev.clientX, clientY: ev.clientY });
      redraw();
    };
    cv.onpointermove = (ev) => {
      const p = local(ev);
      if (me.drag) { scroller.scrollTop = Math.max(0, me.drag.top0 + (p.y - me.drag.y0) * me.drag.k); return; }
      const car = onCar(p), h = car ? null : at(ev), hv = h && h.kind === "level" && h.data ? h.data.folder : null;
      const hb = !!h && h.kind === "book", hr = h && h.kind === "room" && h.data ? h.data.room : null;
      cv.style.cursor = car ? "grab" : inShaft(p) ? "pointer" : h ? "pointer" : "default";
      if (hv !== me.hov || car !== me.carHov || hb !== me.hovBook || hr !== me.hovRoom) { me.hov = hv; me.carHov = car; me.hovBook = hb; me.hovRoom = hr; redraw(); }
    };
    cv.onpointerleave = () => { if (me.hov || me.carHov || me.hovBook || me.hovRoom) { me.hov = null; me.carHov = false; me.hovBook = false; me.hovRoom = null; redraw(); } };
    scroller.onscroll = () => me.draw(performance.now());
    me.destroy = () => {
      cv.onclick = null; cv.onpointermove = null; cv.onpointerleave = null; cv.onpointerdown = null; cv.onpointerup = null;
      scroller.onscroll = null; spacer.style.height = "0px"; still = null;
    };
    return me;
  }

  /* ------------------------------ music -------------------------------- */
  // Two chill moods, made as they play from oscillators and noise: no audio
  // file, no fetch. A look-ahead scheduler queues notes on the AudioContext's
  // own clock, so timer jitter never reaches the beat. The context is created
  // on first use and can only sound after a gesture; until then the first
  // click or key anywhere resumes it.
  const Music = (() => {
    let ac = null, master = null, vol = null, volume = 0.7, verb = null, timer = 0, mode = "off", want = "off", next = 0, step = 0, noise = null, bed = null, unlock = null;
    const SONG = {
      upbeat: {
        bpm: 86, swing: 0.14,
        // Dm9 · G13 · Cmaj9 · Am9, then Fmaj9 · Em7 · Dm9 · G7sus
        chords: [[50, 53, 57, 60, 64], [43, 53, 57, 59, 64], [48, 52, 55, 59, 62], [45, 52, 55, 60, 64], [41, 52, 55, 57, 60], [40, 50, 55, 59, 62], [38, 53, 57, 60, 64], [43, 53, 55, 60, 62]],
        scale: [62, 64, 67, 69, 72, 74, 76, 79],
      },
      melancholic: {
        bpm: 68, swing: 0.06,
        // Am9 · Fmaj7 · Cmaj7 · Em7, then Dm9 · Am7 · Fmaj7 · Esus4
        chords: [[45, 55, 59, 60, 64], [41, 55, 57, 60, 64], [48, 55, 59, 60, 64], [40, 55, 59, 62, 64], [38, 53, 57, 60, 64], [45, 52, 55, 60, 64], [41, 52, 57, 60, 64], [40, 52, 57, 59, 64]],
        scale: [57, 60, 62, 64, 67, 69, 72, 76],
      },
    };
    const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);
    function ctxUp() {
      if (ac) return true;
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AC) return false;
      ac = new AC();
      const comp = ac.createDynamicsCompressor();
      comp.threshold.value = -18; comp.ratio.value = 3; comp.attack.value = 0.01; comp.release.value = 0.25;
      const warm = ac.createBiquadFilter(); warm.type = "lowpass"; warm.frequency.value = 7200;
      master = ac.createGain(); master.gain.value = 0;
      // The listener's volume sits after the mood fades, so moving the slider
      // never fights a fade and a fade never moves the slider.
      vol = ac.createGain(); vol.gain.value = volume * volume;
      master.connect(vol); vol.connect(warm); warm.connect(comp); comp.connect(ac.destination);
      // A room made of noise: a stereo impulse that decays over 2.6 seconds.
      verb = ac.createConvolver();
      const len = Math.floor(ac.sampleRate * 2.6), ir = ac.createBuffer(2, len, ac.sampleRate);
      for (let ch = 0; ch < 2; ch++) { const d = ir.getChannelData(ch); for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.2); }
      verb.buffer = ir;
      const wet = ac.createGain(); wet.gain.value = 0.32;
      verb.connect(wet); wet.connect(master);
      noise = ac.createBuffer(1, ac.sampleRate, ac.sampleRate);
      const nd = noise.getChannelData(0); for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
      return true;
    }
    function out(node, send, pan) {
      const p = ac.createStereoPanner ? ac.createStereoPanner() : null;
      if (p) { p.pan.value = pan || 0; node.connect(p); p.connect(master); if (send) { const s = ac.createGain(); s.gain.value = send; p.connect(s); s.connect(verb); } }
      else { node.connect(master); if (send) { const s = ac.createGain(); s.gain.value = send; node.connect(s); s.connect(verb); } }
    }
    /** Attack, decay toward `sus`, hold until `end`, release. A note shorter
     *  than its decay releases from wherever the decay had reached, so the
     *  events never arrive out of order. */
    function env(g, t, a, peak, d, sus, r, end) {
      const pk = Math.max(0.0002, peak), e1 = t + a, e2 = Math.max(e1, Math.min(t + a + d, end)), stop = Math.max(e2, end);
      const lvl = Math.max(0.0002, pk * Math.pow(sus, (e2 - e1) / d));
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(pk, e1);
      if (e2 > e1) g.gain.exponentialRampToValueAtTime(lvl, e2);
      if (stop > e2) g.gain.setValueAtTime(lvl, stop);
      g.gain.exponentialRampToValueAtTime(0.0001, stop + r);
    }
    function epiano(t, m, dur, vel, pan) {
      const f = hz(m), g = ac.createGain(), lp = ac.createBiquadFilter();
      lp.type = "lowpass"; lp.frequency.value = 2600;
      const o1 = ac.createOscillator(), o2 = ac.createOscillator(), o3 = ac.createOscillator(), g3 = ac.createGain();
      o1.type = "sine"; o1.frequency.value = f; o2.type = "triangle"; o2.frequency.value = f * 2.001; o3.type = "sine"; o3.frequency.value = f * 4;
      const g2 = ac.createGain(); g2.gain.value = 0.18;
      g3.gain.setValueAtTime(0.25 * vel, t); g3.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
      o1.connect(g); o2.connect(g2); g2.connect(g); o3.connect(g3); g3.connect(g); g.connect(lp);
      env(g, t, 0.006, 0.16 * vel, 0.9, 0.35, 0.5, t + dur);
      out(lp, 0.35, pan);
      for (const o of [o1, o2, o3]) { o.start(t); o.stop(t + dur + 0.6); }
    }
    function pad(t, notes, dur, vel) {
      const lp = ac.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 900; lp.Q.value = 0.4;
      const g = ac.createGain();
      for (const m of notes) for (const det of [-7, 7]) {
        const o = ac.createOscillator(); o.type = "sawtooth"; o.frequency.value = hz(m); o.detune.value = det;
        o.connect(lp); o.start(t); o.stop(t + dur + 2);
      }
      lp.connect(g);
      env(g, t, 1.1, 0.022 * vel, 0.8, 0.8, 1.6, t + dur);
      out(g, 0.6, 0);
    }
    function bass(t, m, dur, vel) {
      const g = ac.createGain(), lp = ac.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 420;
      const o = ac.createOscillator(), o2 = ac.createOscillator(); o.type = "sine"; o.frequency.value = hz(m); o2.type = "triangle"; o2.frequency.value = hz(m);
      const g2 = ac.createGain(); g2.gain.value = 0.3;
      o.connect(g); o2.connect(g2); g2.connect(g); g.connect(lp);
      env(g, t, 0.01, 0.34 * vel, 0.25, 0.55, 0.15, t + dur);
      out(lp, 0, 0);
      o.start(t); o2.start(t); o.stop(t + dur + 0.3); o2.stop(t + dur + 0.3);
    }
    function pluck(t, m, vel, pan) {
      const g = ac.createGain(), o = ac.createOscillator(), o2 = ac.createOscillator();
      o.type = "sine"; o.frequency.value = hz(m); o2.type = "sine"; o2.frequency.value = hz(m) * 2;
      const g2 = ac.createGain(); g2.gain.value = 0.2;
      o.connect(g); o2.connect(g2); g2.connect(g);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.1 * vel, t + 0.008); g.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
      out(g, 0.55, pan);
      o.start(t); o2.start(t); o.stop(t + 1.7); o2.stop(t + 1.7);
    }
    function hit(t, kind, vel) {
      if (kind === "kick") {
        const o = ac.createOscillator(), g = ac.createGain();
        o.frequency.setValueAtTime(120, t); o.frequency.exponentialRampToValueAtTime(42, t + 0.14);
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.55 * vel, t + 0.005); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.38);
        o.connect(g); out(g, 0, 0); o.start(t); o.stop(t + 0.4);
        return;
      }
      const src = ac.createBufferSource(); src.buffer = noise;
      const f = ac.createBiquadFilter(), g = ac.createGain();
      let dur = 0.05, peak = 0.1 * vel, send = 0;
      if (kind === "hat") { f.type = "highpass"; f.frequency.value = 7600; dur = 0.045; peak = 0.05 * vel; }
      else if (kind === "snare") { f.type = "bandpass"; f.frequency.value = 1900; f.Q.value = 0.8; dur = 0.17; peak = 0.16 * vel; send = 0.25; }
      else { f.type = "lowpass"; f.frequency.value = 3200; dur = 0.26; peak = 0.07 * vel; send = 0.3; }
      src.connect(f); f.connect(g);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(peak, t + 0.004); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      out(g, send, kind === "hat" ? 0.25 : 0);
      src.start(t, Math.random() * 0.5); src.stop(t + dur + 0.05);
    }
    /** A soft rain bed under the melancholic mood: looped noise, filtered low. */
    function rainOn(on) {
      if (on && !bed) {
        const src = ac.createBufferSource(); src.buffer = noise; src.loop = true;
        const f = ac.createBiquadFilter(); f.type = "lowpass"; f.frequency.value = 1400;
        const f2 = ac.createBiquadFilter(); f2.type = "highpass"; f2.frequency.value = 300;
        const g = ac.createGain(); g.gain.value = 0.0001; g.gain.exponentialRampToValueAtTime(0.022, ac.currentTime + 3);
        src.connect(f); f.connect(f2); f2.connect(g); g.connect(master); src.start();
        bed = { src, g };
      } else if (!on && bed) {
        const b = bed; bed = null;
        b.g.gain.setTargetAtTime(0.0001, ac.currentTime, 0.4); b.src.stop(ac.currentTime + 2);
      }
    }
    /** One sixteenth: what plays on it, decided by the bar and the step. */
    function play(song, st, t, s16) {
      const bar = Math.floor(st / 16), pos = st % 16, prog = song.chords[bar % song.chords.length], beat = s16 * 4;
      const r = rng(bar * 7919 + pos * 31 + (song === SONG.upbeat ? 1 : 2));
      if (song === SONG.upbeat) {
        if (pos === 0) bass(t, prog[0], beat * 1.6, 1);
        if (pos === 8) bass(t, prog[0] + 7, beat * 0.9, 0.8);
        if (pos === 14) bass(t, prog[0] + 12, beat * 0.4, 0.6);
        if (pos === 0 || pos === 6 || pos === 10) for (let i = 1; i < prog.length; i++) epiano(t + i * 0.012, prog[i], beat * (pos === 0 ? 1.4 : 0.8), pos === 0 ? 0.9 : 0.65, (i - 2.5) * 0.12);
        if (pos === 0 || pos === 7 || pos === 10) hit(t, "kick", pos === 0 ? 1 : 0.75);
        if (pos === 4 || pos === 12) hit(t, "snare", 1);
        if (pos % 2 === 0) hit(t, "hat", pos % 4 === 0 ? 0.9 : 0.55);
        else if (r() < 0.25) hit(t, "hat", 0.3);
        if (bar % 4 >= 2 && pos % 2 === 0 && r() < 0.42) pluck(t, pickOf(song.scale, r()), 0.8, (r() - 0.5) * 0.6);
      } else {
        if (pos === 0) { pad(t, prog.slice(1), beat * 3.8, 1); bass(t, prog[0], beat * 3, 0.8); }
        if (pos === 0 || pos === 6 || pos === 11) epiano(t, prog[1 + ((pos / 5) | 0) % (prog.length - 1)] + 12, beat * 1.2, 0.55, (r() - 0.5) * 0.5);
        if (pos === 0 || pos === 10) hit(t, "kick", 0.55);
        if (pos === 8) hit(t, "brush", 1);
        if (pos % 4 === 2 && r() < 0.7) hit(t, "hat", 0.35);
        if ((pos === 3 || pos === 12) && r() < 0.5) pluck(t, pickOf(song.scale, r()) + 12, 0.6, (r() - 0.5) * 0.8);
      }
    }
    function tick() {
      if (!ac || mode === "off") return;
      const song = SONG[mode], s16 = 60 / song.bpm / 4;
      // v12.75 (review P3): after a stall (a busy main thread, a tab put in the background) `next` is behind the clock, and every
      // sixteenth it missed was scheduled at once, in the past: a burst of notes. Those are skipped, the beat kept where it was.
      if (next < ac.currentTime) {
        const behind = Math.ceil((ac.currentTime - next) / s16);
        next += behind * s16; step += behind;
      }
      while (next < ac.currentTime + 0.6) {
        const sw = step % 2 === 1 ? s16 * song.swing : 0;
        play(song, step, next + sw, s16);
        next += s16; step++;
      }
    }
    function start(m) {
      mode = m; step = 0; next = ac.currentTime + 0.1;
      master.gain.cancelScheduledValues(ac.currentTime);
      master.gain.setValueAtTime(Math.max(0.0001, master.gain.value), ac.currentTime);
      master.gain.linearRampToValueAtTime(m === "melancholic" ? 0.5 : 0.42, ac.currentTime + 1.8);
      rainOn(m === "melancholic");
      clearInterval(timer); timer = setInterval(tick, 120); tick();
    }
    function stopNow() {
      clearInterval(timer); timer = 0; mode = "off";
      if (!ac) return;
      master.gain.cancelScheduledValues(ac.currentTime);
      master.gain.setValueAtTime(master.gain.value, ac.currentTime);
      master.gain.linearRampToValueAtTime(0, ac.currentTime + 0.6);
      rainOn(false);
      // v12.38: once the fade is over, a context with nothing to play is SUSPENDED: a running
      // AudioContext keeps the system's audio thread busy even in silence. Not if a mood was
      // chosen again meanwhile (a switch passes through here), and set() resumes it.
      const a = ac;
      setTimeout(() => { if (mode === "off" && want === "off" && a.state === "running") a.suspend().catch(() => {}); }, 800);
    }
    function armUnlock() {
      if (unlock) return;
      unlock = () => {
        document.removeEventListener("pointerdown", unlock, true); document.removeEventListener("keydown", unlock, true); unlock = null;
        if (ac && want !== "off") ac.resume().then(() => { if (want !== "off" && mode !== want) start(want); }).catch(() => {});
      };
      document.addEventListener("pointerdown", unlock, true); document.addEventListener("keydown", unlock, true);
    }
    return {
      /** "off" | "upbeat" | "melancholic". Switching fades one out and the
       *  other in; "off" fades out and stops scheduling. */
      set(m) {
        want = m === "upbeat" || m === "melancholic" ? m : "off";
        if (want === "off") { stopNow(); return; }
        if (!ctxUp()) return;
        if (mode === want) return;
        if (mode !== "off") stopNow();
        if (ac.state === "running") { start(want); return; }
        ac.resume().then(() => { if (ac.state === "running") { if (want !== "off" && mode !== want) start(want); } else armUnlock(); }).catch(() => armUnlock());
        if (ac.state !== "running") armUnlock();
      },
      /** 0..1, heard on a squared curve so the low end of the slider is usable. */
      volume(v) {
        volume = Math.max(0, Math.min(1, Number(v) || 0));
        if (vol) { vol.gain.cancelScheduledValues(ac.currentTime); vol.gain.setTargetAtTime(volume * volume, ac.currentTime, 0.05); }
      },
      /** v12.38: the window is hidden. Nothing is scheduled and the context is suspended, so a
       *  hidden PROMPORT costs no audio thread; the mood chosen is kept for wake(). (A hidden
       *  page's timers are slowed to about a second, longer than the 0.6 s look-ahead, so the
       *  music stuttered there anyway.) */
      sleep() {
        clearInterval(timer); timer = 0; mode = "off";
        if (ac && ac.state === "running") ac.suspend().catch(() => {});
      },
      /** The window is shown again: the mood chosen before sleep() picks up. */
      wake() {
        if (want === "off" || !ac) return;
        ac.resume().then(() => { if (ac.state === "running") { if (want !== "off" && mode !== want) start(want); } else armUnlock(); }).catch(() => armUnlock());
      },
      get mode() { return want; },
      get playing() { return mode !== "off" && !!ac && ac.state === "running"; },
    };
  })();

  /* ------------------------------ API ---------------------------------- */
  const Promport = {
    mount(hostEl, o) {
      host = hostEl; opts = o || {};
      reduced = !!(opts.reduced || (globalThis.matchMedia && globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches));
      if (opts.grid) grid = { w: Math.max(12, Math.min(64, opts.grid.w | 0)), h: Math.max(8, Math.min(64, opts.grid.h | 0)) };
      if (terrain.length !== grid.w * grid.h) terrain = cityLake();
      canvas = document.createElement("canvas"); canvas.className = "pp-canvas";
      host.innerHTML = ""; host.appendChild(canvas); ctx = canvas.getContext("2d");
      canvas.addEventListener("mousemove", onMove); canvas.addEventListener("mousedown", onDown);
      globalThis.addEventListener("mouseup", onUp); canvas.addEventListener("mouseleave", onLeave);
      canvas.addEventListener("wheel", onWheel, { passive: false });
      canvas.addEventListener("contextmenu", onMenu);
      globalThis.addEventListener("resize", Promport.relayout);
      document.addEventListener("visibilitychange", onVisibility);
      visible = document.visibilityState !== "hidden"; paused = false;
      sized = false; resize(); if (sized) centre(); place(true); syncWalkers(); lastMs = 0; kick();
      if (opts.onZoom) opts.onZoom(zoomPct());
    },
    unmount() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      if (inside) { inside.destroy(); inside = null; }
      Music.set("off");
      if (canvas) { canvas.removeEventListener("mousemove", onMove); canvas.removeEventListener("mousedown", onDown); canvas.removeEventListener("mouseleave", onLeave); canvas.removeEventListener("wheel", onWheel); canvas.removeEventListener("contextmenu", onMenu); }
      globalThis.removeEventListener("mouseup", onUp); globalThis.removeEventListener("resize", Promport.relayout);
      document.removeEventListener("visibilitychange", onVisibility);
      if (host) host.innerHTML = "";
      host = null; canvas = null; ctx = null; hover = null; drag = null; pan = null; paused = false; sized = false; HIT.clear(); gCache = null; gKey = "";
    },
    /** Re-fit the canvas to its host. A hidden host (an inside is open) is
     *  left alone: measured there, every size is zero and the camera would
     *  be centred on nothing. The first real size centres the map. */
    relayout() {
      if (!canvas || !host || !host.clientWidth || !host.clientHeight) return;
      const first = !sized;
      resize(); if (first) centre();
      lastMs = 0; kick();
    },
    setModel(m) { model = m && Array.isArray(m.entities) ? m : { entities: [] }; place(false); syncWalkers(); kick(); },
    setLayout(l) { layout = (l && typeof l === "object") ? Object.assign({}, l) : {}; place(true); kick(); },
    /** Turn a building to face the other way, or back (v11.95). It is pinned
     *  to the cell it stands on, as a drag would pin it, so the facing is kept
     *  beside the place in the one layout the page stores. A walker, or a key
     *  with no building, is refused. */
    rotate(key) {
      const c = cells[key], e = model.entities.find((z) => z.key === key);
      if (!c || !e || e.kind === "walker") return false;
      layout[key] = isTurned(key) ? { x: c.x, y: c.y } : { x: c.x, y: c.y, r: 1 };
      place(true); kick();
      if (opts.onLayout) opts.onLayout(Object.assign({}, layout));
      return true;
    },
    zoomBy(f) { zoomTo(zoom * f); },
    zoomReset() { zoom = Math.max(ZHOME, minZoom()); if (canvas) centre(); if (opts.onZoom) opts.onZoom(zoomPct()); kick(); },
    /** The zoom as a percentage of the home view (the view reset returns to). */
    get zoomPercent() { return zoomPct(); },
    /** A PROMPIT mailman walks the handoff from one house to the other. */
    mail(fromKey, toKey) { if (reduced) return; mails.push({ from: fromKey, to: toKey, t0: performance.now() }); kick(); },
    /** Go inside a building: its scene on `cv` inside `scroller` (with
     *  `spacer` giving a tall scene its height), the city paused until the
     *  handle is destroyed. `io.onHit(kind, data)` hears a click on the
     *  computer, the task board, a floor, the resident, the lobby's BOOK A
     *  FLOOR plaque ("book") or a City Hall office ("room"). */
    enter(cv, scroller, spacer, entity, io) {
      if (inside) inside.destroy();
      inside = makeInside(cv, scroller, spacer, entity, io);
      paused = true; hover = null; drag = null; pan = null;
      const me = inside;
      lastMs = 0; kick();
      me.draw(performance.now());
      return {
        update(e) { if (inside === me) { me.entity = e; if (reduced) me.draw(performance.now()); } },
        /** Mark the floor whose stream is on the right, or in City Hall the
         *  office whose panel is. */
        select(folder) { if (inside === me) { me.sel = folder || null; if (reduced || !raf) me.draw(performance.now()); } },
        destroy() {
          if (inside !== me) return;
          me.destroy(); inside = null; paused = false;
          if (canvas) { lastMs = 0; Promport.relayout(); }
        },
      };
    },
    /** Background music: "off", "upbeat" or "melancholic". */
    music(m) { Music.set(m); },
    /** Music volume, 0 to 100. */
    volume(pct) { Music.volume((Number(pct) || 0) / 100); },
    /** "clock" follows this computer's time; "dawn", "day", "sunset" or
     *  "night" pins one. */
    setTime(m) {
      timeMode = m === "dawn" || m === "day" || m === "sunset" || m === "night" ? m : "clock";
      lightMs = 0;
      if (updateLight()) { SPR.clear(); SMALL.clear(); gKey = ""; }
      if (inside) inside.draw(performance.now());
      kick();
    },
    get time() { return timeMode; },
    get musicMode() { return Music.mode; },
    get grid() { return Object.assign({}, grid); },
  };
  globalThis.Promport = Promport;
})();
