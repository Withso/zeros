import { describe, expect, it } from "vitest";
import { readCsv } from "../csv-table";

type File = [name: string, text: string, columns: number, last: string[], path?: string];

/** The most columns of any row, and the last row that isn't empty. 0 and the notice when the file is shown as text. */
const FILES: File[] = [
  ["budget, euro", "Monat;Einnahmen;Ausgaben;Saldo\nJanuar;1.200,50 €;900,00 €;300,50 €\nFebruar;1.180,00 €;950,20 €;229,80 €\n", 4, ["Februar", "1.180,00 €", "950,20 €", "229,80 €"]],
  ["price list, 2 text + 2 euro", "Artikel;Einheit;Netto;Brutto\nBrot;Stk;2,80 €;3,00 €\nMilch;l;1,15 €;1,23 €\n", 4, ["Milch", "l", "1,15 €", "1,23 €"]],
  ["price list, 1 text + 2 euro", "Artikel;Netto;Brutto\nBrot;2,80 €;3,00 €\nMilch;1,15 €;1,23 €\n", 3, ["Milch", "1,15 €", "1,23 €"]],
  ["netto brutto mwst", "Netto;Brutto;MwSt\n2,80 €;3,00 €;0,20 €\n1,15 €;1,23 €;0,08 €\n", 3, ["1,15 €", "1,23 €", "0,08 €"]],
  ["two rows, article price", "Artikel;Preis\nBrot;2,80 €\n", 2, ["Brot", "2,80 €"]],
  ["weights", "Datum;Gewicht;Bauch\n01.01.2026;82,4 kg;91,5 cm\n02.01.2026;82,1 kg;91,2 cm\n03.01.2026;82,0 kg;91,0 cm\n", 3, ["03.01.2026", "82,0 kg", "91,0 cm"]],
  ["weights only", "Gewicht;Bauch\n82,4 kg;91,5 cm\n82,1 kg;91,2 cm\n", 2, ["82,1 kg", "91,2 cm"]],
  ["swiss francs", "Konto;Soll;Haben\nMiete;CHF 1200,50;CHF 0,00\nStrom;CHF 90,10;CHF 0,00\n", 3, ["Strom", "CHF 90,10", "CHF 0,00"]],
  ["polish zloty, tab", "Netto\tBrutto\n2,80 zł\t3,00 zł\n1,15 zł\t1,23 zł\n", 2, ["1,15 zł", "1,23 zł"]],
  ["log with ms, semicolons", "von;bis\n10:00:00,123;10:00:01,456\n10:00:02,123;10:00:03,456\n", 2, ["10:00:02,123", "10:00:03,456"]],
  ["one column, euro", "Preis\n1,50 €\n2,80 €\n12,00 €\n", 1, ["12,00 €"]],
  ["one column, dollars with thousands", "Revenue\n$1,234\n$5,678\n$12,900\n", 1, ["$12,900"]],
  ["one column, USD thousands w/ unit", "Population\n1,234 people\n5,678 people\n", 1, ["5,678 people"]],
  ["one column, kg", "Gewicht\n82,4 kg\n82,1 kg\n", 1, ["82,1 kg"]],
  ["one column, chemicals", "Compound\n1,2-dichloroethane\n1,1,1-trichloroethane\n2,4-dinitrophenol\n", 1, ["2,4-dinitrophenol"]],
  ["one column, comma+space", "comment\nHello, world\nNice, thanks\nYes, no, maybe\n", 1, ["Yes, no, maybe"]],
  ["one column, names no space", "name\nLee,Ann\nRay,Bo\n", 1, ["Ray,Bo"]],
  ["one column, some no-space commas", "comment\nHello,world\nNice\nGreat, thanks\nok\n", 1, ["ok"]],
  ["one column, urls", "url\nhttps://a.test/@52.5,13.4,12z\nhttps://a.test/@48.1,11.5,12z\n", 1, ["https://a.test/@48.1,11.5,12z"]],
  ["one column, semicolon code", "statement\nint a;\nint b;\nreturn a;\n", 1, ["return a;"]],
  ["one column, css", "rule\ncolor:red;margin:0\ncolor:blue;margin:1px\n", 1, ["color:blue;margin:1px"]],
  ["one column, html", "title\nTom &amp; Ann\nFish &amp; Chips\n", 1, ["Fish &amp; Chips"]],
  ["one column, timestamps ms", "time\n10:00:00,123\n10:00:01,456\n", 1, ["10:00:01,456"]],
  ["one column, quoted", 'name\n"Lee, Ann"\n"Ray, Bo"\n', 1, ["Ray, Bo"]],
  ["one column, no header comma+space", "Hello, world\nNice\nYes, no\n", 1, ["Yes, no"]],
  ["one column, email list", "emails\na@x.test,b@x.test\nc@x.test\n", 1, ["c@x.test"]],
  ["one column, IN list ids", "ids\n1,2,3\n4,5,6\n", 1, ["4,5,6"]],
  ["comma, two rows", "id,name\n1,Ann\n", 2, ["1", "Ann"]],
  ["comma, header only", "id,name\n", 2, ["id", "name"]],
  ["comma, dollars", 'item,price\nTea,"$1,234"\nPie,$5\n', 2, ["Pie", "$5"]],
  ["comma, tags lists in both", "tags,labels\na;b;c,d;e;f\nx;y;z,u;v;w\n", 2, ["x;y;z", "u;v;w"]],
  ["comma, html entities both", "a,b\nTom&amp;Ann,x&amp;y\nJo&amp;Ed,p&amp;q\n", 2, ["Jo&amp;Ed", "p&amp;q"]],
  ["comma, css column", "id,style\n1,color:red;margin:0;\n2,color:blue;margin:1px;\n", 2, ["2", "color:blue;margin:1px;"]],
  ["comma, sql column", "id,sql\n1,select a;\n2,select b;\n", 2, ["2", "select b;"]],
  ["comma, sql only cols", "up,down\ncreate a;,drop a;\ncreate b;,drop b;\n", 2, ["create b;", "drop b;"]],
  ["comma, tab in cells", "id,code\n1,a\tb\n2,c\td\n", 2, ["2", "c\td"]],
  ["comma, paths PATH", "host,path\na,/bin;/usr/bin;/x\nb,/bin;/usr/bin;/y\n", 2, ["b", "/bin;/usr/bin;/y"]],
  ["R write.table no header name", '"a","b"\n"1",1,2\n"2",3,4\n', 3, ["2", "3", "4"]],
  ["semi, names Last,First only", "Kunde;Vertreter\nMüller,Hans;Schmidt,Eva\nMeier,Udo;Vogel,Ida\n", 2, ["Meier,Udo", "Vogel,Ida"]],
  ["semi, coordinates pairs", "von;nach\n52.5,13.4;48.1,11.5\n50.1,8.6;53.5,9.9\n", 2, ["50.1,8.6", "53.5,9.9"]],
  ["tab in csv, coordinates pairs", "von\tnach\n52.5,13.4\t48.1,11.5\n50.1,8.6\t53.5,9.9\n", 2, ["50.1,8.6", "53.5,9.9"]],
  ["excel EU BOM CRLF", '\uFEFFDatum;Betrag;Text\r\n01.02.2026;1.234,50;"a;b"\r\n02.02.2026;3,00;x\r\n', 3, ["02.02.2026", "3,00", "x"]],
  ["sep=;", "sep=;\r\nDatum;Betrag\r\n01.02.2026;1,50\r\n", 2, ["01.02.2026", "1,50"]],
  ["sep=,", "sep=,\r\na,b,c\r\n1,2,3\r\n4,5,6\r\n", 3, ["4", "5", "6"]],
  ["sep=tab", "sep=\t\r\na\tb\tc\r\n1\t2\t3\r\n", 3, ["1", "2", "3"]],
  ["title line then comma table", "Report for Q3\n\nname,n,m\nAnn,1,2\nBo,3,4\nCy,5,6\n", 3, ["Cy", "5", "6"]],
  ["title line w/ comma then semicolon table", "Umsatz, Q3 2026\nname;n;m\nAnn;1;2\nBo;3;4\nCy;5;6\n", 3, ["Cy", "5", "6"]],
  ["title line then semicolon table (dec commas)", "Umsatz Q3 2026\nname;n;m\nAnn;1,5;2,5\nBo;3,5;4,5\n", 3, ["Bo", "3,5", "4,5"]],
  ["bank export: metadata rows then table", '"Kontonummer:";"DE12";\n\n"Von:";"01.01.2026";\n"Saldo:";"1.234,56 EUR";\n\n"Buchungstag";"Wert";"Text";"Betrag";\n"01.01.2026";"02.01.2026";"Miete, Jan";"-900,00";\n', 5, ["01.01.2026", "02.01.2026", "Miete, Jan", "-900,00", ""]],
  ["a comment above the header", "# comment, by tool\na,b,c\n1,2,3\n2,3,4\n", 3, ["2", "3", "4"]],
  ["spaces after commas with quotes", 'name, note, n\n"Ann", "a, b", 1\n"Bo", "c, d", 2\n', 3, ["Bo", "c, d", " 2"]],
  ["spaces after commas quote w linebreak", 'name, note, n\nAnn, "a\nb", 1\nBo, "c", 2\n', 3, ["Bo", "c", " 2"]],
  ["tabs in .csv", "a\tb\n1\t2,5\n2\t3,5\n", 2, ["2", "3,5"]],
  ["tabs in csv where cells have tab", "id,code\n1,a\tb\n2,c\td\n", 2, ["2", "c\td"]],
  ["logs commas in text w/ header", "time,level,message\n10:00,INFO,started\n10:01,WARN,disk low, 5% left, call Bob\n10:02,INFO,ok\n", 5, ["10:02", "INFO", "ok"]],
  ["pipes", "a|b|c\n1|2|3\n4|5|6\n", 1, ["4|5|6"]],
  ["one column, semicolon in the header", "Name; first\nLee\nRay\n", 1, ["Ray"]],
  ["mostly comma header; semicolon rows", "id,name\n1,a;b;c\n2,d;e\n", 2, ["2", "d;e"]],
  ["one column, decimal commas", "Preis\n1,50\n2,50\n", 1, ["2,50"]],
  ["header one column fewer (R write.table)", '"a","b"\n"1",1,2\n"2",3,4\n', 3, ["2", "3", "4"]],
  ["empty lines trailing", "a,b\n1,2\n\n\n", 2, ["1", "2"]],
  ["trailing separators", "a,b,\n1,2,\n", 3, ["1", "2", ""]],
  ["NUL utf16 no bom-like", "a\u0000,\u0000b\u0000\n\u0000", 2, ["\u0000"]],
  ["backslash escaped quotes", 'id,txt,n\n1,"say \\"hi\\", ok",3\n2,"x",4\n', 0, ["Shown as text. The quotes in line 2 don't match."]],
  ['quote in the middle: 5"', 'size,n\n"5"" x",1\n5",2\n', 2, ['5"', "2"]],
  ["unquoted cell starting w/ quote", 'title,n\n"Foo" bar,1\n', 0, ["Shown as text. The quotes in line 2 don't match."]],
  ["VT / FF / NEL / LS", "a,b\n1\u2028x,2\u0085\n\f,3\n", 2, ["\f", "3"]],
  ["comma file, first line w/o sep, data 3 rows", "names\nAnn,1\nBo,2\nCy,3\n", 1, ["Cy,3"]],
  ["semicolon header, tie w/ comma decimals each row 1 comma", "Name;Preis\nA;1,5\nB;2,5\n", 2, ["B", "2,5"]],
  ["comma headers but semis tie", "a;x,b\n1;2,3\n4;5,6\n", 2, ["4", "5,6"]],
  ["comma with ; html entities", "id,html,n\n1,a&amp;b,2\n2,c&lt;d,3\n3,e,4\n", 3, ["3", "e", "4"]],
  ["comma w/ header containing ;", "id,tags (a;b),n\n1,x;y,2\n2,z;w,3\n", 3, ["2", "z;w", "3"]],
  ["comma ragged vs ; const in all", "id,tags (a;b),n,note\n1,x;y,2,hello, world\n2,z;w,3,ok\n3,k;k,4,a, b\n", 5, ["3", "k;k", "4", "a", " b"]],
  ["comma ragged vs tab const", "id,note\n1,hello\tworld\n", 2, ["1", "hello\tworld"]],
  ["user agents in comma file", "ts,ua,status\n1,Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7),200\n2,Mozilla/5.0 (Windows NT 10.0; Win64; x64),200\n", 3, ["2", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "200"]],
  ["user agents no header", "2026-01-01,Mozilla/5.0 (X11; Linux) A, like Gecko,200\n2026-01-01,Mozilla/5.0 (X11; Linux) A, like Gecko,200\n2026-01-01,Mozilla/5.0 (X11; Linux) A,200\n", 4, ["2026-01-01", "Mozilla/5.0 (X11; Linux) A", "200"]],
  ["title, then quoted comma table", 'Report for Q3\n"name","n"\n"Ann","1"\n"Bo","2"\n', 2, ["Bo", "2"]],
  ["title, unquoted header, one quoted cell", 'Campaign performance\nCampaign,Cost\n"Brand, DE",12\nOther,5\n', 2, ["Other", "5"]],
  ["two quoted titles", '"Includes Marketplace, Fulfillment and Webstore transactions"\n"All amounts in USD, unless specified"\n"date/time","settlement id","type"\n"Jan 1, 2026 12:00","1","Order"\n', 3, ["Jan 1, 2026 12:00", "1", "Order"]],
  ["four titles, then a blank line", '# -----\n# Audience Overview\n# 20260101-20260131\n# -----\n\nDay Index,Users\n1/1/26,"1,234"\n1/2/26,"1,100"\n', 2, ["1/2/26", "1,100"]],
  ["title w/comma + semicolon rows with one decimal", "Umsätze, Girokonto\nDatum;Betrag\n01.01.2026;1,50\n02.01.2026;2,50\n03.01.2026;3,50\n", 2, ["03.01.2026", "3,50"]],
  ["title w/date comma, semi rows one decimal, blank line", "Kontoauszug, Stand 30.12.2026\n\nDatum;Text;Betrag\n01.01.2026;Miete;-900,00\n02.01.2026;Strom;-52,10\n03.01.2026;Gehalt;2100,00\n", 3, ["03.01.2026", "Gehalt", "2100,00"]],
  ["headerless access log w/ content type", "2026-01-01T10:00,10.0.0.1,text/html; charset=utf-8,200\n2026-01-01T10:01,10.0.0.2,text/html; charset=utf-8,200\n2026-01-01T10:02,10.0.0.3,application/json; charset=utf-8,404\n", 4, ["2026-01-01T10:02", "10.0.0.3", "application/json; charset=utf-8", "404"]],
  ["headerless access log w/ UA", "10.0.0.1,GET,/a,Mozilla/5.0 (X11; Linux x86_64) Firefox/120,200\n10.0.0.2,GET,/b,Mozilla/5.0 (X11; Linux x86_64) Firefox/121,200\n", 5, ["10.0.0.2", "GET", "/b", "Mozilla/5.0 (X11; Linux x86_64) Firefox/121", "200"]],
  ["header has a semicolon, each row too", "id,name; title,city\n1,Ann; Dr,Rome\n2,Bo; Mr,Oslo\n", 3, ["2", "Bo; Mr", "Oslo"]],
  ["comma + space + quotes", 'name, address, age\n"Ann", "1 Main St, Springfield", 31\n"Bo", "2 Oak Ave, Troy", 44\n', 3, ["Bo", "2 Oak Ave, Troy", " 44"]],
  ["same, no header quoting, all rows consistent", '"name", "address", "age"\n"Ann", "1 Main St, Springfield", 31\n', 3, ["Ann", "1 Main St, Springfield", " 31"]],
  ["semicolon + space + quotes", '"name"; "note"\n"Ann"; "a; b"\n', 2, ["Ann", "a; b"]],
  ["tsv w/ stray quote cell (unquoted TSV dialect)", 'word\tn\n"\t5\nthe\t9\n"\t6\nof\t7\n', 2, ["of", "7"], "a.tsv"],
  ["tsv dialect, inch", 'size\tn\n"big" one\t5\n', 2, ['"big" one', "5"], "a.tsv"],
  ["word list tsv: quote token once", 'token\tn\nthe\t9\n"\t6\nof\t7\n', 2, ["of", "7"], "a.tsv"],
  ["csv unbalanced swallowed", 'a,b\n1,"open\n2,x\n3,close"\n4,y\n', 2, ["4", "y"]],
  ["leading blank line", "\nname,n\nAnn,1\n", 2, ["Ann", "1"]],
  ["leading blank lines w/ spaces", "  \nname,n\nAnn,1\n", 2, ["Ann", "1"]],
  ["header only one of 3 columns named by title with trailing commas", "Report,,\nname,n,m\nAnn,1,2\n", 3, ["Ann", "1", "2"]],
  ["pipe file w/ commas", "a|b, c|d\n1|x, y|2\n3|z, w|4\n", 1, ["3|z, w|4"]],
  ["lone CR in the middle of unquoted CRLF file", "a,b\r\n1,x\ry\r\n2,z\r\n", 2, ["2", "z"]],
  ["CRCRLF", "a,b\r\r\n1,2\r\r\n", 2, ["1", "2"]],
  ["json in cell unquoted", 'id,payload\n1,{"a":1,"b":2}\n2,{"a":3,"b":4}\n', 0, ["Shown as text. The quotes in line 2 don't match."]],
  ["json quoted w/ backslash", 'id,payload\n1,"{\\"a\\":1}"\n', 0, ["Shown as text. The quotes in line 2 don't match."]],
  ["pg empty/null", 'a,b,c\n1,,""\n', 3, ["1", "", ""]],
  [".tab file", " a\tb\n", 2, [" a", "b"], "x.tab"],
];

describe("files as people write them", () => {
  it.each(FILES)("%s", (_name, text, columns, last, path = "a.csv") => {
    const { table, notice } = readCsv(text, path);
    const rows = table ? Array.from({ length: table.rows }, (_, row) => table.row(row)) : [[notice]];
    expect([table?.columns ?? 0, rows.filter((row) => row.join("")).at(-1)]).toEqual([columns, last]);
  });
});

/** The same numbers each time, so that a file that fails can be looked at again. */
function numbers(seed: number) {
  return (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

type Next = ReturnType<typeof numbers>;
const two = (next: Next) => String(10 + next(90));
const three = (next: Next) => String(100 + next(900));
const oneOf = (...values: string[]) => (next: Next) => values[next(values.length)];

/** What a column holds, by the decimal sign `c` and the sign `t` between thousands. */
const KINDS: Record<string, ((next: Next, c: string, t: string) => string)[]> = {
  plain: [(next) => String(next(9999)), oneOf("Ann", "Rome", "open", "x"), (next) => `2026-01-${two(next)}`, (next) => `${two(next)}.01.2026`, (next, c) => `-${next(900)}${c}${two(next)}`, oneOf("", "x")],
  currency: [(next, c) => `${next(90)}${c}${two(next)} €`, (next, c, t) => `${1 + next(9)}${t}${three(next)}${c}${two(next)} €`, (next, c) => `${next(90)}${c}${two(next)}€`, (next) => `$${1 + next(9)},${three(next)}`, (next, c) => `CHF ${next(900)}${c}${two(next)}`],
  units: [(next, c) => `${next(90)}${c}${next(9)} kg`, (next, c) => `${next(90)}${c}${next(9)} %`, (next, c) => `${next(90)}${c}${next(9)}°C`, (next) => `${1 + next(9)},${three(next)} people`, (next, c) => `10:${two(next)}:00${c}${three(next)}`],
  names: [oneOf("Müller,Hans", "Schmidt,Eva", "Lee,Ann"), oneOf("Müller, Hans", "O'Neil, Pat"), oneOf("1 Main St, Troy", "2 Oak Ave"), oneOf("Boston,MA", "Troy,NY")],
};
const NAMES = ["id", "name", "note", "city", "Netto", "Brutto", "Preis, netto"];
const TITLES = ["Report for Q3", "Export 01.02.2026"];

const quoted = (cell: string, separator: string) => (cell.includes(separator) ? `"${cell}"` : cell);

function generate(next: Next, separator: string, kind: string, header: boolean, title: string | null) {
  const signs = separator === "," ? [".", ","] : [",", "."];
  const kinds = [...KINDS[kind], ...(next(2) ? KINDS.plain : [])];
  const columns = Array.from({ length: separator ? 2 + next(5) : 1 }, () => (separator ? kinds : KINDS[kind])[next(separator ? kinds.length : KINDS[kind].length)]);
  const start = next(6);
  const rows = Array.from({ length: 2 + next(12) }, () => columns.map((column) => column(next, signs[0], signs[1])));
  if (header) rows.unshift(columns.map((_, column) => NAMES[(start + column) % (separator ? 7 : 6)]));
  const lines = rows.map((row) => row.map((cell) => (separator ? quoted(cell, separator) : cell)).join(separator));
  return { text: [...(title ? [title] : []), ...lines, ""].join("\n"), rows: [...(title ? [[title]] : []), ...rows] };
}

describe("generated files", () => {
  const read = (text: string) => {
    const { table } = readCsv(text, "a.csv");
    return table && Array.from({ length: table.rows }, (_, row) => [...table.row(row)]);
  };
  const separators = [["commas", ","], ["semicolons", ";"], ["tabs", "\t"]];
  const groups = separators.flatMap(([name, separator]) => Object.keys(KINDS).map((kind) => [name, kind, separator] as const));

  it.each(groups)("with %s and %s are split right, with a header and without", (_name, kind, separator) => {
    const next = numbers(1);
    for (let file = 0; file < 300; file++) {
      const { text, rows } = generate(next, separator, kind, file % 2 === 0, null);
      expect(read(text), text).toEqual(rows);
    }
  });

  it.each(groups)("with %s and %s below a title are split right or not at all", (_name, kind, separator) => {
    const next = numbers(2);
    let right = 0;
    for (let file = 0; file < 300; file++) {
      const title = TITLES[file % 2];
      const { text, rows } = generate(next, separator, kind, file % 3 > 0, title);
      const seen = read(text);
      const isWhole = seen!.every((row) => row.length === 1);
      if (!isWhole) expect(seen, text).toEqual(rows);
      right += Number(!isWhole);
    }
    // In doubt a file stays whole: names below names, for example.
    expect(right).toBeGreaterThan(kind === "names" ? 100 : 200);
  });

  it.each(Object.keys(KINDS))("with one column of %s stay in one below their header", (kind) => {
    const next = numbers(3);
    for (let file = 0; file < 300; file++) {
      const { text, rows } = generate(next, "", kind, true, null);
      expect(read(text), text).toEqual(rows);
    }
  });
});
