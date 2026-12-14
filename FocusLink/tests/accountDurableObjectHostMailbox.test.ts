import { createHmac } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// The Durable Object base only needs to be definable for the module to load.
// Mirrors tests/cloudflareWorkerRouting.test.ts and accountDurableObjectLiveCompletion.test.ts.
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx?: unknown, env?: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

// A non-literal specifier keeps the Account DO module out of the renderer
// tsconfig program (it depends on cloudflare:workers globals). Vitest still
// resolves it at runtime, so these tests exercise the real fetch routes.
const accountModulePath = '../cloudflare/accountDurableObject';

const ACCOUNT_ID = 'host-client-test-account';
const ACCOUNT_PUBLIC_ID = 'account-host';
const PEPPER = 'host-client-test-pepper-0123456789abcdef';
const INTERNAL_TOKEN = `internal-${'s'.repeat(40)}`;
const HOST_DEVICE_ID = 'device-host000001';
const CLIENT_DEVICE_ID = 'device-client0001';
const OTHER_CLIENT_DEVICE_ID = 'device-client0002';
const HOST_TOKEN = `fl2_${ACCOUNT_PUBLIC_ID}_host-pub-01_${'h'.repeat(40)}`;
const CLIENT_TOKEN = `fl2_${ACCOUNT_PUBLIC_ID}_client-pub-01_${'c'.repeat(40)}`;
const OTHER_CLIENT_TOKEN = `fl2_${ACCOUNT_PUBLIC_ID}_client-pub-02_${'d'.repeat(40)}`;

const ENV = {
  FOCUSLINK_ACCOUNT_ID: ACCOUNT_ID,
  FOCUSLINK_SYNC_TOKEN: INTERNAL_TOKEN,
  FOCUSLINK_DEVICE_PEPPER: PEPPER,
};

interface AccountUnderTest {
  fetch(request: Request): Promise<Response>;
}

interface AccountModule {
  FocusLinkAccount: new (ctx: unknown, env: unknown) => AccountUnderTest;
}

interface Harness {
  db: Database.Database;
  account: AccountUnderTest;
}

class SqlCursor<T> {
  constructor(private readonly result: T[]) {}

  toArray(): T[] {
    return this.result;
  }

  one(): T {
    if (this.result.length !== 1) {
      throw new Error(`expected exactly one row, received ${this.result.length}`);
    }
    return this.result[0];
  }

  [Symbol.iterator](): Iterator<T> {
    return this.result[Symbol.iterator]();
  }
}

/**
 * Minimal adapter over better-sqlite3 that honours the two cursor methods the
 * Account DO uses. Multi-statement schema batches go through db.exec; single
 * statements are prepared so bindings and result rows behave like DO SQLite.
 */
class SqlStorageShim {
  constructor(private readonly db: Database.Database) {}

  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> {
    if (bindings.length === 0 && hasMultipleStatements(query)) {
      this.db.exec(query);
      return new SqlCursor<T>([]);
    }
    const statement = this.db.prepare(query);
    if (statement.reader) {
      return new SqlCursor<T>(statement.all(...(bindings as never[])) as T[]);
    }
    statement.run(...(bindings as never[]));
    return new SqlCursor<T>([]);
  }
}

function hasMultipleStatements(query: string): boolean {
  const trimmed = query.trim();
  const withoutTrailing = trimmed.endsWith(';') ? trimmed.slice(0, -1) : trimmed;
  return withoutTrailing.includes(';');
}

function createContext(db: Database.Database) {
  return {
    storage: {
      sql: new SqlStorageShim(db),
      transactionSync<T>(callback: () => T): T {
        return db.transaction(callback)();
      },
    },
    waitUntil(_promise: Promise<unknown>): void {},
  };
}

let AccountClass: AccountModule['FocusLinkAccount'];
const openDatabases: Database.Database[] = [];

beforeAll(async () => {
  const loaded = (await import(accountModulePath)) as AccountModule;
  AccountClass = loaded.FocusLinkAccount;
});

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close();
});

function seedDevice(
  db: Database.Database,
  deviceId: string,
  devicePublicId: string,
  secret: string,
): void {
  const digest = createHmac('sha256', PEPPER).update(secret).digest('hex');
  db.prepare(
    `INSERT INTO v2_devices(
       device_id, device_public_id, account_public_id, display_name, scopes_json,
       secret_hmac, pepper_version, expires_at, last_seen_at, watermark, stale, revoked_at
     ) VALUES (?, ?, ?, ?, ?, ?, 2, ?, ?, 0, 0, NULL)`,
  ).run(
    deviceId,
    devicePublicId,
    ACCOUNT_PUBLIC_ID,
    deviceId,
    JSON.stringify(['sync:read', 'sync:write']),
    digest,
    Date.now() + 24 * 60 * 60 * 1000,
    Date.now(),
  );
}

function createHarness(): Harness {
  const db = new Database(':memory:');
  openDatabases.push(db);
  const account = new AccountClass(createContext(db), ENV);
  seedDevice(db, HOST_DEVICE_ID, 'host-pub-01', 'h'.repeat(40));
  seedDevice(db, CLIENT_DEVICE_ID, 'client-pub-01', 'c'.repeat(40));
  seedDevice(db, OTHER_CLIENT_DEVICE_ID, 'client-pub-02', 'd'.repeat(40));
  return { db, account };
}

function call(
  account: AccountUnderTest,
  path: string,
  options: {
    method?: 'GET' | 'POST';
    token?: string | null;
    body?: unknown;
  } = {},
): Promise<Response> {
  const headers = new Headers({ 'x-focuslink-account': ACCOUNT_ID });
  if (options.token !== null) {
    headers.set('x-focuslink-authorization', `Bearer ${options.token ?? HOST_TOKEN}`);
  }
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  return account.fetch(
    new Request(`https://focuslink.internal${path}`, {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  );
}

function snapshotBody(
  seq: number,
  payload: Record<string, unknown> = { tasks: [], seq },
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    hostDeviceId: HOST_DEVICE_ID,
    seq,
    publishedAt: 1_000 + seq,
    payload,
    ...overrides,
  };
}

function commandBody(
  opId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    clientDeviceId: CLIENT_DEVICE_ID,
    opId,
    kind: 'focus.pause',
    payload: { reason: opId },
    issuedAt: 2_000,
    ...overrides,
  };
}

function ackBody(cursor: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { protocolVersion: 1, hostDeviceId: HOST_DEVICE_ID, cursor, ...overrides };
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as { error?: { code?: string } };
  return body.error?.code ?? '';
}

describe('Account DO host/client mailbox snapshot', () => {
  it('overwrites the register in seq order and rejects stale or rewritten sequences', async () => {
    const { account } = createHarness();

    let response = await call(account, '/v3/host/snapshot', {
      body: snapshotBody(1, { value: 1 }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: 'stored', seq: 1 });

    response = await call(account, '/v3/host/snapshot', { body: snapshotBody(2, { value: 2 }) });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: 'stored', seq: 2 });

    response = await call(account, '/v3/host/snapshot');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      snapshot: { hostDeviceId: HOST_DEVICE_ID, seq: 2, payload: { value: 2 } },
    });

    response = await call(account, '/v3/host/snapshot', { body: snapshotBody(1, { value: 1 }) });
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe('stale_host_snapshot');

    response = await call(account, '/v3/host/snapshot', { body: snapshotBody(2, { value: 99 }) });
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe('host_snapshot_seq_conflict');

    response = await call(account, '/v3/host/snapshot', { body: snapshotBody(2, { value: 2 }) });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: 'duplicate', seq: 2 });

    response = await call(account, '/v3/host/snapshot');
    await expect(response.json()).resolves.toMatchObject({
      snapshot: { seq: 2, payload: { value: 2 } },
    });
  });

  it('serves the last snapshot from durable storage after the host restarts', async () => {
    const { db, account } = createHarness();
    await call(account, '/v3/host/snapshot', { body: snapshotBody(7, { counter: 7 }) });

    const restarted = new AccountClass(createContext(db), ENV);
    const response = await call(restarted, '/v3/host/snapshot');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      snapshot: { hostDeviceId: HOST_DEVICE_ID, seq: 7, payload: { counter: 7 } },
    });

    // The restarted host continues the sequence instead of starting over at 1.
    const next = await call(restarted, '/v3/host/snapshot', {
      body: snapshotBody(8, { counter: 8 }),
    });
    expect(next.status).toBe(200);
    const stale = await call(restarted, '/v3/host/snapshot', {
      body: snapshotBody(7, { counter: 7 }),
    });
    expect(stale.status).toBe(409);
  });

  it('lets any paired device read the snapshot but not the host queue before a host claims it', async () => {
    const { account } = createHarness();

    // No publish yet: a client can read an empty register but pull must fail closed.
    let response = await call(account, '/v3/host/snapshot', { token: CLIENT_TOKEN });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ snapshot: null });
    response = await call(account, '/v3/host/commands', { token: CLIENT_TOKEN });
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe('host_not_claimed');

    await call(account, '/v3/host/snapshot', { body: snapshotBody(3, { readable: true }) });
    response = await call(account, '/v3/host/snapshot', { token: CLIENT_TOKEN });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      snapshot: { seq: 3, payload: { readable: true } },
    });
  });
});

describe('Account DO host/client mailbox command queue', () => {
  it('appends commands idempotently and assigns strictly increasing queue positions', async () => {
    const { account } = createHarness();
    await call(account, '/v3/host/snapshot', { body: snapshotBody(1) });

    let response = await call(account, '/v3/host/commands', {
      method: 'POST',
      token: CLIENT_TOKEN,
      body: commandBody('op-00000001'),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'appended',
      commandSeq: 1,
      cursor: 'h1',
    });

    response = await call(account, '/v3/host/commands', {
      method: 'POST',
      token: CLIENT_TOKEN,
      body: commandBody('op-00000002'),
    });
    await expect(response.json()).resolves.toMatchObject({ status: 'appended', commandSeq: 2 });

    // An identical retry returns the original queue position, not a new one.
    response = await call(account, '/v3/host/commands', {
      method: 'POST',
      token: CLIENT_TOKEN,
      body: commandBody('op-00000001'),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'duplicate',
      commandSeq: 1,
      cursor: 'h1',
    });

    // Reusing the opId with a different body is rejected, not merged.
    response = await call(account, '/v3/host/commands', {
      method: 'POST',
      token: CLIENT_TOKEN,
      body: commandBody('op-00000001', { payload: { reason: 'different' } }),
    });
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe('host_command_op_reused');

    // A duplicate idempotency key must not consume the next queue position.
    response = await call(account, '/v3/host/commands', {
      method: 'POST',
      token: OTHER_CLIENT_TOKEN,
      body: commandBody('op-00000003', { clientDeviceId: OTHER_CLIENT_DEVICE_ID }),
    });
    await expect(response.json()).resolves.toMatchObject({ status: 'appended', commandSeq: 3 });
  });

  it('pages the pending queue with cursors that never move backwards', async () => {
    const { account } = createHarness();
    await call(account, '/v3/host/snapshot', { body: snapshotBody(1) });
    for (let index = 1; index <= 5; index += 1) {
      const response = await call(account, '/v3/host/commands', {
        method: 'POST',
        token: CLIENT_TOKEN,
        body: commandBody(`op-0000000${index}`),
      });
      expect(response.status).toBe(200);
    }

    const pages: Array<{ seqs: number[]; cursor: string; hasMore: boolean }> = [];
    let after: string | null = null;
    while (true) {
      const query: string = after === null ? '?limit=2' : `?after=${after}&limit=2`;
      const response = await call(account, `/v3/host/commands${query}`);
      expect(response.status).toBe(200);
      const page = (await response.json()) as {
        commands: Array<{ commandSeq: number }>;
        nextCursor: string;
        hasMore: boolean;
      };
      pages.push({
        seqs: page.commands.map((item) => item.commandSeq),
        cursor: page.nextCursor,
        hasMore: page.hasMore,
      });
      if (!page.hasMore) break;
      after = page.nextCursor;
    }

    expect(pages).toEqual([
      { seqs: [1, 2], cursor: 'h2', hasMore: true },
      { seqs: [3, 4], cursor: 'h4', hasMore: true },
      { seqs: [5], cursor: 'h5', hasMore: false },
    ]);
    const cursors = pages.map((page) => Number.parseInt(page.cursor.slice(1), 36));
    expect(cursors).toEqual([...cursors].sort((left, right) => left - right));
  });

  it('pulls pending commands and makes duplicate receipts a state no-op', async () => {
    const { db, account } = createHarness();
    await call(account, '/v3/host/snapshot', { body: snapshotBody(1) });
    for (const opId of ['op-00000001', 'op-00000002', 'op-00000003']) {
      const response = await call(account, '/v3/host/commands', {
        method: 'POST',
        token: CLIENT_TOKEN,
        body: commandBody(opId),
      });
      expect(response.status).toBe(200);
    }

    let response = await call(account, '/v3/host/commands');
    expect(response.status).toBe(200);
    const firstPull = (await response.json()) as {
      commands: Array<{ commandSeq: number; opId: string }>;
      nextCursor: string;
      hasMore: boolean;
    };
    expect(firstPull.commands.map((item) => item.commandSeq)).toEqual([1, 2, 3]);
    expect(firstPull.nextCursor).toBe('h3');
    expect(firstPull.hasMore).toBe(false);

    response = await call(account, '/v3/host/acks', { body: ackBody('h2') });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'advanced',
      acknowledged: 2,
      cursor: 'h2',
    });
    const ackedAtBeforeDuplicate = db
      .prepare('SELECT command_seq, acked_at FROM host_client_commands ORDER BY command_seq')
      .all() as Array<{ command_seq: number; acked_at: number | null }>;
    expect(ackedAtBeforeDuplicate.map((row) => row.acked_at !== null)).toEqual([true, true, false]);

    response = await call(account, '/v3/host/acks', { body: ackBody('h2') });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'duplicate',
      acknowledged: 0,
      cursor: 'h2',
    });
    const ackedAtAfterDuplicate = db
      .prepare('SELECT command_seq, acked_at FROM host_client_commands ORDER BY command_seq')
      .all() as Array<{ command_seq: number; acked_at: number | null }>;
    // Duplicate receipts must not rewrite an already recorded acknowledgement time.
    expect(ackedAtAfterDuplicate).toEqual(ackedAtBeforeDuplicate);

    // An older receipt is also a no-op and may not move the cursor back.
    response = await call(account, '/v3/host/acks', { body: ackBody('h1') });
    await expect(response.json()).resolves.toMatchObject({
      status: 'duplicate',
      acknowledged: 0,
      cursor: 'h2',
    });

    response = await call(account, '/v3/host/commands', { method: 'GET' });
    await expect(response.json()).resolves.toMatchObject({
      commands: [{ commandSeq: 3 }],
      nextCursor: 'h3',
    });

    response = await call(account, '/v3/host/acks', { body: ackBody('h3') });
    await expect(response.json()).resolves.toMatchObject({
      status: 'advanced',
      acknowledged: 1,
      cursor: 'h3',
    });

    // Passing the last issued cursor keeps the pull cursor monotonic when the queue is empty.
    response = await call(account, '/v3/host/commands?after=h3');
    await expect(response.json()).resolves.toMatchObject({
      commands: [],
      nextCursor: 'h3',
      hasMore: false,
    });
  });

  it('rejects malformed, future and non-canonical cursors instead of clamping them', async () => {
    const { account } = createHarness();
    await call(account, '/v3/host/snapshot', { body: snapshotBody(1) });

    for (const cursor of ['h9', 'h01', 'c1', 'nope']) {
      const pull = await call(account, `/v3/host/commands?after=${encodeURIComponent(cursor)}`);
      expect(pull.status, cursor).toBe(409);
      expect(await errorCode(pull)).toBe('invalid_cursor');

      const ack = await call(account, '/v3/host/acks', { body: ackBody(cursor) });
      expect(ack.status, cursor).toBe(409);
      expect(await errorCode(ack)).toBe('invalid_cursor');
    }
  });
});

describe('Account DO host/client mailbox authorization', () => {
  it('rejects a paired client that tries to publish, pull or acknowledge for the host', async () => {
    const { account } = createHarness();
    await call(account, '/v3/host/snapshot', { body: snapshotBody(1) });

    let response = await call(account, '/v3/host/snapshot', {
      method: 'POST',
      token: CLIENT_TOKEN,
      body: snapshotBody(2, { value: 2 }, { hostDeviceId: CLIENT_DEVICE_ID }),
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('host_device_mismatch');

    response = await call(account, '/v3/host/commands', { token: CLIENT_TOKEN });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('host_device_mismatch');

    response = await call(account, '/v3/host/acks', {
      token: CLIENT_TOKEN,
      body: ackBody('h0', { hostDeviceId: CLIENT_DEVICE_ID }),
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('host_device_mismatch');
  });

  it('rejects a client that claims another device and a host that appends client commands', async () => {
    const { account } = createHarness();
    await call(account, '/v3/host/snapshot', { body: snapshotBody(1) });

    let response = await call(account, '/v3/host/commands', {
      method: 'POST',
      token: CLIENT_TOKEN,
      body: commandBody('op-00000001', { clientDeviceId: OTHER_CLIENT_DEVICE_ID }),
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('device_identity_mismatch');

    response = await call(account, '/v3/host/commands', {
      method: 'POST',
      token: HOST_TOKEN,
      body: commandBody('op-00000002', { clientDeviceId: HOST_DEVICE_ID }),
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('host_cannot_append_client_command');
  });

  it('requires a valid device credential and leaves the v2 authority routes untouched', async () => {
    const { account } = createHarness();
    await call(account, '/v3/host/snapshot', { body: snapshotBody(1) });

    let response = await call(account, '/v3/host/commands', { token: null });
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('unauthenticated');

    const epoch = await call(account, '/v2/sync/epoch', { token: HOST_TOKEN });
    expect(epoch.status).toBe(200);
    await expect(epoch.json()).resolves.toMatchObject({ protocolVersion: 2 });

    // A client command does not create a v2 change or mutate v2 entities.
    await call(account, '/v3/host/commands', {
      method: 'POST',
      token: CLIENT_TOKEN,
      body: commandBody('op-00000003'),
    });
    const v2Changes = await call(account, '/v2/sync', {
      method: 'POST',
      token: HOST_TOKEN,
      body: {
        protocolVersion: 2,
        syncEpoch: 'sync-1',
        cursorEpoch: 'cursor-1',
        accountGeneration: 1,
        deviceId: HOST_DEVICE_ID,
        cursor: null,
        mutations: [],
        pullLimit: 10,
      },
    });
    expect(v2Changes.status).toBe(200);
    await expect(v2Changes.json()).resolves.toMatchObject({ changes: [] });
  });
});
