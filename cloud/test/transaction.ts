/** A Durable Object's `transactionSync` on the tests' in-memory SQLite: a throw undoes every write. */
export const transactionSync = (db: { exec(sql: string): unknown }) => <T>(work: () => T): T => {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
};
