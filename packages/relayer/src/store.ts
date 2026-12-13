import { Pool } from "pg";
import type { PoolClient } from "pg";

/**
 * PREPARED   stored, not (knowingly) accepted by the signer
 * SUBMITTED  accepted by the signer, not visible on Base
 * INCLUDED   visible in the contract at `latest`
 * FINALIZED  visible in the contract at `finalized`
 */
export type AnchorStatus = "PREPARED" | "SUBMITTED" | "INCLUDED" | "FINALIZED";

export interface AnchorRow {
  seq: bigint;
  blockNumber: bigint;
  blockHash: string;
  windowRoot: string;
  /** Fixed once stored: every attempt for this seq sends exactly this. */
  callData: string;
  status: AnchorStatus;
  /** Raised only after the signer reports a final failure. */
  attempt: number;
  submissionId: string | null;
  txHash: string | null;
  lastError: string | null;
  /** Do not submit before this time (back-off after a failure). */
  notBefore: Date | null;
  preparedAt: Date;
  submittedAt: Date | null;
  finalizedAt: Date | null;
}

export type NewAnchor = Pick<
  AnchorRow,
  "seq" | "blockNumber" | "blockHash" | "windowRoot" | "callData" | "preparedAt"
>;
export type AnchorPatch = Partial<
  Pick<
    AnchorRow,
    | "status"
    | "attempt"
    | "submissionId"
    | "txHash"
    | "lastError"
    | "notBefore"
    | "submittedAt"
    | "finalizedAt"
  >
>;

export interface AnchorStore {
  /** Throws if the seq is already stored. */
  insert(anchor: NewAnchor): Promise<void>;
  update(seq: bigint, patch: AnchorPatch): Promise<void>;
  get(seq: bigint): Promise<AnchorRow | null>;
  /** The row with the highest seq. */
  latest(): Promise<AnchorRow | null>;
  /** Rows not FINALIZED, ascending. */
  open(): Promise<AnchorRow[]>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS anchors (
  deployment    text        NOT NULL,
  seq           bigint      NOT NULL,
  block_number  bigint      NOT NULL,
  block_hash    text        NOT NULL,
  window_root   text        NOT NULL,
  call_data     text        NOT NULL,
  status        text        NOT NULL CHECK (status IN ('PREPARED','SUBMITTED','INCLUDED','FINALIZED')),
  attempt       integer     NOT NULL DEFAULT 0,
  submission_id text,
  tx_hash       text,
  last_error    text,
  not_before    timestamptz,
  prepared_at   timestamptz NOT NULL,
  submitted_at  timestamptz,
  finalized_at  timestamptz,
  PRIMARY KEY (deployment, seq)
);
CREATE INDEX IF NOT EXISTS anchors_open ON anchors (deployment, seq) WHERE status <> 'FINALIZED';
`;

const COLUMNS: Record<keyof AnchorPatch, string> = {
  status: "status",
  attempt: "attempt",
  submissionId: "submission_id",
  txHash: "tx_hash",
  lastError: "last_error",
  notBefore: "not_before",
  submittedAt: "submitted_at",
  finalizedAt: "finalized_at",
};

/**
 * Postgres store. Rows belong to one `deployment` (`<base chain id>:<contract>`),
 * so a redeployed contract starts its own sequence. A session advisory lock
 * makes a second relayer for the same deployment refuse to start.
 */
export class PgStore implements AnchorStore {
  private readonly pool: Pool;
  private readonly lock: PoolClient;
  private readonly deployment: string;

  private constructor(pool: Pool, lock: PoolClient, deployment: string) {
    this.pool = pool;
    this.lock = lock;
    this.deployment = deployment;
  }

  /** @param onLockLost called if the lock connection drops: the process must stop. */
  static async open(
    databaseUrl: string,
    deployment: string,
    onLockLost: (e: Error) => void,
  ): Promise<PgStore> {
    const pool = new Pool({ connectionString: databaseUrl, max: 4 });
    pool.on("error", (e) =>
      console.error(`database connection error: ${e.message}`),
    );
    let lock: PoolClient | undefined;
    try {
      lock = await pool.connect();
      lock.on("error", onLockLost);
      const { rows } = await lock.query<{ ok: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
        [`roxchain-anchor:${deployment}`],
      );
      if (!rows[0]!.ok)
        throw new Error(`another relayer is already running for ${deployment}`);
      // Two first starts at once (for different contracts) must not both create the table.
      await lock.query(
        `BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('roxchain-anchor:schema', 0)); ${SCHEMA} COMMIT;`,
      );
      return new PgStore(pool, lock, deployment);
    } catch (e) {
      lock?.release(true);
      await pool.end();
      throw e;
    }
  }

  async close(): Promise<void> {
    this.lock.release(true); // closing the connection frees the advisory lock
    await this.pool.end();
  }

  async insert(a: NewAnchor): Promise<void> {
    await this.pool.query(
      `INSERT INTO anchors (deployment, seq, block_number, block_hash, window_root, call_data, status, prepared_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'PREPARED', $7)`,
      [
        this.deployment,
        a.seq.toString(),
        a.blockNumber.toString(),
        a.blockHash,
        a.windowRoot,
        a.callData,
        a.preparedAt,
      ],
    );
  }

  async update(seq: bigint, patch: AnchorPatch): Promise<void> {
    const entries = Object.entries(patch) as [keyof AnchorPatch, unknown][];
    if (entries.length === 0) return;
    const sets = entries
      .map(([key], i) => `${COLUMNS[key]} = $${i + 3}`)
      .join(", ");
    const res = await this.pool.query(
      `UPDATE anchors SET ${sets} WHERE deployment = $1 AND seq = $2`,
      [this.deployment, seq.toString(), ...entries.map(([, value]) => value)],
    );
    if (res.rowCount !== 1) throw new Error(`anchor ${seq} is not stored`);
  }

  async get(seq: bigint): Promise<AnchorRow | null> {
    return (await this.select("AND seq = $2", [seq.toString()]))[0] ?? null;
  }

  async latest(): Promise<AnchorRow | null> {
    return (await this.select("ORDER BY seq DESC LIMIT 1"))[0] ?? null;
  }

  async open(): Promise<AnchorRow[]> {
    return this.select("AND status <> 'FINALIZED' ORDER BY seq");
  }

  private async select(
    tail: string,
    params: unknown[] = [],
  ): Promise<AnchorRow[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM anchors WHERE deployment = $1 ${tail}`,
      [this.deployment, ...params],
    );
    return rows.map((r) => ({
      seq: BigInt(r.seq),
      blockNumber: BigInt(r.block_number),
      blockHash: r.block_hash,
      windowRoot: r.window_root,
      callData: r.call_data,
      status: r.status,
      attempt: r.attempt,
      submissionId: r.submission_id,
      txHash: r.tx_hash,
      lastError: r.last_error,
      notBefore: r.not_before,
      preparedAt: r.prepared_at,
      submittedAt: r.submitted_at,
      finalizedAt: r.finalized_at,
    }));
  }
}
