/**
 * Statement-aware, streaming SQL dump scanner used by database restores.
 *
 * A restore has to drop or rewrite a few statements of a dump (GTID settings,
 * DEFINER clauses, statements an older PostgreSQL rejects…). A line filter such
 * as `sed` cannot tell a statement from row data, a multi-line string or a
 * function body, so it also changed user data. This scanner follows the SQL
 * lexical rules of `psql` / `mysql` (strings, quoted names, comments, dollar
 * quotes, COPY blocks, DELIMITER) and only hands the *beginning of a statement*
 * to the caller; everything else passes through byte for byte.
 *
 * Memory is bounded: a statement is held until it ends or reaches its head
 * limit, then the rest is passed through.
 */
import { Transform, Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip } from 'zlib';
import { openRestoreInput, type RestoreArtifactInput } from '@/lib/backup/restore-input';

export type SqlDialect = 'postgres' | 'mysql';

/** `undefined` keeps the statement, `null` drops it, a Buffer replaces what was held. */
export type StatementDecision = Buffer | null | undefined;

export type StatementHandler = {
  /** `head` is the whole statement (with its delimiter) when `complete`. */
  statement: (head: Buffer, complete: boolean) => StatementDecision;
  /** Length in bytes of every finished statement, delimiter included. */
  end?: (length: number) => void;
};

const HEAD_LIMIT = 64 * 1024;
/** COPY column lists and CREATE TABLE bodies must be seen whole. */
const WIDE_HEAD_LIMIT = 1024 * 1024;
/** Enough for "INSERT INTO `name` (…" without holding the rows. */
const INSERT_HEAD_LIMIT = 512;
const MAX_DOLLAR_TAG = 256;
const MAX_DELIMITER_LINE = 1024;

const EMPTY = Buffer.alloc(0);
const COPY_END = Buffer.from('\n\\.');

const NL = 10;
const CR = 13;
const DQUOTE = 34;
const HASH = 35;
const DOLLAR = 36;
const SQUOTE = 39;
const LPAREN = 40;
const RPAREN = 41;
const STAR = 42;
const PLUS = 43;
const DASH = 45;
const SLASH = 47;
const BANG = 33;
const UPPER_E = 69;
const UPPER_M = 77;
const BACKSLASH = 92;
const BACKTICK = 96;
const LOWER_E = 101;

/** Character that can be part of an unquoted identifier (`$` included). */
function isIdentByte(c: number): boolean {
  return (
    (c >= 97 && c <= 122) ||
    (c >= 65 && c <= 90) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === DOLLAR ||
    c >= 128
  );
}

type Mode = 'between' | 'line' | 'statement' | 'copy';
type Lex = 'code' | 'quote' | 'dollar' | 'line-comment' | 'block-comment';

export class SqlStatementScanner {
  private carry: Buffer = EMPTY;
  private mode: Mode = 'between';
  private lex: Lex = 'code';
  private quote = 0;
  private quoteEscapes = false;
  private skipNext = false;
  private commentDepth = 0;
  private dollarTag: Buffer = EMPTY;
  private parens = 0;
  private delimiter: Buffer = Buffer.from(';');
  private noBackslashEscapes = false;
  private ansiQuotes = false;
  /** Last two bytes consumed before the current buffer. */
  private before1 = 0;
  private before2 = 0;

  private holding = false;
  private dropping = false;
  private head: Buffer[] = [];
  private headLength = 0;
  private statementLength = 0;
  private copyFollows = false;
  private copyUnfinished = false;

  constructor(
    private readonly dialect: SqlDialect,
    private readonly handler: StatementHandler,
    private readonly emit: (chunk: Buffer) => void
  ) {}

  push(chunk: Buffer): void {
    this.run(this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk, false);
  }

  finish(): { unfinishedCopy: boolean } {
    const rest = this.carry;
    this.carry = EMPTY;
    this.run(rest, true);
    if (this.mode === 'statement') this.endStatement();
    return { unfinishedCopy: this.copyUnfinished };
  }

  private consume(buf: Buffer, from: number, to: number): void {
    if (to <= from) return;
    const slice = buf.subarray(from, to);
    if (this.mode === 'statement') {
      this.statementLength += slice.length;
      if (this.dropping) return;
      if (this.holding) {
        this.head.push(slice);
        this.headLength += slice.length;
        return;
      }
    }
    this.emit(slice);
  }

  private decide(complete: boolean): void {
    if (!this.holding) return;
    const head = this.head.length === 1 ? this.head[0]! : Buffer.concat(this.head);
    this.head = [];
    this.headLength = 0;
    this.holding = false;
    if (complete) {
      if (this.dialect === 'postgres') {
        this.copyFollows =
          startsWithWord(head, 'COPY') &&
          /\sFROM\s+stdin\b[^;]*;$/i.test(
            head.subarray(Math.max(0, head.length - 256)).toString('latin1')
          );
      } else {
        this.trackSqlMode(head);
      }
    }
    const decision = this.handler.statement(head, complete);
    if (decision === null) {
      this.dropping = true;
      return;
    }
    const out = decision ?? head;
    if (out.length > 0) this.emit(out);
  }

  /** Routine bodies are dumped under the sql_mode they were created with. */
  private trackSqlMode(head: Buffer): void {
    if (head.length > 4096) return;
    const match = /\bSET\s+sql_mode\s*=\s*(?:'([^']*)'|@)/i.exec(head.toString('latin1'));
    if (!match) return;
    const mode = (match[1] ?? '').toUpperCase();
    this.noBackslashEscapes = mode.includes('NO_BACKSLASH_ESCAPES');
    this.ansiQuotes = mode.includes('ANSI_QUOTES');
  }

  private headLimit(): number {
    const first = this.head[0];
    if (!first) return HEAD_LIMIT;
    const start = this.headLength === first.length ? first : Buffer.concat(this.head);
    if (startsWithWord(start, 'INSERT')) return INSERT_HEAD_LIMIT;
    if (startsWithWord(start, 'COPY') || startsWithWord(start, 'CREATE')) {
      return WIDE_HEAD_LIMIT;
    }
    return HEAD_LIMIT;
  }

  private endStatement(): void {
    this.decide(true);
    this.handler.end?.(this.statementLength);
    this.mode = this.copyFollows ? 'copy' : 'between';
    this.copyFollows = false;
    this.dropping = false;
    this.lex = 'code';
  }

  private startStatement(): void {
    this.mode = 'statement';
    this.lex = 'code';
    this.holding = true;
    this.dropping = false;
    this.head = [];
    this.headLength = 0;
    this.statementLength = 0;
    this.parens = 0;
    this.skipNext = false;
  }

  private run(buf: Buffer, final: boolean): void {
    const n = buf.length;
    let i = 0;
    this.carry = EMPTY;
    while (i < n) {
      let next: number;
      let stuck = false;
      if (this.mode === 'between') {
        next = this.scanBetween(buf, i, final);
        if (next < 0) {
          next = i;
          stuck = true;
        }
      } else if (this.mode === 'line') {
        const nl = buf.indexOf(NL, i);
        next = nl < 0 ? n : nl + 1;
        this.consume(buf, i, next);
        if (nl >= 0) this.mode = 'between';
      } else if (this.mode === 'copy') {
        [next, stuck] = this.scanCopy(buf, i, final);
      } else {
        const result = this.scanStatement(buf, i, final);
        next = result.next;
        stuck = result.stuck;
        this.consume(buf, i, next);
        if (result.ended) this.endStatement();
      }
      if (next > i) {
        this.before2 = next >= 2 ? buf[next - 2]! : this.before1;
        this.before1 = buf[next - 1]!;
      }
      i = next;
      if (stuck) {
        this.carry = Buffer.from(buf.subarray(i));
        break;
      }
    }
    if (this.mode === 'statement' && this.holding && this.headLength >= INSERT_HEAD_LIMIT) {
      if (this.headLength >= this.headLimit()) this.decide(false);
    }
  }

  /** Between statements: whitespace, comments, client commands. -1 = need more bytes. */
  private scanBetween(buf: Buffer, start: number, final: boolean): number {
    const n = buf.length;
    let i = start;
    while (i < n && buf[i]! <= 32) i += 1;
    if (i > start) {
      this.consume(buf, start, i);
      return i;
    }
    const c = buf[i]!;
    if (c === DASH) {
      if (i + 1 >= n && !final) return -1;
      if (buf[i + 1] === DASH) {
        this.mode = 'line';
        return i;
      }
    }
    if (this.dialect === 'mysql') {
      if (c === HASH) {
        this.mode = 'line';
        return i;
      }
      if (c === 68 || c === 100) {
        if (n - i < 10 && !final) return -1;
        if (/^delimiter\s/i.test(buf.subarray(i, i + 10).toString('latin1'))) {
          const nl = buf.indexOf(NL, i);
          if (nl < 0 && !final && n - i < MAX_DELIMITER_LINE) return -1;
          const end = nl < 0 ? n : nl;
          const value = buf.subarray(i + 10, end).toString('latin1').trim();
          if (value) this.delimiter = Buffer.from(value, 'latin1');
          this.mode = 'line';
          return i;
        }
      }
    } else if (c === BACKSLASH) {
      // psql meta-command (`\restrict`, `\connect`): one line.
      this.mode = 'line';
      return i;
    }
    this.startStatement();
    return i;
  }

  private scanCopy(buf: Buffer, start: number, final: boolean): [number, boolean] {
    const n = buf.length;
    let i = start;
    for (;;) {
      const at = buf.indexOf(COPY_END, i);
      if (at < 0) {
        const keep = final ? n : Math.max(start, n - (COPY_END.length - 1));
        this.consume(buf, start, keep);
        if (final) this.copyUnfinished = true;
        return [keep, !final];
      }
      const after = at + COPY_END.length;
      if (after >= n && !final) {
        this.consume(buf, start, at);
        return [at, true];
      }
      if (after >= n || buf[after] === NL || buf[after] === CR) {
        this.consume(buf, start, after);
        this.mode = 'between';
        return [after, false];
      }
      i = after;
    }
  }

  /** Advance inside a statement until it ends, the buffer ends, or a token is cut. */
  private scanStatement(
    buf: Buffer,
    start: number,
    final: boolean
  ): { next: number; ended: boolean; stuck: boolean } {
    const n = buf.length;
    const pg = this.dialect === 'postgres';
    const delimiter = this.delimiter;
    const d0 = delimiter[0]!;
    let i = start;
    const more = (at: number) => ({ next: at, ended: false, stuck: true });

    while (i < n) {
      if (this.lex === 'code') {
        const c = buf[i]!;
        if (c === d0 && (!pg || this.parens <= 0)) {
          if (delimiter.length === 1) return { next: i + 1, ended: true, stuck: false };
          if (i + delimiter.length > n && !final) return more(i);
          if (buf.subarray(i, i + delimiter.length).equals(delimiter)) {
            return { next: i + delimiter.length, ended: true, stuck: false };
          }
        }
        // Letters, digits, spaces: nothing to track.
        if (c > BACKSLASH && c !== BACKTICK) {
          i += 1;
          continue;
        }
        switch (c) {
          case SQUOTE: {
            const p1 = i >= 1 ? buf[i - 1]! : this.before1;
            if (!pg) {
              this.quoteEscapes = !this.noBackslashEscapes;
            } else if (p1 !== SQUOTE) {
              // `E'…'` has backslash escapes; `''` inside a string keeps the mode.
              const p2 = i >= 2 ? buf[i - 2]! : i === 1 ? this.before1 : this.before2;
              this.quoteEscapes = (p1 === UPPER_E || p1 === LOWER_E) && !isIdentByte(p2);
            }
            this.quote = SQUOTE;
            this.lex = 'quote';
            i += 1;
            break;
          }
          case DQUOTE:
            this.quote = DQUOTE;
            this.quoteEscapes = !pg && !this.noBackslashEscapes && !this.ansiQuotes;
            this.lex = 'quote';
            i += 1;
            break;
          case BACKTICK:
            if (!pg) {
              this.quote = BACKTICK;
              this.quoteEscapes = false;
              this.lex = 'quote';
            }
            i += 1;
            break;
          case LPAREN:
            this.parens += 1;
            i += 1;
            break;
          case RPAREN:
            this.parens -= 1;
            i += 1;
            break;
          case HASH:
            if (!pg) this.lex = 'line-comment';
            i += 1;
            break;
          case DASH: {
            if (i + (pg ? 1 : 2) >= n && !final) return more(i);
            const third = buf[i + 2];
            if (buf[i + 1] === DASH && (pg || third === undefined || third <= 32)) {
              this.lex = 'line-comment';
              i += 2;
            } else {
              i += 1;
            }
            break;
          }
          case SLASH: {
            if (i + (pg ? 1 : 3) >= n && !final) return more(i);
            if (buf[i + 1] !== STAR) {
              i += 1;
              break;
            }
            const third = buf[i + 2];
            // Version comments and hints are SQL for the server, not comments.
            const executable =
              !pg &&
              (third === BANG || third === PLUS || (third === UPPER_M && buf[i + 3] === BANG));
            if (!executable) {
              this.lex = 'block-comment';
              this.commentDepth = 1;
            }
            i += 2;
            break;
          }
          case DOLLAR: {
            const p1 = i >= 1 ? buf[i - 1]! : this.before1;
            if (!pg || isIdentByte(p1)) {
              i += 1;
              break;
            }
            let j = i + 1;
            while (j < n && buf[j] !== DOLLAR && isIdentByte(buf[j]!)) j += 1;
            if (j >= n && !final && j - i < MAX_DOLLAR_TAG) return more(i);
            const first = buf[i + 1] ?? 0;
            if (buf[j] === DOLLAR && !(first >= 48 && first <= 57)) {
              this.dollarTag = Buffer.from(buf.subarray(i, j + 1));
              this.lex = 'dollar';
              i = j + 1;
            } else {
              i += 1;
            }
            break;
          }
          default:
            i += 1;
        }
      } else if (this.lex === 'quote') {
        if (this.skipNext) {
          this.skipNext = false;
          i += 1;
          continue;
        }
        const q = this.quote;
        if (!this.quoteEscapes) {
          const at = buf.indexOf(q, i);
          if (at < 0) return { next: n, ended: false, stuck: false };
          this.lex = 'code';
          i = at + 1;
          continue;
        }
        while (i < n) {
          const c = buf[i]!;
          if (c === BACKSLASH) {
            i += 2;
            continue;
          }
          i += 1;
          if (c === q) {
            this.lex = 'code';
            break;
          }
        }
        if (i > n) {
          this.skipNext = true;
          i = n;
        }
      } else if (this.lex === 'dollar') {
        const at = buf.indexOf(this.dollarTag, i);
        if (at < 0) {
          if (final) return { next: n, ended: false, stuck: false };
          const keep = Math.max(i, n - (this.dollarTag.length - 1));
          return more(keep);
        }
        this.lex = 'code';
        i = at + this.dollarTag.length;
      } else if (this.lex === 'line-comment') {
        const nl = buf.indexOf(NL, i);
        if (nl < 0) return { next: n, ended: false, stuck: false };
        this.lex = 'code';
        i = nl + 1;
      } else {
        while (i < n) {
          const c = buf[i]!;
          if (c !== STAR && c !== SLASH) {
            i += 1;
            continue;
          }
          if (i + 1 >= n && !final) return more(i);
          if (c === STAR && buf[i + 1] === SLASH) {
            i += 2;
            this.commentDepth -= 1;
            if (this.commentDepth <= 0) {
              this.lex = 'code';
              break;
            }
          } else if (pg && c === SLASH && buf[i + 1] === STAR) {
            this.commentDepth += 1;
            i += 2;
          } else {
            i += 1;
          }
        }
      }
    }
    return { next: n, ended: false, stuck: false };
  }
}

function startsWithWord(head: Buffer, word: string): boolean {
  return (
    head.length > word.length &&
    head[word.length]! <= 32 &&
    head.subarray(0, word.length).toString('latin1').toUpperCase() === word
  );
}

const PG_NAME = String.raw`(?:"(?:[^"]|"")*"|[A-Za-z_\x80-\xff][\w$\x80-\xff]*)`;
const PG_ATTACH_INDEX_RE = new RegExp(
  String.raw`^ALTER INDEX ${PG_NAME}\.${PG_NAME} ATTACH PARTITION (${PG_NAME}\.${PG_NAME});$`
);
const PG_DROP_CONSTRAINT_RE = new RegExp(
  String.raw`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${PG_NAME})\.${PG_NAME} DROP CONSTRAINT (?:IF EXISTS )?(${PG_NAME});$`
);
const PG_DROP_INDEX_RE = new RegExp(
  String.raw`^DROP INDEX (?:IF EXISTS )?(${PG_NAME}\.${PG_NAME});$`
);

/**
 * PostgreSQL statements a restore must not send:
 * - `SET transaction_timeout` (pg_dump 17+): unknown to PostgreSQL 16 and older.
 * - top-level `BEGIN;` / `COMMIT;` around large objects: they would end the
 *   restore's own transaction halfway and commit a partial load.
 * - drops of indexes/constraints attached to a partitioned parent: PostgreSQL
 *   refuses them ("cannot drop inherited constraint"), and dropping the parent
 *   and the partition a few statements later removes them anyway.
 */
export function decidePostgresStatement(
  head: Buffer,
  complete: boolean,
  attachedIndexes: ReadonlySet<string>
): StatementDecision {
  if (!complete || head.length > 4096) return undefined;
  const text = head.toString('latin1');
  if (/^(?:BEGIN|COMMIT)\s*;$/.test(text)) return null;
  if (/^SET transaction_timeout\s*=/.test(text)) return null;
  if (attachedIndexes.size === 0) return undefined;
  const constraint = PG_DROP_CONSTRAINT_RE.exec(text);
  if (constraint && attachedIndexes.has(`${constraint[1]}.${constraint[2]}`)) return null;
  const index = PG_DROP_INDEX_RE.exec(text);
  if (index && attachedIndexes.has(index[1]!)) return null;
  return undefined;
}

const MYSQL_ACCOUNT_PART = String.raw`(?:\x60(?:[^\x60]|\x60\x60)*\x60|'(?:[^']|'')*')`;
/**
 * `CREATE … DEFINER=` before the object keyword, including the forms split over
 * version comments: a `CREATE` comment followed by a separate
 * `DEFINER=… SQL SECURITY …` comment.
 */
const MYSQL_DEFINER_RE = new RegExp(
  String.raw`^((?:\s+|/\*M?!\d*|\*/|(?:CREATE|ALTER|OR|REPLACE|AGGREGATE)\b|ALGORITHM\s*=\s*\w+)+)DEFINER\s*=\s*${MYSQL_ACCOUNT_PART}(?:\s*@\s*${MYSQL_ACCOUNT_PART})?[ \t]*`,
  'i'
);
const MYSQL_GTID_RE =
  /^SET\s+(?:@@GLOBAL\.GTID_PURGED\s*=|@@SESSION\.SQL_LOG_BIN\s*=|@MYSQLDUMP_TEMP_LOG_BIN\s*=)/i;

/**
 * MySQL/MariaDB statements changed on restore:
 * - `GTID_PURGED` / `SQL_LOG_BIN`: refused by the server the dump came from, and
 *   they would hide the restore from its replicas.
 * - `DEFINER=`: needs SUPER; without it objects belong to the restoring user.
 *   `SQL SECURITY …` is kept.
 */
export function decideMysqlStatement(head: Buffer): StatementDecision {
  if (startsWithWord(head, 'INSERT')) return undefined;
  const text = head.toString('latin1');
  if (MYSQL_GTID_RE.test(text)) return null;
  const definer = MYSQL_DEFINER_RE.exec(text);
  if (definer && /\b(?:CREATE|ALTER)\b/i.test(definer[1]!)) {
    return Buffer.from(definer[1]! + text.slice(definer[0].length), 'latin1');
  }
  return undefined;
}

export type SqlDumpAnalysis = {
  /** Decompressed size. */
  rawBytes: number;
  /** Longest single statement (MySQL sends each one as a packet). */
  maxStatementBytes: number;
  /** Indexes attached to a partitioned parent index (`schema.index`, as dumped). */
  attachedIndexes: Set<string>;
  /** The dump ends inside a COPY block. */
  unfinishedCopy: boolean;
  /** Tables whose rows a MariaDB client dumped with values for generated columns. */
  generatedColumnInserts: string[];
  /** First bytes of the dump (client and server versions). */
  header: string;
};

/**
 * Read a whole dump once: proves the gzip is complete (nothing has touched the
 * target yet) and collects what the load pass needs to know in advance.
 */
export async function analyzeSqlDump(
  input: RestoreArtifactInput,
  dialect: SqlDialect,
  signal?: AbortSignal
): Promise<SqlDumpAnalysis> {
  signal?.throwIfAborted();
  const analysis: SqlDumpAnalysis = {
    rawBytes: 0,
    maxStatementBytes: 0,
    attachedIndexes: new Set(),
    unfinishedCopy: false,
    generatedColumnInserts: [],
    header: '',
  };
  let generatedTable: string | null = null;
  const scanner = new SqlStatementScanner(
    dialect,
    {
      statement(head, complete) {
        if (dialect === 'postgres') {
          if (complete && startsWithWord(head, 'ALTER') && head.length <= 4096) {
            const attached = PG_ATTACH_INDEX_RE.exec(head.toString('latin1'));
            if (attached) analysis.attachedIndexes.add(attached[1]!);
          }
          return undefined;
        }
        if (startsWithWord(head, 'CREATE')) {
          const text = head.toString('latin1');
          const table = /^CREATE TABLE (?:IF NOT EXISTS )?(`(?:[^`]|``)*`)/i.exec(text);
          generatedTable =
            table && /^\s+`.*\sGENERATED ALWAYS AS \(/m.test(text) ? table[1]! : null;
        } else if (generatedTable && startsWithWord(head, 'INSERT')) {
          const insert = /^INSERT\s+(?:IGNORE\s+)?INTO (`(?:[^`]|``)*`) VALUES/i.exec(
            head.subarray(0, INSERT_HEAD_LIMIT).toString('latin1')
          );
          if (insert && insert[1] === generatedTable) {
            analysis.generatedColumnInserts.push(
              Buffer.from(generatedTable.slice(1, -1), 'latin1').toString('utf8')
            );
            generatedTable = null;
          }
        }
        return undefined;
      },
      end(length) {
        if (length > analysis.maxStatementBytes) analysis.maxStatementBytes = length;
      },
    },
    () => {}
  );
  const headerParts: Buffer[] = [];
  let headerBytes = 0;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      try {
        analysis.rawBytes += chunk.length;
        if (headerBytes < 4096) {
          const part = Buffer.from(chunk.subarray(0, 4096 - headerBytes));
          headerParts.push(part);
          headerBytes += part.length;
        }
        scanner.push(chunk);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  await pipeline(
    openRestoreInput(input, signal),
    createGunzip(),
    sink,
    ...(signal ? [{ signal }] : [])
  );
  analysis.unfinishedCopy = scanner.finish().unfinishedCopy;
  analysis.header = Buffer.concat(headerParts).toString('latin1');
  return analysis;
}

export type RestoreSqlFilter = Transform & {
  /** The end marker (PostgreSQL `COMMIT`) left this stream. */
  readonly completed: boolean;
};

/**
 * Load-pass filter. `prefix` goes out first; `suffix` only after the whole input
 * was read without an error, so a cut or cancelled stream never contains it.
 */
export function createRestoreSqlFilter(options: {
  dialect: SqlDialect;
  attachedIndexes?: ReadonlySet<string>;
  prefix?: string;
  suffix?: string;
}): RestoreSqlFilter {
  const attached = options.attachedIndexes ?? new Set<string>();
  let out: Buffer[] = options.prefix ? [Buffer.from(options.prefix)] : [];
  let completed = false;
  const scanner = new SqlStatementScanner(
    options.dialect,
    {
      statement: (head, complete) =>
        options.dialect === 'postgres'
          ? decidePostgresStatement(head, complete, attached)
          : decideMysqlStatement(head),
    },
    (chunk) => out.push(chunk)
  );
  const take = (): Buffer | undefined => {
    if (out.length === 0) return undefined;
    const joined = out.length === 1 ? out[0]! : Buffer.concat(out);
    out = [];
    return joined;
  };
  const filter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        scanner.push(chunk);
        callback(null, take());
      } catch (error) {
        callback(error as Error);
      }
    },
    flush(callback) {
      try {
        scanner.finish();
        if (options.suffix) out.push(Buffer.from(options.suffix));
        completed = true;
        callback(null, take());
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  return Object.defineProperty(filter, 'completed', {
    get: () => completed,
  }) as RestoreSqlFilter;
}
