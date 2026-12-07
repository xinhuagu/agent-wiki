import { describe, it, expect, beforeEach, afterEach } from "vitest";
import AdmZip from "adm-zip";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { formatCellNumber, isDateFormat, readXlsx } from "./xlsx-reader.js";
import { extractDocument } from "./extraction.js";

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const RELS_NS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';

interface SheetSpec {
  name: string;
  /** The <sheetData> content, or the whole part when it starts with "<?xml" or "<x:". */
  rows?: string;
  chart?: boolean;
}

/** An .xlsx file built from XML parts, so each test shows exactly what the reader gets. */
function workbook(
  sheets: SheetSpec[],
  opts: { strings?: string[] | string; styles?: string; date1904?: boolean; absoluteTargets?: boolean } = {},
): Buffer {
  const zip = new AdmZip();
  const add = (name: string, text: string) => zip.addFile(name, Buffer.from(text, "utf-8"));
  add("_rels/.rels", `<Relationships ${RELS_NS}><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  const rels: string[] = [];
  const entries: string[] = [];
  // Parts are numbered backwards, so workbook order and file order differ.
  sheets.forEach((s, i) => {
    const n = sheets.length - i;
    const target = s.chart ? `chartsheets/sheet${n}.xml` : `worksheets/sheet${n}.xml`;
    rels.push(`<Relationship Id="rId${i + 10}" Type="${REL}/${s.chart ? "chartsheet" : "worksheet"}" Target="${opts.absoluteTargets ? `/xl/${target}` : target}"/>`);
    entries.push(`<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 10}"/>`);
    const part = s.rows?.startsWith("<x:") || s.rows?.startsWith("<?xml") ? s.rows : `<worksheet ${NS}><sheetData>${s.rows ?? ""}</sheetData></worksheet>`;
    add(`xl/${target}`, part);
  });
  if (opts.strings !== undefined) {
    rels.push(`<Relationship Id="rId2" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>`);
    const items = typeof opts.strings === "string" ? opts.strings : opts.strings.map((t) => `<si><t>${t}</t></si>`).join("");
    add("xl/sharedStrings.xml", `<sst ${NS}>${items}</sst>`);
  }
  if (opts.styles !== undefined) {
    rels.push(`<Relationship Id="rId3" Type="${REL}/styles" Target="styles.xml"/>`);
    add("xl/styles.xml", `<styleSheet ${NS}>${opts.styles}</styleSheet>`);
  }
  add("xl/_rels/workbook.xml.rels", `<Relationships ${RELS_NS}>${rels.join("")}</Relationships>`);
  add("xl/workbook.xml", `<workbook ${NS}>${opts.date1904 ? '<workbookPr date1904="1"/>' : ""}<sheets>${entries.join("")}</sheets></workbook>`);
  return zip.toBuffer();
}

/** Styles whose cell style index i has number format formats[i]. */
function stylesWith(formats: string[]): string {
  const numFmts = formats.map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${code.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"/>`);
  const xfs = formats.map((_, i) => `<xf numFmtId="${164 + i}" fontId="0"/>`);
  return `<numFmts count="${formats.length}">${numFmts.join("")}</numFmts>` +
    `<cellStyleXfs count="1"><xf numFmtId="0"/></cellStyleXfs>` +
    `<cellXfs count="${formats.length}">${xfs.join("")}</cellXfs>`;
}

const csv = (buf: Buffer, sheet?: string) => readXlsx(buf, { sheet }).sheets.map((s) => s.csv);

describe("formatCellNumber", () => {
  // Expected values are what SheetJS showed for the same cells, except where noted.
  it.each([
    [1234.5, "General", "1234.5"],
    [0.1 + 0.2, "General", "0.3"],
    [1 / 3, "General", "0.333333333333333"], // SheetJS: 0.333333333 (Excel's cell width)
    [123456789012345, "General", "123456789012345"], // SheetJS: 1.23457E+14
    [1e-7, "General", "1E-07"],
    [1234567.891, "#,##0.00", "1,234,567.89"],
    [-1234.5, "#,##0.00", "-1,234.50"],
    [0.256, "0%", "26%"],
    [0.25678, "0.00%", "25.68%"],
    [12345.678, "0.00E+00", "1.23E+04"],
    [0.000123, "0.00E+00", "1.23E-04"],
    [1234.5, '"$"#,##0.00', "$1,234.50"],
    [-1234.5, '"$"#,##0.00_);("$"#,##0.00)', "($1,234.50)"],
    [-1234.5, "#,##0;(#,##0)", "(1,235)"],
    [1234.5, "[$€-407] #,##0.00", "€ 1,234.50"],
    [1234.5, "#,##0.00 [$€-407]", "1,234.50 €"],
    [42, "000000", "000042"],
    [0.5, "#.##", ".5"],
    [1234.5678, "0.0#", "1234.57"],
    [1234.5, "0.0#", "1234.5"],
    [1234567, "#,##0,", "1,235"],
    // A scaling comma can also sit at the end of the integer part, before the decimal point.
    [1234567, "#,##0,.0", "1,234.6"],
    [1234567, "0,,.00", "1.23"],
    [1234567, '0,.0" K"', "1234.6 K"],
    [1234567, '#,##0.0,,"M"', "1.2M"],
    [12.5, '0.00\\ "kg"', "12.50 kg"],
    [0, '0;-0;"zero"', "zero"],
    [-3, "0;[Red]-0", "-3"],
    [1234.5, '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)', "$1,234.50"], // SheetJS pads: " $1,234.50 "
    [-1234.5, '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)', "$(1,234.50)"],
    [0, '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)', "$-"],
    [5, "0;-0;;@", "5"],
    [0, "0;-0;;@", ""],
    [0.5, "# ?/?", "0.5"], // fractions are not modelled: General
    [-0.001, "0.00", "0.00"], // no "-0.00"
    [100, "[>=100]0;0.00", "100"], // conditions are not modelled: General
    // Excel rounds the 15-digit decimal value, half away from zero; toFixed would round the
    // binary one (1.005 is 1.00499999999999989... in binary).
    [1.005, "0.00", "1.01"],
    [2.55, "0.0", "2.6"],
    [-1.005, "#,##0.00", "-1.01"],
    [9.995, "0.00", "10.00"],
    [0.0115, "0.0%", "1.2%"],
    [1234.5, "#,##0", "1,235"],
    [0.0049, "0.00", "0.00"],
    [0.005, "0.00", "0.01"],
    [1.005, "0.00E+00", "1.01E+00"],
    [0.9995, "0.00E+00", "1.00E+00"],
    [99950, "0.00E+00", "1.00E+05"],
    [0, "0.00E+00", "0.00E+00"],
    // Text between the digit slots: each digit goes in its slot, from the right; digits left
    // over go in the leftmost slot.
    [123456789, "00000\\-0000", "12345-6789"],
    [1234567890, "(000) 000-0000", "(123) 456-7890"],
    [12345678901, "(000) 000-0000", "(1234) 567-8901"],
    [42, "(000) 000-0000", "(000) 000-0042"],
    [123456789, "000-00-0000", "123-45-6789"],
    [3.14159, '0.00" "00', "3.14 16"],
    // Engineering notation: with n integer slots in the mantissa, the exponent is a multiple of n.
    [12345, "##0.0E+0", "12.3E+3"],
    [0.00012345, "##0.0E+0", "123.5E-6"],
    [999.96, "##0.0E+0", "1.0E+3"],
    [1234567, "##0.00E+00", "1.23E+06"],
    [0, "##0.0E+0", "0.0E+0"],
    // A format may start at the decimal point.
    [0.125, ".00", ".13"],
    [1.5, ".00", "1.50"],
    [0.5, '"x".0', "x.5"],
    [0.125, ".0%", "12.5%"],
    [1.25, '.0" "0', "1.2 5"],
    [0.25, '.0" "0', ".2 5"],
  ])("%s with %s → %s", (value, format, expected) => {
    expect(formatCellNumber(value, format)).toBe(expected);
  });

  it.each([
    [45366, "m/d/yyyy", "2024-03-15"],
    [45366, "d-mmm-yy", "2024-03-15"],
    [45366, "mmm yyyy", "2024-03-15"],
    [45366.604224537, "m/d/yyyy h:mm", "2024-03-15 14:30"],
    [45366.604224537, "yyyy-mm-dd hh:mm:ss", "2024-03-15 14:30:05"],
    [0.604224537, "h:mm:ss AM/PM", "14:30:05"],
    [0.378472222, "h:mm", "09:05"],
    [1.104166667, "[h]:mm:ss", "26:30:00"],
    [1, "yyyy-mm-dd", "1900-01-01"],
    // A date alone is the day the serial falls on: the hidden time is not rounded into the next one.
    [45366.99999999, "yyyy-mm-dd", "2024-03-15"],
    [45366.99999999, "yyyy-mm-dd hh:mm:ss", "2024-03-16 00:00:00"],
    [59, "yyyy-mm-dd", "1900-02-28"],
    [60, "yyyy-mm-dd", "1900-02-29"],
    [61, "yyyy-mm-dd", "1900-03-01"],
    [0.99999999, "hh:mm:ss", "00:00:00"],
    // Fractional seconds, as many digits as the format asks for (Excel shows up to three).
    [0.000001, "hh:mm:ss.000", "00:00:00.086"],
    [45000.5000058, "yyyy-mm-dd hh:mm:ss.0", "2023-03-15 12:00:00.5"],
    [1.0000116, "[h]:mm:ss.00", "24:00:01.00"],
    [0.99999999, "hh:mm:ss.000", "23:59:59.999"],
    [0.999999999, "hh:mm:ss.0", "00:00:00.0"],
  ])("date %s with %s → %s", (value, format, expected) => {
    expect(formatCellNumber(value, format)).toBe(expected);
  });

  it("shows a format longer than Excel allows as General, without expanding it", () => {
    const started = performance.now();
    expect(formatCellNumber(1, `${"0".repeat(32_000)},000`)).toBe("1");
    expect(formatCellNumber(1234.5, `${"0".repeat(300)}.00`)).toBe("1234.5");
    expect(performance.now() - started).toBeLessThan(1000);
    // Up to Excel's 255 characters the format still applies, grouping and all.
    const widest = `${"0".repeat(250)},000`;
    expect(formatCellNumber(1, widest)).toBe("1".padStart(253, "0").replace(/\B(?=(\d{3})+(?!\d))/g, ","));
  });

  it("counts from 1904 when the workbook says so", () => {
    expect(formatCellNumber(43904, "yyyy-mm-dd", true)).toBe("2024-03-15");
  });

  it.each([
    ["m/d/yyyy", true], ["h:mm", true], ["[h]:mm:ss", true], ['yyyy"年"m"月"d"日"', true],
    ["0.00", false], ["0.00E+00", false], ['0.00 "days"', false], ["General", false], ["@", false],
  ])("isDateFormat(%s) → %s", (format, expected) => {
    expect(isDateFormat(format)).toBe(expected);
  });
});

describe("readXlsx", () => {
  it("reads strings, numbers, booleans, errors and formulas", () => {
    const buf = workbook([{
      name: "Data",
      rows:
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>inline</t></is></c></row>' +
        '<row r="2"><c r="A2"><v>42</v></c><c r="B2" t="b"><v>1</v></c><c r="C2" t="b"><v>0</v></c><c r="D2" t="e"><v>#DIV/0!</v></c></row>' +
        '<row r="3"><c r="A3" t="str"><f>A2&amp;"x"</f><v>42x</v></c><c r="B3"><f>SUM(A1:A2)</f></c><c r="C3"><f>1/0</f><v></v></c></row>',
    }], { strings: ["name", "a &amp; b"] });
    expect(csv(buf)).toEqual([
      "name,a & b,inline,\n42,TRUE,FALSE,#DIV/0!\n42x,=SUM(A1:A2),=1/0,",
    ]);
  });

  it("joins rich-text runs, leaves phonetic hints out and decodes escapes", () => {
    const strings =
      "<si><r><rPr><b/></rPr><t>bold</t></r><r><t xml:space=\"preserve\"> and plain</t></r></si>" +
      "<si><t>東京</t><rPh sb=\"0\" eb=\"2\"><t>とうきょう</t></rPh><phoneticPr fontId=\"1\"/></si>" +
      "<si><t>line_x000D__x000A_two &#x41;&#66;</t></si>" +
      "<si/>";
    const buf = workbook([{
      name: "S",
      rows: '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>9</v></c><c r="F1"><v>1</v></c></row>',
    }], { strings });
    expect(csv(buf)).toEqual(['bold and plain,東京,"line\r\ntwo AB",,,1']);
  });

  it("shows numbers through their cell style", () => {
    const buf = workbook([{
      name: "N",
      rows: '<row r="1"><c r="A1" s="0"><v>0.256</v></c><c r="B1" s="1"><v>1234.5</v></c><c r="C1" s="2"><v>45366</v></c><c r="D1" s="7"><v>3</v></c></row>',
    }], { styles: stylesWith(["0%", "#,##0.00", "m/d/yyyy"]) });
    expect(csv(buf)).toEqual(['26%,"1,234.50",2024-03-15,3']);
  });

  it("uses built-in formats by id and the 1904 date system", () => {
    const styles = '<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="10"/></cellXfs>';
    const buf = workbook([{ name: "B", rows: '<row r="1"><c r="A1" s="1"><v>43904</v></c><c r="B1" s="2"><v>0.5</v></c></row>' }], { styles, date1904: true });
    expect(csv(buf)).toEqual(["2024-03-15,50.00%"]);
  });

  it("drops empty rows, starts at the leftmost used column and keeps columns aligned", () => {
    const buf = workbook([{
      name: "Gaps",
      rows:
        '<row r="1"/>' +
        '<row r="2"><c r="C2"><v>1</v></c><c r="D2" s="0"/></row>' +
        '<row r="3"><c r="A3" s="1"/></row>' +
        '<row r="5"><c r="E5"><v>2</v></c></row>',
    }]);
    expect(csv(buf)).toEqual(["1,,\n,,2"]);
  });

  it("places cells and rows that have no reference after the previous one", () => {
    const buf = workbook([{ name: "NoRef", rows: "<row><c><v>1</v></c><c><v>2</v></c></row><row><c r=\"B2\"><v>3</v></c><c><v>4</v></c></row>" }]);
    expect(csv(buf)).toEqual(["1,2,\n,3,4"]);
  });

  it("quotes fields that hold commas, quotes or line breaks", () => {
    const buf = workbook([{ name: "Q", rows: '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>' }],
      { strings: ["a,b", 'say &quot;hi&quot;', "two\nlines", "  padded  "] });
    expect(csv(buf)).toEqual(['"a,b","say ""hi""","two\nlines",  padded  ']);
  });

  it("lists sheets in workbook order, skips chart sheets and reads one sheet on request", () => {
    const buf = workbook([
      { name: "First", rows: '<row r="1"><c r="A1"><v>1</v></c></row>' },
      { name: "Chart", chart: true, rows: "<chartsheet/>" },
      { name: "Third", rows: '<row r="1"><c r="A1"><v>3</v></c></row>' },
    ]);
    const all = readXlsx(buf);
    expect(all.sheetNames).toEqual(["First", "Chart", "Third"]);
    expect(all.sheets.map((s) => [s.name, s.csv])).toEqual([["First", "1"], ["Third", "3"]]);
    expect(readXlsx(buf, { sheet: "Third" }).sheets.map((s) => s.name)).toEqual(["Third"]);
    expect(readXlsx(buf, { sheet: "Missing" }).sheets).toEqual([]);
  });

  it("reads prefixed element names and absolute relationship targets", () => {
    const part = '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>' +
      '<x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>prefixed</x:t></x:is></x:c><x:c r="B1"><x:v>7</x:v></x:c></x:row>' +
      "</x:sheetData></x:worksheet>";
    expect(csv(workbook([{ name: "P", rows: part }], { absoluteTargets: true }))).toEqual(["prefixed,7"]);
  });

  it("refuses what is not a workbook, and parts over the size limit", () => {
    expect(() => readXlsx(Buffer.from("not a zip at all"))).toThrow(/not a zip archive/);
    const empty = new AdmZip();
    empty.addFile("hello.txt", Buffer.from("hi"));
    expect(() => readXlsx(empty.toBuffer())).toThrow(/no workbook part/);
    const big = workbook([{ name: "Big", rows: `<row r="1"><c r="A1" t="inlineStr"><is><t>${"x".repeat(5000)}</t></is></c></row>` }]);
    expect(() => readXlsx(big, { maxPartBytes: 1000 })).toThrow(/inflates to \d+ bytes, over the limit of 1000/);
  });

  it("refuses a workbook whose CSV would pass the output limit, before building it", () => {
    // Two cells far apart: a few bytes of XML, and every row padded out to column ZZZ.
    const sparse = workbook([{ name: "Sparse", rows: Array.from({ length: 50 }, (_, i) =>
      `<row r="${i + 1}"><c r="A${i + 1}"><v>1</v></c><c r="ZZZ${i + 1}"><v>2</v></c></row>`).join("") }]);
    const started = performance.now();
    expect(() => readXlsx(sparse, { maxOutputChars: 100_000 }))
      .toThrow(/as CSV, sheet "Sparse" would pass the limit of 100000 characters/);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(readXlsx(sparse, { maxOutputChars: 1_000_000 }).sheets[0]!.csv).toMatch(/^1,{18277}2\n/);

    // One shared string repeated in many cells.
    const cells = Array.from({ length: 100 }, (_, i) => `<c r="A${i + 1}" t="s"><v>0</v></c>`);
    const repeated = workbook([{ name: "Repeated", rows: cells.map((c, i) => `<row r="${i + 1}">${c}</row>`).join("") }],
      { strings: ["y".repeat(1000)] });
    expect(() => readXlsx(repeated, { maxOutputChars: 50_000 })).toThrow(/sheet "Repeated" would pass the limit/);
    expect(readXlsx(repeated, { maxOutputChars: 200_000 }).sheets[0]!.csv.length).toBe(100 * 1001 - 1);

    // The limit counts all sheets together.
    const two = workbook([{ name: "Empty", rows: "" }, { name: "One", rows: '<row r="1"><c r="A1"><v>12345</v></c></row>' },
      { name: "Two", rows: '<row r="1"><c r="A1"><v>67890</v></c></row>' }]);
    expect(() => readXlsx(two, { maxOutputChars: 8 })).toThrow(/sheet "Two" would pass the limit of 8 characters\. Earlier sheets count too: read this one on its own with sheet "Two"/);
    expect(readXlsx(two, { maxOutputChars: 8, sheet: "Two" }).sheets.map((sheet) => sheet.csv)).toEqual(["67890"]);
    expect(readXlsx(two, { maxOutputChars: 12 }).sheets.map((sheet) => sheet.csv)).toEqual(["", "12345", "67890"]);
  });

  it("reads malformed XML in one pass", () => {
    // Unclosed tags with no ">" after them: a tag pattern that may run past the next "<" scans
    // to the end of the part from each of them, and this input would take hours, not milliseconds.
    const part = `<?xml version="1.0"?><worksheet ${NS}><sheetData><row r="1"><c r="A1"><v>1</v></c></row>` +
      "<row <c ".repeat(200_000);
    expect(csv(workbook([{ name: "Bad", rows: part }]))).toEqual(["1"]);
  });

  it("reads a long name with no end in one pass", () => {
    // A "<" before a long run of name characters and no ">": a pattern that can split the run
    // between tag name and attributes tries every split, which takes minutes, not milliseconds.
    const run = "a".repeat(300_000);
    const unclosed = `<row r="1"><c r="A1"><v>1</v></c></row><${run}`;
    // The same run inside a tag, where attributes are read: no "=" after it.
    const inTag = `<row r="1"><c r="A1" ${run}><v>2</v></c></row>`;
    const started = Date.now();
    expect(csv(workbook([{ name: "Open", rows: unclosed }, { name: "Attr", rows: inTag }]))).toEqual(["1", "2"]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("reads a \">\" inside a quoted attribute value as part of the value", () => {
    const zip = new AdmZip(workbook([{ name: "Placeholder", rows: '<row r="1"><c r="A1"><v>7</v></c></row>' }]));
    const xml = zip.readAsText("xl/workbook.xml").replace('name="Placeholder"', "name=\"Q1 > Q2\" note='a>b'");
    zip.updateFile("xl/workbook.xml", Buffer.from(xml, "utf-8"));
    const book = readXlsx(zip.toBuffer());
    expect(book.sheetNames).toEqual(["Q1 > Q2"]);
    expect(book.sheets.map((s) => s.csv)).toEqual(["7"]);
  });

  it("shows a formula's cached empty string as blank, and its text only when it has no result", () => {
    const rows = '<row r="1"><c r="A1"><v>1</v></c>' +
      '<c r="B1" t="str"><f>IF(TRUE,&quot;&quot;,&quot;value&quot;)</f><v></v></c>' +
      '<c r="C1"><f>SUM(A1:A3)</f></c><c r="D1" t="str"><f>X1</f></c>' +
      '<c r="E1" t="str"><f>Y1</f><v/></c><c r="F1"><v>2</v></c></row>';
    expect(csv(workbook([{ name: "Formulas", rows }]))).toEqual(["1,,=SUM(A1:A3),=X1,,2"]);
  });

  it("does not read tags inside comments, processing instructions or CDATA", () => {
    const rows = '<row r="1"><c r="A1"><v>42</v></c><!-- <c r="A1"><v>999</v></c> -->' +
      '<?note <c r="B1"><v>5</v></c> ?><![CDATA[ <c r="C1"><v>6</v></c> ]]><c r="D1"><v>7</v></c></row>' +
      '<!-- never closed <row r="2"><c r="A2"><v>8</v></c></row>';
    expect(csv(workbook([{ name: "Notes", rows }]))).toEqual(["42,,,7"]);
  });

  it("reads the character data of an element: CDATA as written, comments left out", () => {
    const rows = '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c>' +
      '<c r="C1" t="inlineStr"><is><t><![CDATA[x &amp; <y>]]> &amp; z</t></is></c>' +
      '<c r="D1"><v>4<!-- note -->2</v></c><c r="E1" t="str"><f>A1&amp;<!-- x -->B1</f><v><![CDATA[A & B]]></v></c></row>';
    const strings = '<si><t><![CDATA[A & B]]></t></si><si><t>Hello<!-- annotation --> world<?pi x?></t></si>';
    expect(csv(workbook([{ name: "Text", rows }], { strings }))).toEqual(["A & B,Hello world,x &amp; <y> & z,42,A & B"]);
  });

  it("reads XML parts written in UTF-16", () => {
    const zip = new AdmZip(workbook([{ name: "Wide", rows: '<row r="1"><c r="A1"><v>42</v></c><c r="B1" t="inlineStr"><is><t>Grüße</t></is></c></row>' }]));
    const reencode = (name: string, encode: (text: string) => Buffer) => {
      zip.updateFile(name, encode(zip.readAsText(name).replace(/^/, '<?xml version="1.0" encoding="UTF-16"?>')));
    };
    const le = (text: string, bom: boolean) => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(text, "utf16le")]);
    const be = (text: string) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]);
    reencode("xl/worksheets/sheet1.xml", (t) => le(t, true));
    reencode("xl/workbook.xml", be);
    reencode("xl/_rels/workbook.xml.rels", (t) => le(t, false)); // no BOM: known by "<?" in two bytes each
    zip.updateFile("_rels/.rels", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), zip.readFile("_rels/.rels")!])); // UTF-8 with a BOM
    expect(csv(zip.toBuffer())).toEqual(["42,Grüße"]);
  });

  it("reads tags and attributes as before", () => {
    // Prefixed names, self-closing tags, single and double quotes, spaces around "=".
    const part = `<x:worksheet ${NS.replace('xmlns="', 'xmlns:x="')}><x:sheetData><x:row r='1'>` +
      `<x:c r = "A1" t='inlineStr'><x:is><x:t>a&amp;b</x:t></x:is></x:c><x:c r="B1"/><x:c r="C1"><x:v>3</x:v></x:c>` +
      `</x:row></x:sheetData></x:worksheet>`;
    expect(csv(workbook([{ name: "Prefixed", rows: part }]))).toEqual(["a&b,,3"]);
  });
});

describe("extractDocument for .xlsx", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "xlsx-reader-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("returns one segment per sheet with its header row", async () => {
    const path = join(dir, "payroll.xlsx");
    writeFileSync(path, workbook([
      { name: "Staff", rows: '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>5200</v></c></row>' },
      { name: "Blank" },
      { name: "Notes", rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>checked</t></is></c></row>' },
    ], { strings: ["name", "salary", "Ada"] }));

    const all = await extractDocument(path);
    expect(all.format).toBe("xlsx");
    expect(all.metadata?.sheetNames).toEqual(["Staff", "Blank", "Notes"]);
    expect(all.segments).toEqual([
      { text: "name,salary\nAda,5200", source: { file: path, sheet: "Staff" }, columnHeaders: "name,salary" },
      { text: "checked", source: { file: path, sheet: "Notes" }, columnHeaders: undefined },
    ]);

    const one = await extractDocument(path, undefined, "Notes");
    expect(one.segments.map((s) => s.source.sheet)).toEqual(["Notes"]);
    const none = await extractDocument(path, undefined, "");
    expect(none.segments).toHaveLength(2); // an empty sheet name means every sheet, as before
  });
});
