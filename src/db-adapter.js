/**
 * Converts SQLite-style positional `?` placeholders to PostgreSQL `$1, $2, ...`
 * while preserving single-quoted strings, double-quoted identifiers, comments,
 * and dollar-quoted blocks verbatim.
 */
export function convertPlaceholders(sql) {
  let out = "";
  let idx = 0;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Single-line comment: -- ... \n
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Single-quoted string literal (handles '' escapes)
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Double-quoted identifier (handles "" escapes)
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Positional placeholder
    if (ch === "?") {
      idx += 1;
      out += `$${idx}`;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function createSqliteAdapter(rawDb) {
  let txDepth = 0;

  const adapter = {
    dialect: "sqlite",
    raw: rawDb,

    async get(sql, ...params) {
      return rawDb.prepare(sql).get(...params) ?? null;
    },

    async all(sql, ...params) {
      return rawDb.prepare(sql).all(...params);
    },

    async run(sql, ...params) {
      const info = rawDb.prepare(sql).run(...params);
      return { changes: Number(info?.changes ?? 0) };
    },

    async exec(sql) {
      rawDb.exec(sql);
    },

    async tx(fn) {
      if (txDepth > 0) {
        txDepth += 1;
        try {
          return await fn(adapter);
        } finally {
          txDepth -= 1;
        }
      }
      rawDb.exec("BEGIN IMMEDIATE");
      txDepth = 1;
      try {
        const result = await fn(adapter);
        rawDb.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          rawDb.exec("ROLLBACK");
        } catch {}
        throw err;
      } finally {
        txDepth = 0;
      }
    },

    async close() {
      try {
        rawDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {}
      rawDb.close();
    },
  };

  return adapter;
}

function makePgRunner(client) {
  return {
    dialect: "postgres",

    async get(sql, ...params) {
      const res = await client.query(convertPlaceholders(sql), params);
      return res.rows[0] ?? null;
    },

    async all(sql, ...params) {
      const res = await client.query(convertPlaceholders(sql), params);
      return res.rows;
    },

    async run(sql, ...params) {
      const res = await client.query(convertPlaceholders(sql), params);
      return { changes: Number(res.rowCount ?? 0) };
    },

    async exec(sql) {
      await client.query(sql);
    },
  };
}

export function createPostgresAdapter(pool) {
  const base = makePgRunner(pool);

  return {
    ...base,
    pool,

    async tx(fn) {
      const client = await pool.connect();
      const txRunner = makePgRunner(client);
      txRunner.tx = (nestedFn) => nestedFn(txRunner);
      try {
        await client.query("BEGIN");
        const result = await fn(txRunner);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {}
        throw err;
      } finally {
        client.release();
      }
    },

    async close() {
      await pool.end();
    },
  };
}
