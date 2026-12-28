/** A write failed, and so did asking whether it had been made after all. */
export class OutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super("The database did not say whether a write was made.", { cause });
    this.name = "OutcomeUnknownError";
  }
}

/**
 * D1 can make a write and lose the connection before it says so, which looks
 * just like a write that failed. Before anything is undone or tried again, look
 * for the row by the ID it was to have. Returns it, or throws the write's error
 * if there is none, or an OutcomeUnknownError if looking failed as well.
 */
export async function writtenAfterAll<Row>(
  error: unknown,
  find: () => PromiseLike<Row[]>,
): Promise<Row> {
  let row: Row | undefined;
  try {
    [row] = await find();
  } catch {
    throw new OutcomeUnknownError(error);
  }
  if (!row) throw error;
  return row;
}
