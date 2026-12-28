/** Something wrong with a CSV file, said to whoever chose the file. */
export class CsvError extends Error {
  constructor(
    message: string,
    readonly field: "csv" | "csv.header" = "csv",
  ) {
    super(message);
    this.name = "CsvError";
  }
}

export const CSV_NOT_UTF8 =
  "The file is not saved as UTF-8 text, so names could come out wrong. In Excel, choose Save As and then CSV UTF-8.";

/** Excel writes semicolons where a comma is the decimal sign. The first row tells. */
function separatorOf(csv: string): string {
  const [firstRow] = csv.split(/[\r\n]/, 1);
  if (firstRow.includes(",")) return ",";
  return [";", "\t"].find((separator) => firstRow.includes(separator)) ?? ",";
}

export function csvRows(text: string): string[][] {
  const csv = text.replace(/^\uFEFF/, "");
  const separator = separatorOf(csv);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;

  const finishField = () => {
    row.push(field);
    field = "";
    afterQuote = false;
  };
  const finishRow = () => {
    finishField();
    rows.push(row);
    row = [];
  };

  for (let index = 0; index < csv.length; index += 1) {
    const character = csv[index];
    if (quoted) {
      if (character === '"') {
        if (csv[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else field += character;
      continue;
    }

    if (character === '"') {
      if (field.length > 0 || afterQuote) throw new CsvError("Contains an invalid quoted field.");
      quoted = true;
    } else if (afterQuote && ![separator, "\r", "\n"].includes(character)) {
      throw new CsvError("Contains text after a closing quote.");
    } else if (character === separator) finishField();
    else if (character === "\n") finishRow();
    else if (character === "\r") {
      if (csv[index + 1] === "\n") index += 1;
      finishRow();
    } else field += character;
  }

  if (quoted) throw new CsvError("Contains an unterminated quoted field.");
  if (field.length > 0 || row.length > 0 || afterQuote) finishRow();
  return rows;
}

/**
 * The rows below the header with their row numbers in the file. Blank rows are
 * left out, including the ",," rows that Excel adds after deleted cells.
 */
export function csvDataRows(rows: string[][]): { cells: string[]; row: number }[] {
  return rows.flatMap((cells, index) =>
    cells.some((cell) => cell.trim().length > 0) ? [{ cells, row: index + 2 }] : [],
  );
}

/**
 * A list of addresses with at most one more column, in either order. Any other
 * column refuses the file: it might say who does not want mail.
 *
 * `extra` is undefined where the file says nothing: it has no such column, or
 * the row ends before it, as Excel ends rows whose last cells are empty.
 */
export function csvAddressList(
  text: string,
  extraColumn: string,
): { cells: { email: string; extra: string | undefined } | null; row: number }[] {
  const [header = [], ...rows] = csvRows(text);
  const names = header.map((cell) => cell.trim().toLowerCase());
  while (names.length > 0 && !names[names.length - 1]) names.pop();
  const wanted = `email, or email and ${extraColumn}`;
  if (names.length === 0 || names.some((name) => name.includes("@"))) {
    throw new CsvError(`Begin the file with a row that names the columns: ${wanted}.`, "csv.header");
  }
  const email = names.indexOf("email");
  const extra = names.indexOf(extraColumn);
  if (email === -1) {
    throw new CsvError(
      `No column is called email. The first row must name the columns: ${wanted}.`,
      "csv.header",
    );
  }
  const others = names.flatMap((name, index) =>
    index === email || index === extra ? [] : [name ? `“${name.slice(0, 40).toWellFormed()}”` : "one without a name"],
  );
  if (others.length > 0) {
    const listed = others.slice(0, 5).join(", ") + (others.length > 5 ? ` and ${others.length - 5} more` : "");
    throw new CsvError(
      `Keep only the columns email and ${extraColumn}. The file also has ${listed}.`,
      "csv.header",
    );
  }
  return csvDataRows(rows).map(({ cells, row }) => ({
    cells: cells.slice(names.length).some((cell) => cell.trim())
      ? null
      : { email: cells[email] ?? "", extra: extra === -1 ? undefined : cells[extra] },
    row,
  }));
}

/** What to say about a row with more values than the file has columns. */
export const CSV_TOO_MANY_VALUES =
  "Has more values than the first row has columns. Put a value that contains a comma in quotes.";
