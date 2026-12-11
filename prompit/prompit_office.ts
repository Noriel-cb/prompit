// prompit_office.ts
// "Prop: Send Word and PowerPoint files": the parts of a .docx or a .pptx that PROMPIT writes itself from a Prop's
// Markdown (a request's `"file": "<a .md or .txt>", "as": "docx"` or `"pptx"`). prompit_outfiles.ts zips them with the
// folder build's zip writer (zipFiles) and sends the result as a text file goes.
//
// Safe by construction: the part list is FIXED (OFFICE_DOCX_PARTS; OFFICE_PPTX_PARTS and slides numbered from 1 with no
// gap), and nothing else is ever written. No relationship names an outside target (the string TargetMode is in no part),
// so the file holds no macro, no embedded program and nothing that fetches when it is opened. Every word of the source
// goes through xmlText: escaped, and stripped of what XML 1.0 forbids, so a source cannot close a tag or open its own. A
// web address stays plain words, never a link. The same source gives the same parts, byte for byte.
//
// Pure functions: no I/O, no imports. Nothing here may import from prompit_server.ts: the layering only points DOWN.

/** What a request may ask a Markdown file to be sent as. The media plan's Wave 2 adds "pdf": prompit_pdfwriter.ts
 *  markdownToPdf writes that one, and the parts below are only a Word file's and a deck's. */
export const OFFICE_KINDS = ["docx", "pptx", "pdf", "xlsx"] as const;
export type OfficeKind = typeof OFFICE_KINDS[number];
export const isOfficeKind = (x: unknown): x is OfficeKind => x === "docx" || x === "pptx" || x === "pdf" || x === "xlsx";
/** What a kind is called in words: "Word", "PowerPoint", "PDF" or "Excel". */
export const officeWord = (k: OfficeKind): string => k === "docx" ? "Word" : k === "pptx" ? "PowerPoint" : k === "xlsx" ? "Excel" : "PDF";
/** "a Word file", "a PDF file", "an Excel file". */
export const anOfficeFile = (k: OfficeKind): string => `${k === "xlsx" ? "an" : "a"} ${officeWord(k)} file`;
/** The media plan's Wave 3 (3A): what a file sent `as` a kind is written from: a .csv or .tsv for an Excel file, a .md or
 *  .txt for the rest. */
export const officeSourceRe = (k: OfficeKind): RegExp => k === "xlsx" ? /\.(csv|tsv)$/i : /\.(md|txt)$/i;
/** The most slides a deck may have, and the most bullets on one slide before it continues on the next. */
export const PPTX_MAX_SLIDES = 200;
export const PPTX_BULLETS_PER_SLIDE = 8;
/** The most one part may be, in bytes: the cap "Prop: Take Word and PowerPoint files in" puts on a part it reads, so no
 *  part PROMPIT writes is too large for that reader. A Word file's text is checked against it as it is written, a cell at a time:
 *  a table pads each row to its widest, and 400 KB of short rows under one wide row once ran PROMPIT out of memory. */
export const OFFICE_PART_MAX_BYTES = 16 * 1024 * 1024;
const partTooBig = () => ({ error: `it would make more than ${OFFICE_PART_MAX_BYTES / 1024 / 1024} MB in one part of the file, the most PROMPIT writes` });
/** The parts as bytes, or why not: one larger than OFFICE_PART_MAX_BYTES. */
function sized(parts: { path: string; text: string }[]): { path: string; bytes: Uint8Array }[] | { error: string } {
  const out = parts.map((p) => ({ path: p.path, bytes: enc.encode(p.text) }));
  return out.some((p) => p.bytes.length > OFFICE_PART_MAX_BYTES) ? partTooBig() : out;
}

/** A Word file's parts, in the order they are written (courier/images.ts officePartsOk holds the same list; pinned). */
export const OFFICE_DOCX_PARTS = ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/_rels/document.xml.rels", "word/styles.xml", "word/numbering.xml"] as const;
/** A PowerPoint file's parts before its slides; then ppt/slides/slideN.xml and ppt/slides/_rels/slideN.xml.rels for N from
 *  1 with no gap (courier/images.ts officePartsOk holds the same list; pinned). */
export const OFFICE_PPTX_PARTS = ["[Content_Types].xml", "_rels/.rels", "ppt/presentation.xml", "ppt/_rels/presentation.xml.rels",
  "ppt/slideMasters/slideMaster1.xml", "ppt/slideMasters/_rels/slideMaster1.xml.rels", "ppt/slideLayouts/slideLayout1.xml",
  "ppt/slideLayouts/_rels/slideLayout1.xml.rels", "ppt/theme/theme1.xml"] as const;

/** An Excel file's parts, in the order they are written (courier/images.ts officePartsOk holds the same list; pinned). One
 *  sheet; every text cell inline (no shared strings), so nothing in the file refers to anything but its own parts. */
export const OFFICE_XLSX_PARTS = ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml"] as const;
/** The most rows and columns an Excel file PROMPIT writes holds (Excel's own limits). */
export const XLSX_MAX_ROWS = 1_048_576;
export const XLSX_MAX_COLUMNS = 16_384;

/** The parts a file of `kind` with `slides` slides (a deck) has, exactly. */
export function officePartNames(kind: "docx" | "pptx" | "xlsx", slides = 0): string[] {
  if (kind === "docx") return [...OFFICE_DOCX_PARTS];
  if (kind === "xlsx") return [...OFFICE_XLSX_PARTS];
  const out: string[] = [...OFFICE_PPTX_PARTS];
  for (let i = 1; i <= slides; i++) out.push(`ppt/slides/slide${i}.xml`, `ppt/slides/_rels/slide${i}.xml.rels`);
  return out;
}

/** Characters XML 1.0 forbids in text: C0 controls other than tab, line feed and carriage return; U+FFFE, U+FFFF; and a
 *  surrogate that is not one half of a pair. */
// deno-lint-ignore no-control-regex
const XML_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** A source's words as XML text or an attribute's value: the forbidden characters dropped, then & < > " escaped. */
export function xmlText(s: string): string {
  return s.replace(XML_FORBIDDEN, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const enc = new TextEncoder();
const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const PKG = "http://schemas.openxmlformats.org/package/2006/relationships";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const OOX = "application/vnd.openxmlformats-officedocument";
/** A relationships part: each target inside the package (no TargetMode, so never an outside address). */
const rels = (r: [string, string, string][]) =>
  X + `<Relationships xmlns="${PKG}">` + r.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join("") + "</Relationships>";
const types = (overrides: [string, string][]) =>
  X + `<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
  + overrides.map(([part, type]) => `<Override PartName="/${part}" ContentType="${OOX}.${type}"/>`).join("") + "</Types>";

/** The source's lines: carriage returns folded into line feeds. */
const linesOf = (src: string): string[] => src.replace(/\r\n?/g, "\n").split("\n");
/** A link in Markdown, [words](address): its words and its address, as plain text. */
const unlink = (s: string): string => s.replace(/\[([^\]\n]*)\]\(([^)\s]*)\)/g, (_m, t: string, u: string) => u ? `${t} (${u})` : t);

/* ---- Word ------------------------------------------------------------------------------------------------------------ */

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
/** One run of text, bold or italic or neither. */
const run = (t: string, pr: string) => t ? `<w:r>${pr}<w:t xml:space="preserve">${xmlText(t)}</w:t></w:r>` : "";
/** A line's words as runs: **bold** and *italic* (each opened and closed by a non-space), the rest as it is. */
function runs(line: string): string {
  const s = unlink(line);
  let out = "", at = 0;
  for (const m of s.matchAll(/\*\*(?=\S)(.+?)(?<=\S)\*\*|\*(?=[^\s*])([^*]*?[^\s*])\*/g)) {
    out += run(s.slice(at, m.index), "");
    out += m[1] !== undefined ? run(m[1], "<w:rPr><w:b/></w:rPr>") : run(m[2], "<w:rPr><w:i/></w:rPr>");
    at = m.index! + m[0].length;
  }
  return out + run(s.slice(at), "");
}
const para = (pPr: string, line: string) => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${runs(line)}</w:p>`;
/** A table row's cells: split on a "|" that is not escaped, the outer two taken off. */
const cellsOf = (line: string): string[] => line.trim().slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
const isTableLine = (line: string) => /^\s*\|.*\|\s*$/.test(line);
const isRuleRow = (cells: string[]) => cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));

/** The body of word/document.xml and how many numbered lists it holds (each counts from 1); null as soon as it passes
 *  OFFICE_PART_MAX_BYTES, counted here in UTF-16 units (sized checks the bytes after). */
function docxBody(src: string): { body: string; lists: number } | null {
  const lines = linesOf(src);
  let out = "", lists = 0, plain: string[] = [];
  const full = () => out.length > OFFICE_PART_MAX_BYTES;
  const flush = () => { if (plain.length) out += para("", plain.join(" ")); plain = []; };
  for (let i = 0; i < lines.length; i++) {
    if (full()) return null;
    const l = lines[i];
    if (!l.trim()) { flush(); continue; }
    const h = /^(#{1,3})[ \t]+(.*)$/.exec(l);
    if (h) { flush(); out += para(`<w:pStyle w:val="Heading${h[1].length}"/>`, h[2].trim()); continue; }
    const b = /^[ \t]*[-*][ \t]+(.*)$/.exec(l);
    if (b) { flush(); out += para(`<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>`, b[1]); continue; }
    if (/^[ \t]*\d{1,9}\.[ \t]+/.test(l)) {
      flush();
      lists++;
      while (i < lines.length && /^[ \t]*\d{1,9}\.[ \t]+/.test(lines[i])) {
        out += para(`<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${lists + 1}"/></w:numPr>`, lines[i].replace(/^[ \t]*\d{1,9}\.[ \t]+/, ""));
        if (full()) return null;
        i++;
      }
      i--;
      continue;
    }
    if (isTableLine(l)) {
      flush();
      const rows: string[][] = [];
      while (i < lines.length && isTableLine(lines[i])) { const c = cellsOf(lines[i]); if (!isRuleRow(c)) rows.push(c); i++; }
      i--;
      if (!rows.length) continue;
      // Each row is padded to the widest, so the table is written a cell at a time and stopped at the cap. (A spread of
      // every row into Math.max overflowed the stack past about 125,000 rows.)
      let cols = 0;
      for (const r of rows) if (r.length > cols) cols = r.length;
      out += `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>`;
      for (let k = 0; k < cols; k++) { out += '<w:gridCol w:w="2400"/>'; if (full()) return null; }
      out += "</w:tblGrid>";
      for (const r of rows) {
        out += "<w:tr>";
        for (let k = 0; k < cols; k++) {
          out += `<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/></w:tcPr>${para("", r[k] ?? "")}</w:tc>`;
          if (full()) return null;
        }
        out += "</w:tr>";
      }
      out += "</w:tbl>";
      continue;
    }
    plain.push(l.trim());
  }
  flush();
  return full() ? null : { body: out, lists };
}

const border = (n: string) => `<w:${n} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`;
const DOCX_STYLES = X + `<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>`
  + `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>`
  + [1, 2, 3].map((n) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${[32, 26, 24][n - 1]}"/></w:rPr></w:style>`).join("")
  + `<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:ind w:left="720"/><w:contextualSpacing/></w:pPr></w:style>`
  + `<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>`
  + `<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:tblPr><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(border).join("")}</w:tblBorders></w:tblPr></w:style></w:styles>`;
const lvl = (fmt: string, text: string) => `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>`;
/** Bullets are list 1; each numbered list is one more, all of one kind, each starting at 1. */
const docxNumbering = (lists: number) => X + `<w:numbering xmlns:w="${W}">`
  + `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/>${lvl("bullet", "•")}</w:abstractNum>`
  + `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="singleLevel"/>${lvl("decimal", "%1.")}</w:abstractNum>`
  + `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`
  + Array.from({ length: lists }, (_, k) => `<w:num w:numId="${k + 2}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`).join("")
  + "</w:numbering>";

/** A Word file's parts from Markdown: # ## ### headings, paragraphs, **bold**, *italic*, - or * bullets, 1. numbered items,
 *  pipe tables. Anything else stays as its plain words; a link as its words and its address. */
export function docxParts(src: string): { path: string; bytes: Uint8Array }[] | { error: string } {
  if (!src.replace(XML_FORBIDDEN, "").trim()) return { error: "it holds no words to write" };
  const b = docxBody(src);
  if (!b) return partTooBig();
  const { body, lists } = b;
  const doc = X + `<w:document xmlns:w="${W}"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const parts: Record<typeof OFFICE_DOCX_PARTS[number], string> = {
    "[Content_Types].xml": types([["word/document.xml", "wordprocessingml.document.main+xml"], ["word/styles.xml", "wordprocessingml.styles+xml"], ["word/numbering.xml", "wordprocessingml.numbering+xml"]]),
    "_rels/.rels": rels([["rId1", "officeDocument", "word/document.xml"]]),
    "word/document.xml": doc,
    "word/_rels/document.xml.rels": rels([["rId1", "styles", "styles.xml"], ["rId2", "numbering", "numbering.xml"]]),
    "word/styles.xml": DOCX_STYLES,
    "word/numbering.xml": docxNumbering(lists),
  };
  return sized(OFFICE_DOCX_PARTS.map((p) => ({ path: p, text: parts[p] })));
}

/* ---- PowerPoint ------------------------------------------------------------------------------------------------------ */

const A = "http://schemas.openxmlformats.org/drawingml/2006/main", P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NS = `xmlns:a="${A}" xmlns:r="${REL}" xmlns:p="${P}"`;
const GRP = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`;
const box = (id: number, name: string, ph: string, xfrm: string, body: string) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph ${ph}/></p:nvPr></p:nvSpPr><p:spPr>${xfrm}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>${body}</p:txBody></p:sp>`;
const TITLE_X = `<a:xfrm><a:off x="838200" y="365125"/><a:ext cx="10515600" cy="1325563"/></a:xfrm>`;
const BODY_X = `<a:xfrm><a:off x="838200" y="1825625"/><a:ext cx="10515600" cy="4351338"/></a:xfrm>`;
const apara = (s: string) => s ? `<a:p><a:r><a:t>${xmlText(s)}</a:t></a:r></a:p>` : "<a:p/>";
const MASTER = X + `<p:sldMaster ${NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GRP}${box(2, "Title", 'type="title"', TITLE_X, apara("Title"))}${box(3, "Body", 'type="body" idx="1"', BODY_X, apara("Text"))}</p:spTree></p:cSld>`
  + `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>`
  + `<p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="4400"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr marL="228600" indent="-228600"><a:buFont typeface="Arial"/><a:buChar char="•"/><a:defRPr sz="2800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`;
const LAYOUT = X + `<p:sldLayout ${NS} type="obj" preserve="1"><p:cSld name="Title and Content"><p:spTree>${GRP}${box(2, "Title", 'type="title"', "", apara("Title"))}${box(3, "Body", 'idx="1"', "", apara("Text"))}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
const FILL = `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>`, LN = `<a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>`, EFF = `<a:effectStyle><a:effectLst/></a:effectStyle>`;
const clr = (n: string, v: string) => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
const THEME = X + `<a:theme xmlns:a="${A}" name="Plain"><a:themeElements><a:clrScheme name="Plain"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>${clr("dk2", "44546A")}${clr("lt2", "E7E6E6")}${clr("accent1", "4472C4")}${clr("accent2", "ED7D31")}${clr("accent3", "A5A5A5")}${clr("accent4", "FFC000")}${clr("accent5", "5B9BD5")}${clr("accent6", "70AD47")}${clr("hlink", "0563C1")}${clr("folHlink", "954F72")}</a:clrScheme>`
  + `<a:fontScheme name="Plain"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>`
  + `<a:fmtScheme name="Plain"><a:fillStyleLst>${FILL.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${LN.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${EFF.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${FILL.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

/** A deck's slides from Markdown: a line that starts "# " begins a slide and is its title; each line under it is a bullet,
 *  a leading "- " or "* " taken off. Lines before the first "# " go on a first slide titled `firstTitle`. More than
 *  PPTX_BULLETS_PER_SLIDE bullets continue on a next slide with the same title. */
export function deckSlides(src: string, firstTitle: string): { title: string; bullets: string[] }[] {
  const slides: { title: string; bullets: string[] }[] = [];
  let cur: { title: string; bullets: string[] } | null = null;
  for (const l of linesOf(src)) {
    const h = /^#[ \t]+(.*)$/.exec(l);
    if (h) { cur = { title: h[1].trim(), bullets: [] }; slides.push(cur); continue; }
    if (!l.trim()) continue;
    if (!cur) { cur = { title: firstTitle, bullets: [] }; slides.push(cur); }
    if (cur.bullets.length === PPTX_BULLETS_PER_SLIDE) { cur = { title: cur.title, bullets: [] }; slides.push(cur); }
    cur.bullets.push(unlink(l.trim().replace(/^[-*][ \t]+/, "")));
  }
  return slides;
}

/** A PowerPoint file's parts from Markdown (deckSlides), or why not: no slide, or more than PPTX_MAX_SLIDES. */
export function pptxParts(src: string, firstTitle: string): { path: string; bytes: Uint8Array }[] | { error: string } {
  if (!src.replace(XML_FORBIDDEN, "").trim()) return { error: "it holds no words to write" };
  const slides = deckSlides(src, firstTitle);
  if (!slides.length) return { error: "it holds no words to write" };
  if (slides.length > PPTX_MAX_SLIDES) return { error: `it makes ${slides.length} slides; a deck may have ${PPTX_MAX_SLIDES} at most` };
  const n = slides.length;
  const parts = new Map<string, string>([
    ["[Content_Types].xml", types([["ppt/presentation.xml", "presentationml.presentation.main+xml"], ["ppt/slideMasters/slideMaster1.xml", "presentationml.slideMaster+xml"], ["ppt/slideLayouts/slideLayout1.xml", "presentationml.slideLayout+xml"], ["ppt/theme/theme1.xml", "theme+xml"],
      ...slides.map((_, i) => [`ppt/slides/slide${i + 1}.xml`, "presentationml.slide+xml"] as [string, string])])],
    ["_rels/.rels", rels([["rId1", "officeDocument", "ppt/presentation.xml"]])],
    ["ppt/presentation.xml", X + `<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 3}"/>`).join("")}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`],
    ["ppt/_rels/presentation.xml.rels", rels([["rId1", "slideMaster", "slideMasters/slideMaster1.xml"], ["rId2", "theme", "theme/theme1.xml"], ...slides.map((_, i) => [`rId${i + 3}`, "slide", `slides/slide${i + 1}.xml`] as [string, string, string])])],
    ["ppt/slideMasters/slideMaster1.xml", MASTER],
    ["ppt/slideMasters/_rels/slideMaster1.xml.rels", rels([["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"], ["rId2", "theme", "../theme/theme1.xml"]])],
    ["ppt/slideLayouts/slideLayout1.xml", LAYOUT],
    ["ppt/slideLayouts/_rels/slideLayout1.xml.rels", rels([["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]])],
    ["ppt/theme/theme1.xml", THEME],
  ]);
  slides.forEach((s, i) => {
    parts.set(`ppt/slides/slide${i + 1}.xml`, X + `<p:sld ${NS}><p:cSld><p:spTree>${GRP}${box(2, "Title", 'type="title"', "", apara(s.title))}${box(3, "Body", 'idx="1"', "", s.bullets.length ? s.bullets.map(apara).join("") : "<a:p/>")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`);
    parts.set(`ppt/slides/_rels/slide${i + 1}.xml.rels`, rels([["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"]]));
  });
  return sized(officePartNames("pptx", n).map((p) => ({ path: p, text: parts.get(p)! })));
}

/* ---- Excel (the media plan's Wave 3, 3A) ---------------------------------------------------------------------------- */

const SS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
/** A CSV's (or with `tab`, a TSV's) rows, RFC 4180: quotes, "" inside them, CRLF, LF or CR, a BOM taken off. A quote that
 *  never closes takes the rest as its field, as a spreadsheet would. An empty line inside stays an empty row; empty lines
 *  at the end are dropped. Null when it passes the caps. */
export function delimitedRows(src: string, tab: boolean): string[][] | null {
  const d = tab ? "\t" : ",";
  const rows: string[][] = [];
  // Empty lines are counted, and become rows only when a line with words follows them.
  let row: string[] = [], f = "", q = false, blanks = 0, i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  const end = (): boolean => {
    row.push(f); f = "";
    if (row.every((v) => v === "")) blanks++;
    else {
      if (rows.length + blanks + 1 > XLSX_MAX_ROWS) return false;
      for (; blanks > 0; blanks--) rows.push([""]);
      rows.push(row);
    }
    row = [];
    return true;
  };
  for (; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"') { if (src[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
      continue;
    }
    if (c === '"' && f === "") { q = true; continue; }
    if (c === d) { row.push(f); f = ""; if (row.length >= XLSX_MAX_COLUMNS) return null; continue; }
    if (c === "\r" || c === "\n") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      if (!end()) return null;
      continue;
    }
    f += c;
  }
  if ((f !== "" || row.length || q) && !end()) return null;
  return rows;
}
/** A column's letters from its number from 0: A, B, …, Z, AA. */
const colName = (n: number): string => { let s = ""; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };
/** A cell that is a plain number (no leading zero but "0", at most 15 digits, so a code such as 007 or a long ID stays
 *  text as it was written), or null. */
function plainNumber(s: string): string | null {
  if (!/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d{1,3})?$/.test(s) || s.replace(/[^0-9]/g, "").length > 15) return null;
  const n = Number(s);
  return Number.isFinite(n) && !(n === 0 && s.startsWith("-")) ? s : null;   // "-0" stays text, as written
}
/** A sheet's name from the file's: what Excel allows (31 characters, none of []:*?/\), or "Sheet1". */
export const sheetNameOf = (title: string): string => title.replace(/[\[\]:*?/\\]/g, " ").replace(XML_FORBIDDEN, "").trim().replace(/^'+|'+$/g, "").slice(0, 31).trim() || "Sheet1";

/** An Excel file's parts from a CSV or TSV: one sheet, a plain number as a number, every other cell as text. A text cell
 *  that starts as a formula would (=, +, -, @, or a tab or carriage return) is marked text by its style (quotePrefix), so
 *  Excel never reads it as a formula when it is edited; nothing in the file is a formula. */
export function xlsxParts(src: string, tab: boolean, title: string): { path: string; bytes: Uint8Array }[] | { error: string } {
  if (!src.replace(XML_FORBIDDEN, "").trim()) return { error: "it holds no words to write" };
  const rows = delimitedRows(src, tab);
  if (!rows) return { error: `it has more than ${XLSX_MAX_ROWS.toLocaleString("en-US")} rows or ${XLSX_MAX_COLUMNS.toLocaleString("en-US")} columns, the most an Excel sheet holds` };
  let sheet = "", cols = 0;
  for (let r = 0; r < rows.length; r++) {
    let line = `<row r="${r + 1}">`;
    for (let c = 0; c < rows[r].length; c++) {
      const v = rows[r][c];
      if (v === "") continue;
      if (c + 1 > cols) cols = c + 1;
      const ref = `${colName(c)}${r + 1}`, n = plainNumber(v);
      line += n !== null ? `<c r="${ref}"><v>${n}</v></c>`
        : `<c r="${ref}" t="inlineStr"${/^[=+\-@\t\r]/.test(v) ? ' s="1"' : ""}><is><t xml:space="preserve">${xmlText(v)}</t></is></c>`;
    }
    sheet += line + "</row>";
    if (sheet.length > OFFICE_PART_MAX_BYTES) return partTooBig();
  }
  const dim = rows.length && cols ? `A1:${colName(cols - 1)}${rows.length}` : "A1";
  return sized([
    { path: "[Content_Types].xml", text: types([["xl/workbook.xml", "spreadsheetml.sheet.main+xml"], ["xl/styles.xml", "spreadsheetml.styles+xml"], ["xl/worksheets/sheet1.xml", "spreadsheetml.worksheet+xml"]]) },
    { path: "_rels/.rels", text: rels([["rId1", "officeDocument", "xl/workbook.xml"]]) },
    { path: "xl/workbook.xml", text: X + `<workbook xmlns="${SS}" xmlns:r="${REL}"><sheets><sheet name="${xmlText(sheetNameOf(title))}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { path: "xl/_rels/workbook.xml.rels", text: rels([["rId1", "worksheet", "worksheets/sheet1.xml"], ["rId2", "styles", "styles.xml"]]) },
    { path: "xl/styles.xml", text: X + `<styleSheet xmlns="${SS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1" applyAlignment="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>` },
    { path: "xl/worksheets/sheet1.xml", text: X + `<worksheet xmlns="${SS}" xmlns:r="${REL}"><dimension ref="${dim}"/><sheetData>${sheet}</sheetData></worksheet>` },
  ]);
}
