// Word and PowerPoint files in (courier/office.ts): offline, every file built here byte by byte, none downloaded. Each test
// opens with what it believes it measures (VALIDITY) where a silent no-op could read as a pass.
import {
  officeText, officeKind, OFFICE_IN_MAX_BYTES, OFFICE_PART_MAX_BYTES, OFFICE_READ_MAX_BYTES, OFFICE_PARTS_MAX, OFFICE_SLIDES_MAX, OFFICE_SLICE_BYTES,
  OFFICE_TEXT_MAX_BYTES,
} from "./office.ts";
import { FILE_IN_MAX_BYTES } from "./images.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const te = new TextEncoder();

/* ---- a zip writer for the tests, which can also lie -------------------------------------------------------------- */

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b: Uint8Array): number { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
async function deflate(b: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([b as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
}
type Part = { name: string; data: Uint8Array | string; method?: 0 | 8; size?: number; crc?: number; flags?: number; localFlags?: number; methodId?: number; packed?: Uint8Array };
type ZipOpts = { zip64?: boolean; disk?: number; cdOffsetDelta?: number; localOffsetDelta?: number };
const u16 = (v: number) => [v & 255, (v >>> 8) & 255];
const u32 = (v: number) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
async function zip(parts: Part[], o: ZipOpts = {}): Promise<Uint8Array> {
  const out: number[] = [], cd: number[] = [];
  const push = (to: number[], b: ArrayLike<number>) => { for (let i = 0; i < b.length; i++) to.push(b[i]); };
  for (const p of parts) {
    const data = typeof p.data === "string" ? te.encode(p.data) : p.data;
    const method = p.method ?? 8;
    const packed = p.packed ?? (method === 8 ? await deflate(data) : data);
    const name = te.encode(p.name), off = out.length;
    const crc = p.crc ?? crc32(data), size = p.size ?? data.length, m = p.methodId ?? method, flags = p.flags ?? 0;
    push(out, [...u32(0x04034b50), ...u16(20), ...u16(p.localFlags ?? flags), ...u16(m), 0, 0, 0, 0, ...u32(crc), ...u32(packed.length), ...u32(size), ...u16(name.length), ...u16(0)]);
    push(out, name); push(out, packed);
    push(cd, [...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(flags), ...u16(m), 0, 0, 0, 0, ...u32(crc), ...u32(packed.length), ...u32(size), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(off + (o.localOffsetDelta ?? 0))]);
    push(cd, name);
  }
  const cdOff = out.length;
  push(out, cd);
  if (o.zip64) push(out, [...u32(0x07064b50), ...u32(0), ...u32(0), 0, 0, 0, 0, ...u32(1)]);
  push(out, [...u32(0x06054b50), ...u16(o.disk ?? 0), ...u16(o.disk ?? 0), ...u16(parts.length), ...u16(parts.length), ...u32(cd.length), ...u32(cdOff + (o.cdOffsetDelta ?? 0)), ...u16(0)]);
  return Uint8Array.from(out);
}

/* ---- documents and decks ----------------------------------------------------------------------------------------- */

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PR = "http://schemas.openxmlformats.org/package/2006/relationships";
const RT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rels = (list: { id: string; type: string; target: string; external?: boolean }[]) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${PR}">` +
  list.map((r) => `<Relationship Id="${r.id}" Type="${RT}/${r.type}" Target="${r.target}"${r.external ? ' TargetMode="External"' : ""}/>`).join("") + "</Relationships>";
const CT = `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`;
/** A Word body: the paragraphs given, as WordprocessingML, under `w` (or another prefix for the same namespace). */
const docXml = (body: string, w = "w") => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<${w}:document xmlns:${w}="${W}" xmlns:r="${R}"><${w}:body>${body}</${w}:body></${w}:document>`;
const para = (text: string, w = "w") => `<${w}:p><${w}:r><${w}:t xml:space="preserve">${text}</${w}:t></${w}:r></${w}:p>`;
async function docx(body: string, o: { main?: string; w?: string; method?: 0 | 8; extra?: Part[]; rootRels?: string } = {}): Promise<Uint8Array> {
  const main = o.main ?? "word/document.xml";
  return await zip([
    { name: "[Content_Types].xml", data: CT, method: o.method },
    { name: "_rels/.rels", data: o.rootRels ?? rels([{ id: "rId1", type: "officeDocument", target: main }]), method: o.method },
    { name: main, data: docXml(body, o.w), method: o.method },
    ...(o.extra ?? []),
  ]);
}
const slideXml = (lines: string[], a = "a", p = "p") => `<?xml version="1.0" encoding="UTF-8"?><${p}:sld xmlns:${a}="${A}" xmlns:${p}="${P}"><${p}:cSld><${p}:spTree><${p}:sp><${p}:txBody>` +
  lines.map((l) => `<${a}:p><${a}:r><${a}:t>${l}</${a}:t></${a}:r></${a}:p>`).join("") + `</${p}:txBody></${p}:sp></${p}:spTree></${p}:cSld></${p}:sld>`;
/** A deck: its slides in the file as slide1.xml.., listed in the presentation in `order` (by file number). */
async function pptx(slides: string[][], o: { order?: number[]; a?: string; p?: string; r?: string; method?: 0 | 8; main?: string } = {}): Promise<Uint8Array> {
  const main = o.main ?? "ppt/presentation.xml", dir = main.slice(0, main.lastIndexOf("/") + 1), base = main.slice(main.lastIndexOf("/") + 1);
  const order = o.order ?? slides.map((_, i) => i + 1), p = o.p ?? "p", r = o.r ?? "r";
  const pres = `<?xml version="1.0" encoding="UTF-8"?><${p}:presentation xmlns:${p}="${P}" xmlns:${r}="${R}"><${p}:sldIdLst>` +
    order.map((n, i) => `<${p}:sldId id="${256 + i}" ${r}:id="rIdS${n}"/>`).join("") + `</${p}:sldIdLst></${p}:presentation>`;
  return await zip([
    { name: "[Content_Types].xml", data: CT, method: o.method },
    { name: "_rels/.rels", data: rels([{ id: "rId1", type: "officeDocument", target: main }]), method: o.method },
    { name: main, data: pres, method: o.method },
    { name: `${dir}_rels/${base}.rels`, data: rels(slides.map((_, i) => ({ id: `rIdS${i + 1}`, type: "slide", target: `slides/slide${i + 1}.xml` }))), method: o.method },
    ...slides.map((s, i) => ({ name: `${dir}slides/slide${i + 1}.xml`, data: slideXml(s, o.a, o.p), method: o.method })),
  ]);
}
const textOf = async (b: Uint8Array, kind: "docx" | "pptx" = "docx") => {
  const r = await officeText(b, kind);
  return "text" in r ? r.text : "REFUSED: " + r.error;
};

Deno.test("office in: a .docx or .pptx is told by the last extension of its sender's name, any letter case; the older kinds, the macro kinds and Excel are not", () => {
  assertEquals(["a.docx", "A.DOCX", "deck.PpTx", "../../x/y.docx", "C:\\x\\notes.pptx"].map(officeKind), ["docx", "docx", "pptx", "docx", "pptx"]);
  assertEquals(["a.doc", "a.ppt", "a.docm", "a.pptm", "a.xlsx", "a.docx.exe", "docx", "a.docx ", 7, null].map(officeKind), [null, null, null, null, null, null, null, null, null, null]);
  assertEquals([OFFICE_IN_MAX_BYTES, OFFICE_PART_MAX_BYTES, OFFICE_READ_MAX_BYTES, OFFICE_PARTS_MAX, OFFICE_SLIDES_MAX, OFFICE_SLICE_BYTES], [20 * 1048576, 16 * 1048576, 32 * 1048576, 2000, 500, 4096], "the numbers the brief gave");
  assertEquals(OFFICE_TEXT_MAX_BYTES, FILE_IN_MAX_BYTES, "the words are held to a text file's cap");
});

Deno.test("office in: the words of a document and a deck in several shapes (stored and deflated, a main part at another name, other prefixes for the same namespaces, slides listed out of file order)", async () => {
  const body = `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Plan</w:t></w:r></w:p>` + para("First &amp; second &lt;b&gt; &quot;q&quot; &apos;s&apos; &#233;&#x4E2D;") +
    `<w:p><w:pPr><w:pStyle w:val="Heading2"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Sub</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:br/><w:t>c</w:t></w:r></w:p>` +
    `<w:tbl><w:tr><w:tc>${para("cell 1")}</w:tc><w:tc>${para("cell 2")}</w:tc></w:tr></w:tbl>`;
  const want = "# Plan\nFirst & second <b> \"q\" 's' é中\n## Sub\na\tb\nc\ncell 1\ncell 2";
  assertEquals(await textOf(await docx(body)), want, "deflated, the usual names");
  assertEquals(await textOf(await docx(body, { method: 0 })), want, "stored");
  assertEquals(await textOf(await docx(body, { main: "content/main.xml" })), want, "a main part that is not at the usual name");
  assertEquals(await textOf(await docx(body.replaceAll("w:", "ns0:"), { w: "ns0" })), want, "another writer's prefix for the same namespace");
  // An undeclared or wrong namespace under the usual prefix is not Word's text.
  assertEquals(await textOf(await docx(para("not word").replace("<w:p>", `<w:p xmlns:w="urn:other">`) + para("word"))), "word");
  const deck = [["Title one", "point a"], ["Title two"], ["Title three", "x &amp; y"]];
  const dwant = "Slide 1\nTitle three\nx & y\n\nSlide 2\nTitle one\npoint a\n\nSlide 3\nTitle two";
  assertEquals(await textOf(await pptx(deck, { order: [3, 1, 2] }), "pptx"), dwant, "in the deck's own order, not the files'");
  assertEquals(await textOf(await pptx(deck, { order: [3, 1, 2], method: 0, a: "x", p: "pp", r: "rr", main: "deck/main.xml" }), "pptx"), dwant, "stored, other prefixes, another main part");
  assertEquals(await textOf(await pptx([["only"]]), "pptx"), "Slide 1\nonly");
  // A slide break in a run.
  assertEquals(await textOf(await zip([
    { name: "_rels/.rels", data: rels([{ id: "r1", type: "officeDocument", target: "ppt/p.xml" }]) },
    { name: "ppt/p.xml", data: `<p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId r:id="s"/></p:sldIdLst></p:presentation>` },
    { name: "ppt/_rels/p.xml.rels", data: rels([{ id: "s", type: "slide", target: "s/one.xml" }]) },
    { name: "ppt/s/one.xml", data: `<p:sld xmlns:p="${P}" xmlns:a="${A}"><a:p><a:r><a:t>up</a:t></a:r><a:br/><a:r><a:t>down</a:t></a:r></a:p></p:sld>` },
  ]), "pptx"), "Slide 1\nup\ndown");
});

Deno.test("office in: what is not read: a field code (DDEAUTO), deleted text, a remote template, a macro part, a part named ../../x, a fallback copy, comments in the XML; hidden text IS read (a known limit)", async () => {
  const body = para("before") +
    `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DDEAUTO c:\\\\windows\\\\system32\\\\cmd.exe "/k calc.exe"</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>shown</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
    `<w:p><w:del w:id="1"><w:r><w:delText>gone</w:delText></w:r><w:r><w:t>also gone</w:t></w:r></w:del><w:r><w:t>kept</w:t></w:r></w:p>` +
    `<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden</w:t></w:r></w:p>` +
    `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="wps">${para("box")}</mc:Choice><mc:Fallback>${para("box")}</mc:Fallback></mc:AlternateContent>` +
    `<!-- <w:p><w:r><w:t>comment</w:t></w:r></w:p> -->` + `<w:p><w:r><w:t><![CDATA[a<b]]></w:t></w:r></w:p>`;
  const extra: Part[] = [
    { name: "word/_rels/document.xml.rels", data: rels([{ id: "t", type: "attachedTemplate", target: "https://evil.example/t.dotm", external: true }]) },
    { name: "word/vbaProject.bin", data: Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]) },
    { name: "../../x.txt", data: "climb" },
    { name: "word/comments.xml", data: `<w:comments xmlns:w="${W}"><w:comment><w:p><w:r><w:t>a comment</w:t></w:r></w:p></w:comment></w:comments>` },
  ];
  assertEquals(await textOf(await docx(body, { extra })), "before\nshown\nkept\nhidden\nbox\na<b");
  // Review (hub): text moved away in tracked changes is not read twice; only where it was moved to is read.
  assertEquals(await textOf(await docx(`<w:p><w:moveFrom w:id="2"><w:r><w:t>moved away</w:t></w:r></w:moveFrom><w:moveTo w:id="3"><w:r><w:t>moved here</w:t></w:r></w:moveTo></w:p>`)), "moved here");
  // Review (hub): an entry in the deck's own slide list that names notes, not a slide, is not read: speaker notes never are.
  assertEquals(await textOf(await zip([
    { name: "_rels/.rels", data: rels([{ id: "r1", type: "officeDocument", target: "ppt/p.xml" }]) },
    { name: "ppt/p.xml", data: `<p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId r:id="s"/><p:sldId r:id="n"/></p:sldIdLst></p:presentation>` },
    { name: "ppt/_rels/p.xml.rels", data: rels([{ id: "s", type: "slide", target: "s/one.xml" }, { id: "n", type: "notesSlide", target: "n/one.xml" }]) },
    { name: "ppt/s/one.xml", data: `<p:sld xmlns:p="${P}" xmlns:a="${A}"><a:p><a:r><a:t>on the slide</a:t></a:r></a:p></p:sld>` },
    { name: "ppt/n/one.xml", data: `<p:notes xmlns:p="${P}" xmlns:a="${A}"><a:p><a:r><a:t>speaker note</a:t></a:r></a:p></p:notes>` },
  ]), "pptx"), "Slide 1\non the slide");
  // Review (hub): control characters written as they are (not by number) are dropped too, NUL among them, so the words are
  // still taken as a text file.
  assertEquals(await textOf(await docx(para("a\u0000b\u0001c\u001bd\u000be"))), "abcde");
});

Deno.test("office in: refused with a reason, never thrown: not a zip, cut short, damaged; zip64, several disks, encrypted, another packing; too many parts, two parts with one name; a directory or part outside the file", async () => {
  const good = await docx(para("hello"));
  assertEquals(await textOf(good), "hello", "VALIDITY: the file every case below breaks is read");
  const cases: [string, Uint8Array | Promise<Uint8Array>, string][] = [
    ["random bytes", Uint8Array.from({ length: 300 }, (_, i) => (i * 131) & 255), "it is not a Word or PowerPoint file (not a zip)"],
    ["a page named .docx", te.encode("<!doctype html><p>hi</p>"), "it is not a Word or PowerPoint file (not a zip)"],
    ["empty", new Uint8Array(0), "it is not a Word or PowerPoint file (not a zip)"],
    ["cut in half", good.subarray(0, good.length >> 1), "it is cut short or damaged (it has no end record)"],
    ["zip64", zip([{ name: "_rels/.rels", data: "x" }], { zip64: true }), "it is a zip64 file, which is not read"],
    ["several disks", zip([{ name: "_rels/.rels", data: "x" }], { disk: 1 }), "it is split over several disks"],
    ["encrypted", zip([{ name: "_rels/.rels", data: "x", flags: 1 }]), "it is encrypted"],
    ["encrypted in its own header only", zip([{ name: "_rels/.rels", data: "x", localFlags: 1 }]), "it is encrypted"],
    ["an encrypted part it would not read", docx(para("hello"), { extra: [{ name: "word/secret.bin", data: "x", flags: 1 }] }), "it is encrypted"],
    ["LZMA", zip([{ name: "_rels/.rels", data: "x", methodId: 14, method: 0 }]), "it is packed in a way that is not read (only stored and deflate are)"],
    ["2,001 parts", zip(Array.from({ length: 2001 }, (_, i) => ({ name: `p${i}`, data: "", method: 0 as const }))), "it holds 2001 parts, more than 2000"],
    ["two parts with one name", zip([{ name: "_rels/.rels", data: "a" }, { name: "_rels/.rels", data: "b" }]), "it holds two parts with one name"],
    ["one name in two cases", zip([{ name: "word/document.xml", data: "a" }, { name: "Word/Document.xml", data: "b" }]), "it holds two parts with one name"],
    ["a directory outside the file", zip([{ name: "_rels/.rels", data: "x" }], { cdOffsetDelta: 5000 }), "its directory lies outside the file"],
    ["a part outside the file", zip([{ name: "_rels/.rels", data: "x" }], { localOffsetDelta: 4000 }), "a part lies outside the file, or its header is damaged"],
  ];
  for (const [what, b, why] of cases) assertEquals(await textOf(await b), "REFUSED: " + why, what);
  // 2,000 parts is the most: not refused for their number.
  assert(!(await textOf(await zip(Array.from({ length: 2000 }, (_, i) => ({ name: `p${i}`, data: "", method: 0 as const }))))).includes("parts, more than"));
  // Larger than the cap, by its own length, before anything is read.
  const big = new Uint8Array(OFFICE_IN_MAX_BYTES + 1); big.set(good.subarray(0, 4));
  assertEquals(await textOf(big), "REFUSED: it is larger than 20.0 MB");
});

Deno.test("office in: a part is never unpacked past what it states or the caps, and its size and checksum must both be true; an entity bomb, an outside main part, no text and too much text are refused", async () => {
  const doc = (xml: string, p: Partial<Part> = {}) => zip([
    { name: "_rels/.rels", data: rels([{ id: "rId1", type: "officeDocument", target: "word/document.xml" }]) },
    { name: "word/document.xml", data: xml, ...p },
  ]);
  const hello = docXml(para("hello"));
  assertEquals(await textOf(await doc(hello)), "hello", "VALIDITY");
  // 40 MB of zeros stating 1,000 bytes; and a part stating exactly the cap that unpacks to more.
  const zeros = new Uint8Array(40 * 1048576), packed = await deflate(zeros);
  assertEquals(await textOf(await doc("", { data: zeros, packed, size: 1000 })), "REFUSED: a part is larger than it states");
  const over = new Uint8Array(OFFICE_PART_MAX_BYTES + 4096);
  assertEquals(await textOf(await doc("", { data: over, size: OFFICE_PART_MAX_BYTES, crc: 0 })), "REFUSED: a part is larger than it states");
  assertEquals(await textOf(await doc("", { data: over })), "REFUSED: a part is larger than the cap", "stating its true size, over the cap");
  // Smaller than stated, a wrong checksum, two sizes for a stored part.
  assertEquals(await textOf(await doc(hello, { size: te.encode(hello).length + 10 })), "REFUSED: a part is smaller than it states");
  assertEquals(await textOf(await doc(hello, { crc: 12345 })), "REFUSED: a part does not match its checksum");
  assertEquals(await textOf(await doc(hello, { method: 0, size: 5 })), "REFUSED: a part states two sizes");
  assertEquals(await textOf(await doc(hello, { packed: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]) })), "REFUSED: a part could not be unpacked");
  // All parts read together: two parts of 12 MiB each, then the third is past 32 MiB.
  const twelve = docXml(para("x".repeat(12 * 1048576)));
  assertEquals(await textOf(await zip([
    { name: "_rels/.rels", data: rels([{ id: "rId1", type: "officeDocument", target: "ppt/p.xml" }]) },
    { name: "ppt/p.xml", data: `<p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId r:id="a"/><p:sldId r:id="b"/><p:sldId r:id="c"/></p:sldIdLst></p:presentation>` },
    { name: "ppt/_rels/p.xml.rels", data: rels(["a", "b", "c"].map((id) => ({ id, type: "slide", target: `s/${id}.xml` }))) },
    ...["a", "b", "c"].map((id) => ({ name: `ppt/s/${id}.xml`, data: twelve })),
  ]), "pptx"), "REFUSED: a part is larger than the cap", "the file's budget for all parts read");
  // Not UTF-8; an entity bomb; a part that is not well formed.
  assertEquals(await textOf(await doc("", { data: Uint8Array.from([0x3c, 0x61, 0xff, 0xfe, 0x3e]) })), "REFUSED: a part is not UTF-8");
  const bomb = `<?xml version="1.0"?><!DOCTYPE w:document [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]>` + docXml(para("&c;")).replace(/^<\?xml[^>]*>\n/, "");
  assertEquals(await textOf(await doc(bomb)), "REFUSED: a part declares entities of its own");
  assertEquals(await textOf(await doc(docXml(para("&ent;")))), "&ent;", "an entity it does not know is kept as written, never looked up");
  assertEquals(await textOf(await doc(`<w:document xmlns:w="${W}"><w:body><w:p <w:t>x</w:t></w:p></w:body></w:document>`)), "REFUSED: a part is damaged");
  // The main part named only by an outside address, with a decoy inside: no main part.
  assertEquals(await textOf(await docx(para("decoy"), { rootRels: rels([{ id: "rId1", type: "officeDocument", target: "https://evil.example/word/document.xml", external: true }]) })), "REFUSED: it names no main part");
  assertEquals(await textOf(await docx(para("x"), { rootRels: rels([{ id: "rId1", type: "officeDocument", target: "word/nothere.xml" }]) })), "REFUSED: a part it names is not in it");
  // No text; more text than a text file may hold.
  assertEquals(await textOf(await docx(`<w:p/>` + para("   "))), "REFUSED: it holds no text");
  assertEquals(await textOf(await pptx([[], []]), "pptx"), "REFUSED: it holds no text", "slide marks alone are no text");
  assertEquals(await textOf(await docx(para("y".repeat(OFFICE_TEXT_MAX_BYTES + 1)))), "REFUSED: its text is larger than 4.0 MB");
  // More slides than the most.
  const many = `<p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst>${`<p:sldId r:id="a"/>`.repeat(OFFICE_SLIDES_MAX + 1)}</p:sldIdLst></p:presentation>`;
  assertEquals(await textOf(await zip([{ name: "_rels/.rels", data: rels([{ id: "r", type: "officeDocument", target: "p.xml" }]) }, { name: "p.xml", data: many }]), "pptx"), "REFUSED: it has 501 slides, more than 500");
  // Characters XML forbids, by number, are dropped; NUL never reaches the text.
  assertEquals(await textOf(await docx(para("a&#0;b&#1;c&#xFFFE;d&#xD800;e"))), "abcde");
});

Deno.test("office in: packed bytes are fed to the unpacker in slices of at most 4 KiB, pulled one at a time, and the pulling stops within one slice of the refusal", async () => {
  const zeros = new Uint8Array(40 * 1048576), packed = await deflate(zeros);
  const bomb = await zip([
    { name: "_rels/.rels", data: rels([{ id: "rId1", type: "officeDocument", target: "word/document.xml" }]), method: 0 },
    { name: "word/document.xml", data: zeros, packed, size: 1000 },
  ]);
  const slices: number[] = [];
  const r = await officeText(bomb, "docx", (n) => slices.push(n));
  assertEquals(r, { error: "a part is larger than it states" });
  assert(packed.length > 5 * OFFICE_SLICE_BYTES, `VALIDITY: the packed part is many slices long (${packed.length} bytes)`);
  assert(slices.length > 0 && slices.every((n) => n > 0 && n <= OFFICE_SLICE_BYTES), "no slice larger than 4 KiB: " + slices.slice(0, 5).join(","));
  // One 4 KiB slice of these zeros already unpacks past 1,000 bytes: the refusal comes after the first, and at most one
  // more was pulled ahead of it.
  assert(slices.length <= 2, `pulled ${slices.length} slices of ${Math.ceil(packed.length / OFFICE_SLICE_BYTES)}`);
  // An honest part is pulled whole, slice by slice.
  const text = te.encode(docXml(Array.from({ length: 4000 }, (_, i) => para(`line ${i} ${(i * 7919) % 104729}`)).join("")));
  const honest = await docx(Array.from({ length: 4000 }, (_, i) => para(`line ${i} ${(i * 7919) % 104729}`)).join(""));
  const got: number[] = [];
  const t = await officeText(honest, "docx", (n) => got.push(n));
  assert("text" in t && t.text.startsWith("line 0 0\nline 1 7919"), "VALIDITY: read");
  assert(got.length > 3 && got.every((n) => n <= OFFICE_SLICE_BYTES) && text.length > 4 * OFFICE_SLICE_BYTES, `${got.length} slices`);
});
