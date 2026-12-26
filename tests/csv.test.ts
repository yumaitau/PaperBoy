import { expect, test } from "bun:test";
import { parseContactCsv, parseCsvTable } from "../src/lib/audience-core";
import { parseSuppressionCsv } from "../src/lib/suppression-core";

const refusal = (read: () => unknown): string => {
  try {
    read();
  } catch (error) {
    return (error as { issues: { field: string; message: string }[] }).issues
      .map(({ field, message }) => `${field}: ${message}`)
      .join("\n");
  }
  return "read";
};

test("lists saved by spreadsheets in other countries are read", () => {
  const ann = { email: "ann@example.net", name: "Lee, Ann" };
  for (const csv of [
    'email,name\r\nann@example.net,"Lee, Ann"\r\n',
    "email;name\r\nann@example.net;Lee, Ann\r\n",
    "\uFEFFemail\tname\r\nann@example.net\tLee, Ann\r\n",
  ]) {
    expect(parseContactCsv(csv).rows, csv).toEqual([ann]);
  }
  expect(parseSuppressionCsv("reason;email\nbounced;ann@example.net\n").rows).toEqual([
    { email: "ann@example.net", reason: "bounced" },
  ]);
  // The first row decides, not a semicolon in somebody's name.
  expect(parseContactCsv("email,name\nann@example.net,Ann; Lee\n").rows[0].name).toBe("Ann; Lee");
  expect(parseCsvTable("email;first_name\nann@example.net;Ann")).toEqual([
    ["email", "first_name"],
    ["ann@example.net", "Ann"],
  ]);
});

test("the blank columns and short rows of a spreadsheet are no reason to refuse a list", () => {
  // Columns that once had something in them, and rows that end before their empty cells.
  const { inputRows, rows } = parseContactCsv(
    "email,name,,\nann@example.net,Ann,,\nbob@example.net\ncat@example.net,\nann@example.net\n",
  );
  expect(inputRows).toBe(4);
  expect(rows).toEqual([
    { email: "ann@example.net", name: "Ann" },
    { email: "bob@example.net", name: undefined },
    { email: "cat@example.net", name: null },
  ]);
  expect(parseSuppressionCsv("email,reason,\nann@example.net\nbob@example.net,bounced,\n").rows).toEqual([
    { email: "ann@example.net", reason: "manual" },
    { email: "bob@example.net", reason: "bounced" },
  ]);
});

test("a refused list says what to change in it", () => {
  const contacts = (csv: string) => refusal(() => parseContactCsv(csv));
  const suppressions = (csv: string) => refusal(() => parseSuppressionCsv(csv));

  expect(contacts("Email,Phone,Opt-out\nann@example.net,1,yes\n")).toBe(
    "csv.header: Keep only the columns email and name. The file also has “phone”, “opt-out”.",
  );
  expect(contacts("Email Address,First Name\nann@example.net,Ann\n")).toBe(
    "csv.header: No column is called email. The first row must name the columns: email, or email and name.",
  );
  expect(suppressions("email,,reason\nann@example.net,x,manual\n")).toBe(
    "csv.header: Keep only the columns email and reason. The file also has one without a name.",
  );
  // The message goes into an address bar, so it must not hold somebody's address.
  expect(contacts("ann@example.net,Ann\nbob@example.net,Bob\n")).toBe(
    "csv.header: Begin the file with a row that names the columns: email, or email and name.",
  );
  for (const read of [contacts, suppressions]) {
    expect(read("")).toContain("Begin the file with a row");
    expect(read("email\nann@example.net, Ann\n")).toMatch(
      /^csv\.(rows\.)?2: Has more values than the first row has columns\./,
    );
  }
});
