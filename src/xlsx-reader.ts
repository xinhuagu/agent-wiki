/**
 * Reads the cells of an .xlsx workbook as CSV text, one block per worksheet.
 *
 * This replaces the `xlsx` (SheetJS) package. Its last release on npm, 0.18.5, has two
 * advisories on the reading path (prototype pollution, ReDoS) and no fixed release there.
 * An .xlsx file is a zip of XML parts, and extraction needs only the cell values, so this
 * reads them directly. The XML is scanned once, tag by tag, so time grows with the size of
 * the file whatever it contains.
 *
 * What it reads: shared and inline strings (rich-text runs joined, phonetic hints left out),
 * numbers, booleans, errors, and the value each formula had when the file was last saved.
 * A formula that was never calculated (written by a tool, never opened in a spreadsheet
 * program) shows as its formula text, `=SUM(A1:A3)`.
 *
 * Numbers are written the way their number format shows them for the common formats:
 * decimals, thousands separators, percent, currency and other literal text, text between
 * digits (ZIP codes, phone numbers), scientific. They are rounded as Excel rounds them.
 * Dates and times are written as ISO 8601 (2024-03-15, 2024-03-15 14:30, 14:30:05) rather
 * than in the file's display format, so that 03/04/24 cannot be read two ways.
 *
 * Rows without values are left out. Each row has a field for every column from the
 * leftmost to the rightmost column with a value, so the columns line up.
 *
 * Not read: .xls and .xlsb (different formats), styles, comments, charts, merged-cell fill.
 */

import AdmZip from "adm-zip";
import { posix } from "node:path";

export interface XlsxSheet {
  name: string;
  csv: string;
}

export interface XlsxWorkbook {
  /** Every sheet in workbook order, chart sheets included. */
  sheetNames: string[];
  /** The worksheets read, in workbook order. */
  sheets: XlsxSheet[];
}

export interface XlsxReadOptions {
  /** Read only the sheet with this name. */
  sheet?: string;
  /** Refuse any part that would inflate past this many bytes. Default 256 MiB. */
  maxPartBytes?: number;
  /**
   * Refuse a workbook whose CSV text, all sheets together, would pass this many characters.
   * Default 256 Mi. A few bytes of XML can stand for far more text: cells at A and ZZZ pad
   * their row with 18,000 commas, and a long shared string can repeat in every cell.
   */
  maxOutputChars?: number;
}

const DEFAULT_MAX_PART_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_CHARS = 256 * 1024 * 1024;

/** Characters of CSV text written so far, against the limit. */
interface OutputBudget {
  used: number;
  limit: number;
}

// ── XML ──────────────────────────────────────────────────────────

interface Tag {
  /** Local name: <x:row> is "row". */
  name: string;
  close: boolean;
  selfClose: boolean;
  attrs: string;
  /** Offsets of the tag in the document. */
  start: number;
  end: number;
}

/** [A-Za-z0-9_.-]: the characters of a name, prefix or local part. */
function isNameChar(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 46 || c === 45;
}

/** The end of the run of name characters from `i`, at most `end`. */
function nameEnd(text: string, i: number, end: number): number {
  while (i < end && isNameChar(text.charCodeAt(i))) i++;
  return i;
}

/**
 * Every element tag in `xml`, in order. A tag is a "<" with a name after it, up to the next
 * ">" outside quotes (an attribute value may hold a ">"). A "<" before that ends it: no
 * attribute value may hold one, so the text is not a tag. Scanned by index, each character
 * once: a pattern that can split a run of letters between tag name and attributes tries
 * every split when no ">" follows, which a crafted part makes take minutes. Comments,
 * processing instructions and CDATA sections are skipped whole.
 */
function* tags(xml: string): Generator<Tag> {
  const n = xml.length;
  for (let lt = xml.indexOf("<"); lt !== -1;) {
    const close = xml.charCodeAt(lt + 1) === 47; // "/"
    let start = close ? lt + 2 : lt + 1;
    let end = nameEnd(xml, start, n);
    if (end === start) {
      // A comment, processing instruction or CDATA section is skipped whole: what it holds is
      // not markup, and a commented-out cell must not be read.
      const closer = xml.startsWith("<!--", lt) ? "-->" : xml.startsWith("<![CDATA[", lt) ? "]]>" : xml.startsWith("<?", lt) ? "?>" : null;
      if (closer) {
        const stop = xml.indexOf(closer, lt + 2);
        if (stop === -1) return;
        lt = xml.indexOf("<", stop + closer.length);
      } else {
        lt = xml.indexOf("<", lt + 1);
      }
      continue;
    }
    // <x:row>: the local name follows the prefix.
    if (xml.charCodeAt(end) === 58 /* ":" */) {
      const localEnd = nameEnd(xml, end + 1, n);
      if (localEnd > end + 1) {
        start = end + 1;
        end = localEnd;
      }
    }
    let p = end;
    let quote = 0;
    for (; p < n; p++) {
      const c = xml.charCodeAt(p);
      if (c === 60) break; // "<"
      if (quote !== 0) {
        if (c === quote) quote = 0;
      } else if (c === 34 || c === 39) {
        quote = c;
      } else if (c === 62) {
        break; // ">"
      }
    }
    if (p === n) return;
    if (xml.charCodeAt(p) === 60) {
      lt = p;
      continue;
    }
    const selfClose = p > end && xml.charCodeAt(p - 1) === 47;
    yield {
      name: xml.slice(start, end),
      close,
      selfClose,
      attrs: xml.slice(end, selfClose ? p - 1 : p),
      start: lt,
      end: p + 1,
    };
    lt = xml.indexOf("<", p + 1);
  }
}

/** An element's attributes, keyed by local name (r:id is "id"). Scanned by index, like tags. */
function attributes(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (!isNameChar(c) && c !== 58) {
      i++;
      continue;
    }
    // A name (with ":" in it), "=", then a quoted value.
    let end = i;
    while (end < n && (isNameChar(text.charCodeAt(end)) || text.charCodeAt(end) === 58)) end++;
    const name = text.slice(i, end);
    let j = end;
    while (j < n && /\s/.test(text[j]!)) j++;
    if (text[j] !== "=") {
      i = end;
      continue;
    }
    j++;
    while (j < n && /\s/.test(text[j]!)) j++;
    const quote = text[j];
    const close = quote === '"' || quote === "'" ? text.indexOf(quote, j + 1) : -1;
    if (close === -1) {
      i = j;
      continue;
    }
    out.set(name.slice(name.lastIndexOf(":") + 1), decodeXml(text.slice(j + 1, close)));
    i = close + 1;
  }
  return out;
}

const XML_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decodeXml(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|lt|gt|amp|quot|apos);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return XML_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/**
 * The character data of an element's content, `raw` being the text between its tags:
 * entities decoded, CDATA sections as written, comments and processing instructions left
 * out. One pass: each search starts where the last one ended.
 */
function charData(raw: string): string {
  if (!raw.includes("<")) return decodeXml(raw);
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const lt = raw.indexOf("<", i);
    if (lt === -1) {
      out += decodeXml(raw.slice(i));
      break;
    }
    out += decodeXml(raw.slice(i, lt));
    const cdata = raw.startsWith("<![CDATA[", lt);
    const closer = cdata ? "]]>" : raw.startsWith("<!--", lt) ? "-->" : raw.startsWith("<?", lt) ? "?>" : null;
    if (!closer) {
      out += "<"; // a stray "<" in malformed text is kept as text
      i = lt + 1;
      continue;
    }
    const end = raw.indexOf(closer, lt + 2);
    const stop = end === -1 ? raw.length : end;
    if (cdata) out += raw.slice(lt + 9, stop);
    i = end === -1 ? raw.length : end + closer.length;
  }
  return out;
}

/** Characters XML cannot carry, which Excel writes as _xHHHH_. */
function decodeExcelEscapes(text: string): string {
  return text.replace(/_x([0-9a-f]{4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** Cell text as Excel stores it: XML character data, with _xHHHH_ escapes. */
function decodeCellText(raw: string): string {
  return decodeExcelEscapes(charData(raw));
}

// ── Package parts ────────────────────────────────────────────────

/**
 * The text of an XML part. Parts may be UTF-8 or UTF-16 (Open Packaging Conventions): a byte
 * order mark says which, and so does "<?" written two bytes a character. Excel writes UTF-8.
 */
function xmlText(bytes: Buffer): string {
  const [a, b, c, d] = bytes;
  if ((a === 0xff && b === 0xfe) || (a === 0x3c && b === 0x00 && c === 0x3f && d === 0x00)) {
    return new TextDecoder("utf-16le").decode(bytes);
  }
  if ((a === 0xfe && b === 0xff) || (a === 0x00 && b === 0x3c && c === 0x00 && d === 0x3f)) {
    return new TextDecoder("utf-16be").decode(bytes);
  }
  return new TextDecoder("utf-8").decode(bytes); // a UTF-8 byte order mark is dropped
}


interface Relationship {
  type: string;
  target: string;
}

/** The relationships of a part, with targets resolved to part names. */
function relationships(xml: string | null, partName: string): Map<string, Relationship> {
  const out = new Map<string, Relationship>();
  if (!xml) return out;
  const dir = posix.dirname(partName);
  for (const tag of tags(xml)) {
    if (tag.close || tag.name !== "Relationship") continue;
    const a = attributes(tag.attrs);
    const id = a.get("Id");
    const target = a.get("Target");
    if (!id || !target || a.get("TargetMode") === "External") continue;
    const resolved = target.startsWith("/") ? target.slice(1) : posix.normalize(posix.join(dir, target));
    out.set(id, { type: a.get("Type") ?? "", target: resolved });
  }
  return out;
}

function relsPartFor(partName: string): string {
  return posix.join(posix.dirname(partName), "_rels", `${posix.basename(partName)}.rels`);
}

function firstOfType(rels: Map<string, Relationship>, suffix: string): string | undefined {
  for (const r of rels.values()) if (r.type.endsWith(suffix)) return r.target;
  return undefined;
}

// ── Number formats ───────────────────────────────────────────────

/** Built-in formats by id. Dates are written as ISO whatever the code, so 14 and 22 need only be dates. */
const BUILTIN_FORMATS: Record<number, string> = {
  0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00",
  5: '"$"#,##0_);("$"#,##0)', 6: '"$"#,##0_);[Red]("$"#,##0)',
  7: '"$"#,##0.00_);("$"#,##0.00)', 8: '"$"#,##0.00_);[Red]("$"#,##0.00)',
  9: "0%", 10: "0.00%", 11: "0.00E+00", 12: "# ?/?", 13: "# ??/??",
  14: "yyyy-mm-dd", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy",
  18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "yyyy-mm-dd h:mm",
  37: "#,##0_);(#,##0)", 38: "#,##0_);[Red](#,##0)", 39: "#,##0.00_);(#,##0.00)", 40: "#,##0.00_);[Red](#,##0.00)",
  45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss.0", 48: "##0.0E+0", 49: "@",
};

/** Built-in ids that are dates in East Asian locales, where the code itself depends on the locale. */
const isLocaleDateId = (id: number) => (id >= 27 && id <= 36) || (id >= 50 && id <= 58);

interface FormatChar {
  ch: string;
  /** Shown as written: quoted text, escaped characters, currency symbols. */
  literal: boolean;
}

/** Split a format code into sections at the semicolons that are not quoted or escaped. */
function formatSections(code: string): string[] {
  const out: string[] = [];
  let current = "";
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === '"') {
      const end = code.indexOf('"', i + 1);
      const stop = end === -1 ? code.length : end + 1;
      current += code.slice(i, stop);
      i = stop - 1;
    } else if (ch === "\\" && i + 1 < code.length) {
      current += code.slice(i, i + 2);
      i++;
    } else if (ch === ";") {
      out.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

/** The characters of one section, each marked literal or not. Padding (_x), fill (*x), colours,
 *  conditions and locale tags are dropped; [$€-407] becomes the literal €. */
function formatChars(section: string): FormatChar[] {
  const out: FormatChar[] = [];
  const push = (text: string, literal: boolean) => { for (const ch of text) out.push({ ch, literal }); };
  for (let i = 0; i < section.length; i++) {
    const ch = section[i]!;
    if (ch === '"') {
      const end = section.indexOf('"', i + 1);
      const stop = end === -1 ? section.length : end;
      push(section.slice(i + 1, stop), true);
      i = stop;
    } else if (ch === "\\") {
      push(section[i + 1] ?? "", true);
      i++;
    } else if (ch === "_" || ch === "*") {
      i++; // the next character only sets a width
    } else if (ch === "[") {
      const end = section.indexOf("]", i + 1);
      const stop = end === -1 ? section.length : end;
      const inner = section.slice(i + 1, stop);
      if (inner.startsWith("$")) push(inner.slice(1).split("-")[0]!, true);
      else if (/^(h+|m+|s+)$/i.test(inner)) push(`[${inner}]`, false); // elapsed time
      i = stop;
    } else {
      push(ch, false);
    }
  }
  return out;
}

const codeOf = (chars: FormatChar[]) => chars.filter((c) => !c.literal).map((c) => c.ch).join("");

function isDateCode(code: string): boolean {
  return !/general/i.test(code) && /[ymdhs]|am\/pm|a\/p/i.test(code.replace(/E[+-]/gi, ""));
}

/** Whether a number format shows its value as a date or time. */
export function isDateFormat(format: string): boolean {
  return isDateCode(codeOf(formatChars(formatSections(format)[0] ?? "")));
}

/** A number as Excel's General format shows it, without its width limit. */
function generalNumber(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1e21) return String(value);
  return String(Number(value.toPrecision(15))).replace(/e([+-])(\d)$/, "e$10$2").replace("e", "E");
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** A serial date-time as ISO 8601: date, date and time, or time alone. */
function formatDate(serial: number, code: string, date1904: boolean): string {
  const elapsed = /\[(h+|m+|s+)\]/i.test(code);
  const hasTime = elapsed || /[hs]|am\/pm|a\/p/i.test(code);
  const hasDate = !elapsed && (/[yd]/i.test(code) || (/m/i.test(code) && !hasTime));
  const withSeconds = /s/i.test(code);
  // "ss.000": fractions of a second, at most three digits as in Excel. Time is counted in
  // those units, so rounding (and a carry into the next day) happens at the shown precision.
  const decimals = Math.min(/s+\]?\.(0+)/i.exec(code)?.[1]?.length ?? 0, 3);
  const scale = 10 ** decimals;
  const perDay = 86400 * scale;
  const clock = (units: number) => {
    const totalSeconds = Math.floor(units / scale);
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor(totalSeconds / 60) % 60;
    const fraction = decimals > 0 ? `.${String(units % scale).padStart(decimals, "0")}` : "";
    return `${pad2(h)}:${pad2(m)}${withSeconds ? `:${pad2(totalSeconds % 60)}${fraction}` : ""}`;
  };

  if (elapsed) return `${serial < 0 ? "-" : ""}${clock(Math.round(Math.abs(serial) * perDay))}`;
  let days = Math.floor(serial);
  let units = Math.round((serial - days) * perDay);
  // Rounding the shown time can reach midnight; a date shown alone keeps the day it is on.
  if (units >= perDay) { units -= perDay; if (hasTime) days += 1; }
  if (!hasDate) return clock(units);

  let date: string;
  if (!date1904 && days === 60) {
    date = "1900-02-29"; // Excel counts 1900 as a leap year, and serial 60 is that day
  } else {
    // 1900 system: serial 1 is 1900-01-01; serials before the false leap day are one day off.
    const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
    const d = new Date(base + (!date1904 && days < 60 ? days + 1 : days) * 86_400_000);
    date = `${String(d.getUTCFullYear()).padStart(4, "0")}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }
  return hasTime ? `${date} ${clock(units)}` : date;
}

const isDigitSlot = (c: FormatChar | undefined) => !!c && !c.literal && /[0#?]/.test(c.ch);

/**
 * The digits Excel keeps of a value: 15 significant ones. Returned as a digit string and
 * the power of ten of its first digit, so 1.005 is "100500000000000" and 0.
 */
function significantDigits(magnitude: number): { digits: string; exp: number } {
  const [mantissa = "0", exp = "0"] = magnitude.toExponential(14).split("e");
  return { digits: mantissa.replace(".", ""), exp: Number(exp) };
}

/** The first `keep` digits of `digits`, rounded half up on the next one: "1005", 3 → "101".
 *  A carry makes it one longer: "9995", 3 → "1000". */
function roundDigits(digits: string, keep: number): string {
  if (keep >= digits.length) return digits.padEnd(keep, "0");
  const head = digits.slice(0, keep).split("");
  if (digits.charCodeAt(keep) < 53 /* "5" */) return head.join("");
  let i = head.length - 1;
  while (i >= 0 && head[i] === "9") head[i--] = "0";
  if (i < 0) return `1${head.join("")}`;
  head[i] = String(Number(head[i]) + 1);
  return head.join("");
}

/**
 * `magnitude` (not negative) with `decimals` decimals, as Excel shows it: rounded half away
 * from zero from its 15-digit decimal value. toFixed rounds the binary value instead, and
 * 1.005, which is 1.00499999999999989... in binary, would show as 1.00 where Excel shows 1.01.
 */
function excelFixed(magnitude: number, decimals: number): string {
  const { digits, exp } = significantDigits(magnitude);
  // The digits with the decimal point after the first `point` of them.
  const all = exp >= 0 ? digits.padEnd(exp + 1, "0") : "0".repeat(-exp) + digits;
  const point = exp >= 0 ? exp + 1 : 1;
  const rounded = roundDigits(all, point + decimals);
  const intPart = rounded.slice(0, rounded.length - decimals).replace(/^0+(?=\d)/, "");
  return decimals > 0 ? `${intPart}.${rounded.slice(rounded.length - decimals)}` : intPart;
}

/** `magnitude` (not negative) in scientific form with `decimals` decimals, rounded as
 *  excelFixed rounds: 1.005 → "1.01" and 0. `intSlots` is the number of digit slots
 *  before the mantissa's decimal point. */
function excelExponential(magnitude: number, decimals: number, intSlots = 1): { mantissa: string; exp: number } {
  if (magnitude === 0) return { mantissa: decimals > 0 ? `0.${"0".repeat(decimals)}` : "0", exp: 0 };
  const { digits, exp: first } = significantDigits(magnitude);
  // With n integer slots (##0.0E+0 has 3) the exponent is a multiple of n, and the mantissa
  // has 1 to n integer digits: 12345 is 12.3E+3.
  const n = Math.max(1, intSlots);
  const place = (power: number) => {
    const e = Math.floor(power / n) * n;
    return { e, intDigits: power - e + 1 };
  };
  let { e, intDigits } = place(first);
  let rounded = roundDigits(digits, intDigits + decimals);
  if (rounded.length > intDigits + decimals) {
    // 999.96 → 1000.0: the first digit moved up a power of ten.
    ({ e, intDigits } = place(first + 1));
    rounded = rounded.slice(0, intDigits + decimals);
  }
  const int = rounded.slice(0, intDigits);
  return { mantissa: decimals > 0 ? `${int}.${rounded.slice(intDigits)}` : int, exp: e };
}

/**
 * Digits put in their slots, with the text between the slots shown as written: 123456789 in
 * 00000-0000 is 12345-6789. Integer digits fill the slots from the right, and any left over
 * go in the leftmost slot, as Excel does: 12345678901 in (000) 000-0000 is (1234) 567-8901.
 * Decimals fill from the left. A slot with no digit shows 0 for "0", a space for "?" and
 * nothing for "#". A comma between slots is not shown here.
 */
function fillSlots(slots: FormatChar[], intDigits: string, fracDigits: string): string {
  const dot = slots.findIndex((c) => !c.literal && c.ch === ".");
  const intSlots = dot >= 0 ? slots.slice(0, dot) : slots;
  const fracSlots = dot >= 0 ? slots.slice(dot + 1) : [];
  const empty = (c: FormatChar) => (c.ch === "0" ? "0" : c.ch === "?" ? " " : "");
  const shown = (c: FormatChar) => c.literal || c.ch !== ",";
  const leftmost = intSlots.findIndex(isDigitSlot);
  let left = intDigits.length;
  const intOut: string[] = [];
  for (let k = intSlots.length - 1; k >= 0; k--) {
    const c = intSlots[k]!;
    if (isDigitSlot(c)) {
      const take = left === 0 ? 0 : k === leftmost ? left : 1;
      intOut.push(take > 0 ? intDigits.slice(left - take, left) : empty(c));
      left -= take;
    } else if (shown(c)) {
      intOut.push(c.ch);
    }
  }
  let fracOut = "";
  let next = 0;
  for (const c of fracSlots) {
    if (isDigitSlot(c)) fracOut += next < fracDigits.length ? fracDigits[next++] : empty(c);
    else if (shown(c)) fracOut += c.ch;
  }
  // With no integer slot (.0" "0) the integer digits still show, before the point.
  const intText = leftmost === -1 ? intDigits + intOut.reverse().join("") : intOut.reverse().join("");
  return fracOut ? `${intText}.${fracOut}` : intText;
}

/** Digits with a comma between each group of three from the right, in one pass: "1234567" → "1,234,567". */
function groupThousands(digits: string): string {
  let out = "";
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ",";
    out += digits[i];
  }
  return out;
}

/** Show `value` with the number format `format`. Formats not modelled here fall back to General. */
export function formatCellNumber(value: number, format: string, date1904 = false): string {
  if (!Number.isFinite(value)) return String(value);
  if (!format || /^general$/i.test(format.trim())) return generalNumber(value);
  // Excel keeps a format code to 255 characters. A longer one is not from Excel, and the work
  // below grows with the format's length, so it shows as General.
  if (format.length > 255) return generalNumber(value);
  const sections = formatSections(format);
  if (sections.some((s) => /\[[<>=]/.test(s))) return generalNumber(value); // conditional sections

  // A negative value in a format with a negative section shows its magnitude there: (1,234).
  const ownSign = value < 0 && sections.length >= 2;
  const section = ownSign ? sections[1]! : value === 0 && sections.length >= 3 ? sections[2]! : sections[0]!;
  const v = ownSign ? -value : value;
  const chars = formatChars(section);
  const code = codeOf(chars);
  if (chars.length === 0) return ""; // an empty section hides the value
  if (/general/i.test(code)) {
    return chars.map((c) => c.ch).join("").replace(/general/i, generalNumber(v));
  }
  if (isDateCode(code)) return formatDate(value, code, date1904);
  if (!/[0#?]/.test(code) && !code.includes("@")) return chars.map((c) => c.ch).join(""); // text only: "zero"
  if (code.includes("/") || code.includes("@") || Math.abs(v) >= 1e21) {
    return generalNumber(value); // fractions and text formats
  }

  // The number starts at its first digit slot, or at a decimal point just before it (.00).
  const firstSlot = chars.findIndex(isDigitSlot);
  const first = firstSlot > 0 && !chars[firstSlot - 1]!.literal && chars[firstSlot - 1]!.ch === "." ? firstSlot - 1 : firstSlot;
  let last = chars.length - 1;
  while (!isDigitSlot(chars[last])) last--;
  const exponent = chars.findIndex((c, i) => i > first && !c.literal && /^e$/i.test(c.ch) && /^[+-]$/.test(chars[i + 1]?.ch ?? ""));

  let scale = 1;
  for (const c of chars) if (!c.literal && c.ch === "%") scale *= 100;
  // Commas straight after the last digit slot divide by a thousand each: #,##0, shows thousands.
  let after = last + 1;
  while (chars[after] && !chars[after]!.literal && chars[after]!.ch === ",") { scale /= 1000; after++; }

  const digits = codeOf(chars.slice(first, exponent >= 0 ? exponent : last + 1));
  const [intCode = "", fracCode = ""] = digits.split(".");
  // So do commas ending the integer part, before the decimal point: #,##0,.0 shows thousands.
  if (digits.includes(".")) for (let n = /,+$/.exec(intCode)?.[0].length ?? 0; n > 0; n--) scale /= 1000;
  const maxDecimals = (fracCode.match(/[0#?]/g) ?? []).length;
  const minDecimals = (fracCode.match(/0/g) ?? []).length;
  const minInt = (intCode.match(/0/g) ?? []).length;
  const magnitude = Math.abs(v * scale);

  if (!Number.isFinite(magnitude)) return generalNumber(value);

  let body: string;
  if (exponent >= 0) {
    const intSlots = (intCode.match(/[0#?]/g) ?? []).length;
    const { mantissa, exp: e } = excelExponential(magnitude, maxDecimals, intSlots);
    const expWidth = codeOf(chars.slice(exponent + 2)).match(/^[0#?]+/)?.[0].length ?? 1;
    const sign = e < 0 ? "-" : chars[exponent + 1]!.ch === "+" ? "+" : "";
    body = `${mantissa}E${sign}${String(Math.abs(e)).padStart(expWidth, "0")}`;
  } else {
    let [intPart = "", fracPart = ""] = excelFixed(magnitude, maxDecimals).split(".");
    // Optional decimal slots (# and ?) drop trailing zeros; required ones (0) keep them.
    while (fracPart.length > minDecimals && fracPart.endsWith("0")) fracPart = fracPart.slice(0, -1);
    const slots = chars.slice(first, last + 1);
    if (slots.some((c) => !isDigitSlot(c) && (c.literal || (c.ch !== "." && c.ch !== ",")))) {
      // Text between the digit slots, as in 00000-0000 or (000) 000-0000.
      body = fillSlots(slots, intPart === "0" ? "" : intPart, fracPart);
    } else {
      if (minInt === 0 && intPart === "0") intPart = "";
      intPart = intPart.padStart(minInt, "0");
      if (/[0#?],+[0#?]/.test(intCode)) intPart = groupThousands(intPart);
      body = fracPart ? `${intPart}.${fracPart}` : intPart;
    }
  }

  const text = (from: number, to: number) => chars.slice(from, to).map((c) => c.ch).join("");
  const prefix = text(0, first);
  const suffix = text(after, chars.length);
  const minus = value < 0 && !ownSign && /[1-9]/.test(body) ? "-" : "";
  return `${minus}${prefix}${body}${suffix}`;
}

// ── Workbook parts ───────────────────────────────────────────────

/** The number format of each cell style, by style index. */
function readStyles(xml: string | null): string[] {
  if (!xml) return [];
  const custom = new Map<number, string>();
  const formats: string[] = [];
  let inCellXfs = false;
  for (const tag of tags(xml)) {
    if (tag.name === "cellXfs") {
      inCellXfs = !tag.close && !tag.selfClose;
    } else if (tag.name === "numFmt" && !tag.close) {
      const a = attributes(tag.attrs);
      const id = Number(a.get("numFmtId"));
      if (Number.isInteger(id)) custom.set(id, a.get("formatCode") ?? "General");
    } else if (tag.name === "xf" && inCellXfs && !tag.close) {
      const id = Number(attributes(tag.attrs).get("numFmtId") ?? 0);
      formats.push(custom.get(id) ?? BUILTIN_FORMATS[id] ?? (isLocaleDateId(id) ? "yyyy-mm-dd" : "General"));
    }
  }
  return formats;
}

/** The text of each string item (<si>): every <t>, phonetic runs (<rPh>) left out. */
function readSharedStrings(xml: string | null): string[] {
  if (!xml) return [];
  const out: string[] = [];
  let current: string | null = null;
  let phonetic = false;
  let textFrom = -1;
  for (const tag of tags(xml)) {
    if (tag.name === "si") {
      if (tag.selfClose) out.push("");
      else if (!tag.close) current = "";
      else if (current !== null) { out.push(decodeCellText(current)); current = null; }
    } else if (tag.name === "rPh") {
      phonetic = !tag.close && !tag.selfClose;
    } else if (tag.name === "t" && current !== null && !phonetic) {
      if (tag.close && textFrom >= 0) current += xml.slice(textFrom, tag.start);
      textFrom = !tag.close && !tag.selfClose ? tag.end : -1;
    }
  }
  return out;
}

function columnIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

const csvField = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);

interface CellState {
  col: number;
  type: string;
  style: number;
  value?: string;
  formula?: string;
  inline: string | null;
}

function readSheet(
  name: string, xml: string, strings: string[], formats: string[], date1904: boolean, budget: OutputBudget,
): string {
  const rows = new Map<number, Map<number, string>>();
  let minCol = Infinity;
  let maxCol = -1;
  let row = -1;
  let col = -1;
  let cell: CellState | null = null;
  let textFrom = -1;
  let phonetic = false;

  const finish = (c: CellState) => {
    let text: string;
    if (c.type === "inlineStr") text = decodeCellText(c.inline ?? "");
    // A string result is kept even when empty (=IF(...,"",...)); the formula shows only without one.
    else if (c.type === "str" && c.value !== undefined) text = decodeExcelEscapes(c.value);
    else if (c.value === undefined || c.value === "") text = c.formula ? `=${c.formula}` : "";
    else if (c.type === "s") text = strings[Number(c.value)] ?? "";
    else if (c.type === "b") text = c.value.trim() === "1" ? "TRUE" : "FALSE";
    else if (c.type === "str" || c.type === "e") text = decodeExcelEscapes(c.value);
    else if (c.type === "d") text = c.value.replace(/T00:00:00(\.0+)?Z?$/, "").replace(/(\.0+)?Z$/, "").replace("T", " ");
    else {
      const n = Number(c.value);
      text = Number.isNaN(n) || c.value.trim() === ""
        ? c.value
        : formatCellNumber(n, formats[c.style] ?? "General", date1904);
    }
    if (text === "") return;
    let cells = rows.get(row);
    if (!cells) rows.set(row, (cells = new Map()));
    cells.set(c.col, text);
    minCol = Math.min(minCol, c.col);
    maxCol = Math.max(maxCol, c.col);
  };

  for (const tag of tags(xml)) {
    switch (tag.name) {
      case "row":
        if (!tag.close) {
          const r = Number(attributes(tag.attrs).get("r"));
          row = Number.isInteger(r) && r > 0 ? r - 1 : row + 1;
          col = -1;
        }
        break;
      case "c":
        if (tag.close) {
          if (cell) finish(cell);
          cell = null;
        } else {
          const a = attributes(tag.attrs);
          const ref = a.get("r")?.match(/^\$?([A-Z]{1,3})\$?\d+$/i);
          col = ref ? columnIndex(ref[1]!) : col + 1;
          const style = Number(a.get("s") ?? 0);
          cell = { col, type: a.get("t") ?? "n", style: Number.isInteger(style) ? style : 0, inline: null };
          if (tag.selfClose) cell = null; // no value
        }
        break;
      case "v":
      case "f":
        if (!cell) break;
        if (tag.close && textFrom >= 0) {
          // Decoded once here: entities, CDATA, comments.
          cell[tag.name === "v" ? "value" : "formula"] = charData(xml.slice(textFrom, tag.start));
          textFrom = -1;
        } else if (tag.selfClose && tag.name === "v") {
          cell.value = ""; // <v/>: a result, and it is empty
        } else if (!tag.close && !tag.selfClose) {
          textFrom = tag.end;
        }
        break;
      case "is":
        if (cell && !tag.close) cell.inline = "";
        break;
      case "rPh":
        phonetic = !tag.close && !tag.selfClose;
        break;
      case "t":
        if (!cell || cell.inline === null || phonetic) break;
        if (tag.close && textFrom >= 0) {
          cell.inline += xml.slice(textFrom, tag.start);
          textFrom = -1;
        } else if (!tag.close && !tag.selfClose) {
          textFrom = tag.end;
        }
        break;
    }
  }

  const usedBefore = budget.used;
  const spend = (chars: number) => {
    budget.used += chars;
    if (budget.used > budget.limit) {
      const hint = usedBefore > 0 ? ` Earlier sheets count too: read this one on its own with sheet "${name}".` : "";
      throw new Error(`Not read: as CSV, sheet "${name}" would pass the limit of ${budget.limit} characters.${hint}`);
    }
  };
  // Separators and line breaks first, before any row is built: a sparse sheet is refused at once.
  if (rows.size > 0) spend(rows.size * (maxCol - minCol + 1));
  const lines: string[] = [];
  for (const index of [...rows.keys()].sort((x, y) => x - y)) {
    const cells = rows.get(index)!;
    const fields: string[] = [];
    for (let c = minCol; c <= maxCol; c++) {
      const text = cells.get(c);
      const field = text === undefined ? "" : csvField(text);
      spend(field.length);
      fields.push(field);
    }
    lines.push(fields.join(","));
  }
  return lines.join("\n");
}

/** Read the worksheets of an .xlsx file (a path or its contents) as CSV text. */
export function readXlsx(file: string | Buffer, options: XlsxReadOptions = {}): XlsxWorkbook {
  const maxPartBytes = options.maxPartBytes ?? DEFAULT_MAX_PART_BYTES;
  const budget: OutputBudget = { used: 0, limit: options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS };
  let zip: AdmZip;
  try {
    zip = new AdmZip(file);
  } catch (err) {
    throw new Error(`Not an .xlsx workbook: it is not a zip archive (${(err as Error).message}).`);
  }
  // Part names are compared without regard to case (Open Packaging Conventions).
  const entries = new Map(zip.getEntries().map((e) => [e.entryName.replace(/^\/+/, "").toLowerCase(), e]));
  const part = (name: string): string | null => {
    const entry = entries.get(name.toLowerCase());
    if (!entry || entry.isDirectory) return null;
    if (entry.header.size > maxPartBytes) {
      throw new Error(`Not read: ${name} in this workbook inflates to ${entry.header.size} bytes, over the limit of ${maxPartBytes}.`);
    }
    return xmlText(entry.getData());
  };

  const workbookName = firstOfType(relationships(part("_rels/.rels"), ""), "/officeDocument") ?? "xl/workbook.xml";
  const workbook = part(workbookName);
  if (!workbook) throw new Error("Not an .xlsx workbook: it has no workbook part.");
  const rels = relationships(part(relsPartFor(workbookName)), workbookName);
  const dir = posix.dirname(workbookName);
  const strings = readSharedStrings(part(firstOfType(rels, "/sharedStrings") ?? posix.join(dir, "sharedStrings.xml")));
  const formats = readStyles(part(firstOfType(rels, "/styles") ?? posix.join(dir, "styles.xml")));

  let date1904 = false;
  const sheetNames: string[] = [];
  const sheets: XlsxSheet[] = [];
  for (const tag of tags(workbook)) {
    if (tag.close) continue;
    if (tag.name === "workbookPr") {
      date1904 = /^(1|true)$/i.test(attributes(tag.attrs).get("date1904") ?? "");
    } else if (tag.name === "sheet") {
      const a = attributes(tag.attrs);
      const name = a.get("name") ?? "";
      sheetNames.push(name);
      if (options.sheet !== undefined && name !== options.sheet) continue;
      const rel = rels.get(a.get("id") ?? "");
      if (!rel || !rel.type.endsWith("/worksheet")) continue; // chart and dialog sheets have no cells
      const xml = part(rel.target);
      if (xml) sheets.push({ name, csv: readSheet(name, xml, strings, formats, date1904, budget) });
    }
  }
  return { sheetNames, sheets };
}
