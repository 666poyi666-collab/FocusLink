import { describe, expect, it } from 'vitest';
import {
  HOST_CLIENT_DEFAULT_PULL_LIMIT,
  HOST_CLIENT_MAX_PULL_LIMIT,
  HOST_CLIENT_PROTOCOL_VERSION,
  canonicalHostClientJson,
  decideHostCommandAppend,
  decideHostSnapshotPublish,
  decodeHostClientCursor,
  encodeHostClientCursor,
  fingerprintHostClientCommand,
  fingerprintHostSnapshot,
  parseHostClientAckRequest,
  parseHostClientCommandAppendRequest,
  parseHostClientPullLimit,
  parseHostSnapshotPublishRequest,
  resolveHostAckCursor,
  type HostClientCommandAppendRequest,
  type HostSnapshotPublishRequest,
} from '../shared/sync/hostClientProtocol';

const HOST_DEVICE_ID = 'device-host000001';

function snapshot(overrides: Partial<HostSnapshotPublishRequest> = {}): HostSnapshotPublishRequest {
  return {
    protocolVersion: HOST_CLIENT_PROTOCOL_VERSION,
    hostDeviceId: HOST_DEVICE_ID,
    seq: 1,
    publishedAt: 1_000,
    payload: { tasks: [], live: null },
    ...overrides,
  };
}

function command(
  overrides: Partial<HostClientCommandAppendRequest> = {},
): HostClientCommandAppendRequest {
  return {
    protocolVersion: HOST_CLIENT_PROTOCOL_VERSION,
    clientDeviceId: 'device-client0001',
    opId: 'op-00000001',
    kind: 'focus.pause',
    payload: { reason: 'manual' },
    issuedAt: 2_000,
    ...overrides,
  };
}

describe('host snapshot publish contract', () => {
  it('accepts a whole-register publish without any revision field', () => {
    const parsed = parseHostSnapshotPublishRequest(snapshot());
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty('revision');
  });

  it('rejects revision-shaped, future-version and malformed snapshot publishes', () => {
    expect(parseHostSnapshotPublishRequest({ ...snapshot(), revision: 3 })).toBeNull();
    expect(parseHostSnapshotPublishRequest(snapshot({ seq: 0 }))).toBeNull();
    expect(
      parseHostSnapshotPublishRequest({ ...snapshot(), protocolVersion: 2 } as unknown),
    ).toBeNull();
    expect(parseHostSnapshotPublishRequest(snapshot({ payload: [] as never }))).toBeNull();
    expect(parseHostSnapshotPublishRequest(snapshot({ hostDeviceId: 'host-1' }))).toBeNull();
    expect(parseHostSnapshotPublishRequest(snapshot({ publishedAt: -1 }))).toBeNull();
  });

  it('stores the first snapshot, then only strictly newer sequences', () => {
    const first = snapshot({ seq: 1, payload: { value: 1 } });
    expect(decideHostSnapshotPublish(null, first)).toEqual({ action: 'store', claimsHost: true });

    const second = snapshot({ seq: 2, payload: { value: 2 } });
    expect(
      decideHostSnapshotPublish(
        { hostDeviceId: HOST_DEVICE_ID, seq: 1, fingerprint: fingerprintHostSnapshot(first) },
        second,
      ),
    ).toEqual({ action: 'store', claimsHost: false });

    expect(
      decideHostSnapshotPublish(
        { hostDeviceId: HOST_DEVICE_ID, seq: 2, fingerprint: fingerprintHostSnapshot(second) },
        first,
      ),
    ).toEqual({ action: 'reject', code: 'stale_host_snapshot' });
  });

  it('treats an equal seq as a retry only when the body is identical', () => {
    const current = {
      hostDeviceId: HOST_DEVICE_ID,
      seq: 2,
      fingerprint: fingerprintHostSnapshot(snapshot({ seq: 2, payload: { value: 2 } })),
    };
    expect(decideHostSnapshotPublish(current, snapshot({ seq: 2, payload: { value: 2 } }))).toEqual(
      { action: 'duplicate' },
    );
    expect(decideHostSnapshotPublish(current, snapshot({ seq: 2, payload: { value: 3 } }))).toEqual(
      { action: 'reject', code: 'host_snapshot_seq_conflict' },
    );
  });

  it('never lets another device take over an already pinned host', () => {
    const current = {
      hostDeviceId: HOST_DEVICE_ID,
      seq: 1,
      fingerprint: fingerprintHostSnapshot(snapshot()),
    };
    expect(
      decideHostSnapshotPublish(current, snapshot({ hostDeviceId: 'device-phone000001', seq: 9 })),
    ).toEqual({ action: 'reject', code: 'host_device_mismatch' });
  });

  it('fingerprints payloads independently of object property order', () => {
    const left = snapshot({ payload: { b: 2, a: 1 } });
    const right = snapshot({ payload: { a: 1, b: 2 } });
    expect(fingerprintHostSnapshot(left)).toBe(fingerprintHostSnapshot(right));
    expect(canonicalHostClientJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    // Prototype-looking keys are data, not object mutation.
    expect(canonicalHostClientJson(JSON.parse('{"__proto__":{"polluted":true},"a":1}'))).toBe(
      '{"__proto__":{"polluted":true},"a":1}',
    );
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe('client command queue contract', () => {
  it('accepts a namespaced append with an idempotency key', () => {
    expect(parseHostClientCommandAppendRequest(command())).not.toBeNull();
    expect(
      parseHostClientCommandAppendRequest({ ...command(), revision: 1 } as unknown),
    ).toBeNull();
    expect(parseHostClientCommandAppendRequest(command({ opId: 'short' }))).toBeNull();
    expect(parseHostClientCommandAppendRequest(command({ kind: 'Focus.Pause' }))).toBeNull();
    expect(
      parseHostClientCommandAppendRequest(command({ payload: undefined as never })),
    ).toBeNull();
  });

  it('appends a new opId, replays an identical body and rejects reuse with new content', () => {
    expect(decideHostCommandAppend(null, 'body-a')).toBe('append');
    expect(decideHostCommandAppend('body-a', 'body-a')).toBe('duplicate');
    expect(decideHostCommandAppend('body-a', 'body-b')).toBe('op_conflict');
  });

  it('fingerprints the command body so a timestamp change is a reuse conflict', () => {
    const first = command();
    const same = command({ payload: { reason: 'manual' } });
    expect(fingerprintHostClientCommand(first)).toBe(fingerprintHostClientCommand(same));
    expect(fingerprintHostClientCommand(first)).not.toBe(
      fingerprintHostClientCommand(command({ issuedAt: 2_001 })),
    );
    expect(fingerprintHostClientCommand(first)).not.toBe(
      fingerprintHostClientCommand(command({ kind: 'focus.resume' })),
    );
  });
});

describe('host/client cursor contract', () => {
  it('encodes queue positions in a canonical, strictly increasing base36 form', () => {
    expect(encodeHostClientCursor(0)).toBe('h0');
    expect(encodeHostClientCursor(1)).toBe('h1');
    expect(encodeHostClientCursor(35)).toBe('hz');
    expect(encodeHostClientCursor(36)).toBe('h10');
    expect(
      [0, 1, 35, 36, 1_000_000].map((seq) =>
        decodeHostClientCursor(encodeHostClientCursor(seq), 2_000_000),
      ),
    ).toEqual([0, 1, 35, 36, 1_000_000]);
  });

  it('treats a missing cursor as the start of the queue', () => {
    expect(decodeHostClientCursor(null, 10)).toBe(0);
    expect(decodeHostClientCursor(null, 0)).toBe(0);
  });

  it('rejects non-canonical, malformed and future cursors', () => {
    for (const cursor of ['', 'h', 'H1', 'h01', 'c1', 'h-1', 'h 1', 'h1x']) {
      expect(decodeHostClientCursor(cursor, 10), cursor).toBeNull();
    }
    expect(decodeHostClientCursor('h9', 8)).toBeNull();
    expect(decodeHostClientCursor('hz', 34)).toBeNull();
  });

  it('refuses to encode negative or fractional queue positions', () => {
    expect(() => encodeHostClientCursor(-1)).toThrow(RangeError);
    expect(() => encodeHostClientCursor(1.5)).toThrow(RangeError);
  });

  it('parses bounded pull limits', () => {
    expect(parseHostClientPullLimit(null)).toBe(HOST_CLIENT_DEFAULT_PULL_LIMIT);
    expect(parseHostClientPullLimit('1')).toBe(1);
    expect(parseHostClientPullLimit(String(HOST_CLIENT_MAX_PULL_LIMIT))).toBe(
      HOST_CLIENT_MAX_PULL_LIMIT,
    );
    for (const value of ['0', '-1', '1.5', 'x', String(HOST_CLIENT_MAX_PULL_LIMIT + 1)]) {
      expect(parseHostClientPullLimit(value), value).toBeNull();
    }
  });
});

describe('host acknowledgement contract', () => {
  it('advances a cumulative receipt and treats replays as no-ops', () => {
    expect(resolveHostAckCursor(0, 'h2', 5)).toEqual({
      status: 'advanced',
      acknowledgedThrough: 2,
    });
    expect(resolveHostAckCursor(2, 'h2', 5)).toEqual({
      status: 'duplicate',
      acknowledgedThrough: 2,
    });
    expect(resolveHostAckCursor(2, 'h1', 5)).toEqual({
      status: 'duplicate',
      acknowledgedThrough: 2,
    });
  });

  it('never walks an acknowledgement cursor backwards across a sequence of receipts', () => {
    let cursor = 0;
    const observed: number[] = [];
    for (const requested of ['h1', 'h3', 'h2', 'h3', 'h4']) {
      const decision = resolveHostAckCursor(cursor, requested, 4);
      if (decision.status === 'invalid_cursor') throw new Error('unexpected invalid cursor');
      cursor = decision.acknowledgedThrough;
      observed.push(cursor);
    }
    expect(observed).toEqual([1, 3, 3, 3, 4]);
    expect(observed).toEqual([...observed].sort((left, right) => left - right));
  });

  it('rejects malformed receipts and receipts for queue positions that do not exist yet', () => {
    expect(resolveHostAckCursor(0, 'h9', 8)).toEqual({ status: 'invalid_cursor' });
    expect(resolveHostAckCursor(0, 'h01', 8)).toEqual({ status: 'invalid_cursor' });
    expect(resolveHostAckCursor(0, 'nope', 8)).toEqual({ status: 'invalid_cursor' });
    expect(resolveHostAckCursor(3, 'h2', 2)).toEqual({ status: 'invalid_cursor' });
  });

  it('validates acknowledgement bodies with exact keys', () => {
    expect(
      parseHostClientAckRequest({
        protocolVersion: HOST_CLIENT_PROTOCOL_VERSION,
        hostDeviceId: HOST_DEVICE_ID,
        cursor: 'h3',
      }),
    ).not.toBeNull();
    expect(
      parseHostClientAckRequest({
        protocolVersion: HOST_CLIENT_PROTOCOL_VERSION,
        hostDeviceId: HOST_DEVICE_ID,
        cursor: 'h3',
        revision: 4,
      }),
    ).toBeNull();
    // Envelope validation accepts any bounded string; the cursor policy is what
    // rejects a non-host-client cursor, so the DO can answer 409 invalid_cursor.
    expect(
      parseHostClientAckRequest({
        protocolVersion: HOST_CLIENT_PROTOCOL_VERSION,
        hostDeviceId: HOST_DEVICE_ID,
        cursor: 'c3',
      }),
    ).not.toBeNull();
    expect(resolveHostAckCursor(0, 'c3', 8)).toEqual({ status: 'invalid_cursor' });
  });
});
