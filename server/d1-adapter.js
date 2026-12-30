/**
 * Adaptor agar DatabaseSync dari node:sqlite memiliki antarmuka yang sama dengan
 * Cloudflare D1Database (.prepare().bind().first()/.all()/.run() dan .batch()).
 * Dipakai untuk mode lokal (Wi-Fi LAN / laptop) dan pengujian unit tanpa layanan luar.
 */

function normalizeParam(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

export function createNodeD1Adapter(sqliteDb) {
  function makeBoundStatement(sql, params = []) {
    const boundParams = params.map(normalizeParam);

    function execAll() {
      const stmt = sqliteDb.prepare(sql);
      const rows = stmt.all(...boundParams);
      return { results: rows, success: true, meta: { changes: rows.length } };
    }

    function execRun() {
      const stmt = sqliteDb.prepare(sql);
      const info = stmt.run(...boundParams);
      return {
        success: true,
        results: [],
        meta: {
          changes: Number(info.changes || 0),
          last_row_id: Number(info.lastInsertRowid || 0),
        },
        changes: Number(info.changes || 0),
      };
    }

    function execFirst() {
      const stmt = sqliteDb.prepare(sql);
      const row = stmt.get(...boundParams);
      return row ?? null;
    }

    return {
      _sql: sql,
      _params: boundParams,
      bind(...nextParams) {
        return makeBoundStatement(sql, nextParams);
      },
      async first() {
        return execFirst();
      },
      async all() {
        // PRAGMA / SELECT selalu mengembalikan baris; DDL/DML tanpa RETURNING mengembalikan [].
        if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql) && !/\bRETURNING\b/i.test(sql)) {
          execRun();
          return { results: [], success: true };
        }
        return execAll();
      },
      async run() {
        if (/\bRETURNING\b/i.test(sql)) return execAll();
        if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql)) {
          const r = execAll();
          return { ...r, results: r.results };
        }
        return execRun();
      },
      // Sinkron internal untuk db.batch() transaksional
      _execSync() {
        if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
          const stmt = sqliteDb.prepare(sql);
          const rows = stmt.all(...boundParams);
          return { results: rows, success: true, meta: { changes: rows.length } };
        }
        return execRun();
      },
    };
  }

  return {
    prepare(sql) {
      return makeBoundStatement(sql, []);
    },
    async batch(statements) {
      sqliteDb.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((s) => s._execSync());
        sqliteDb.exec('COMMIT');
        return results;
      } catch (err) {
        try { sqliteDb.exec('ROLLBACK'); } catch { /* abaikan */ }
        throw err;
      }
    },
  };
}
