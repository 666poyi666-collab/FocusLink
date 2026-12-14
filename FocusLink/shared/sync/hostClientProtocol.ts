/**
 * Host/client mailbox contract for the "desktop is the host, phone is the client"
 * model.
 *
 * The desktop publishes whole snapshots. The authority keeps only the newest one
 * and never asks for a revision: a publish either replaces the register or is
 * rejected as stale. Phones append commands to one queue; the host consumes them
 * in queue order and acknowledges a cursor. Entries are never edited or removed
 * by the append path, so replaying an append is idempotent by `opId`.
 *
 * This module is deliberately pure. It owns the wire shapes, validation and
 * ordering policy; storage and transport live in the Account Durable Object.
 */

export const HOST_CLIENT_PROTOCOL_VERSION = 1 as const;

/** Private Account DO routes. They are intentionally outside the retired v1/v2 namespaces. */
export const HOST_CLIENT_SNAPSHOT_PATH = '/v3/host/snapshot';
export const HOST_CLIENT_COMMANDS_PATH = '/v3/host/commands';
export const HOST_CLIENT_ACKS_PATH = '/v3/host/acks';

export const HOST_CLIENT_MAX_SNAPSHOT_BODY_BYTES = 512 * 1024;
export const HOST_CLIENT_MAX_COMMAND_BODY_BYTES = 64 * 1024;
/** Payload budgets leave room for the envelope inside the HTTP body limits above. */
export const HOST_CLIENT_MAX_SNAPSHOT_BYTES = 480 * 1024;
export const HOST_CLIENT_MAX_COMMAND_BYTES = 48 * 1024;
export const HOST_CLIENT_DEFAULT_PULL_LIMIT = 50;
export const HOST_CLIENT_MAX_PULL_LIMIT = 200;
export const HOST_CLIENT_CURSOR_PREFIX = 'h' as const;

export type HostClientJsonValue =
  null | boolean | number | string | HostClientJsonValue[] | { [key: string]: HostClientJsonValue };

/** A whole desktop register. Objects only: a snapshot is a named state, not a scalar. */
export type HostSnapshotPayload = { [key: string]: HostClientJsonValue };

export interface HostSnapshotPublishRequest {
  protocolVersion: typeof HOST_CLIENT_PROTOCOL_VERSION;
  hostDeviceId: string;
  /** Strictly increasing publisher sequence. Equal seq is only valid for an exact retry. */
  seq: number;
  publishedAt: number;
  payload: HostSnapshotPayload;
}

export interface HostSnapshotRecord {
  hostDeviceId: string;
  seq: number;
  publishedAt: number;
  payload: HostSnapshotPayload;
}

export type HostSnapshotPublishStatus = 'stored' | 'duplicate';

export interface HostSnapshotPublishResponse {
  protocolVersion: typeof HOST_CLIENT_PROTOCOL_VERSION;
  status: HostSnapshotPublishStatus;
  seq: number;
  serverTime: number;
}

export interface HostSnapshotResponse {
  protocolVersion: typeof HOST_CLIENT_PROTOCOL_VERSION;
  snapshot: HostSnapshotRecord | null;
  serverTime: number;
}

export interface HostClientCommandAppendRequest {
  protocolVersion: typeof HOST_CLIENT_PROTOCOL_VERSION;
  clientDeviceId: string;
  /** Client-generated idempotency key. Reusing it with a different body is a conflict. */
  opId: string;
  /** Namespaced command name, for example `focus.pause`. The authority never interprets it. */
  kind: string;
  payload: HostClientJsonValue;
  issuedAt: number;
}

export interface HostClientCommandRecord {
  /** Authority-assigned queue position. Strictly increasing and never reused. */
  commandSeq: number;
  opId: string;
  clientDeviceId: string;
  kind: string;
  payload: HostClientJsonValue;
  issuedAt: number;
  appendedAt: number;
}

export type HostClientCommandAppendStatus = 'appended' | 'duplicate';

export interface HostClientCommandAppendResponse {
  protocolVersion: typeof HOST_CLIENT_PROTOCOL_VERSION;
  status: HostClientCommandAppendStatus;
  opId: string;
  commandSeq: number;
  cursor: string;
  serverTime: number;
}

export interface HostClientCommandPullResponse {
  protocolVersion: typeof HOST_CLIENT_PROTOCOL_VERSION;
  commands: HostClientCommandRecord[];
  /** Queue position of the last returned command, or the requested `after` value. */
  nextCursor: string;
  hasMore: boolean;
  serverTime: number;
}

export interface HostClientAckRequest {
  protocolVersion: typeof HOST_CLIENT_PROTOCOL_VERSION;
  hostDeviceId: string;
  /** Cumulative receipt: every command up to this queue position has been processed. */
  cursor: string;
}

export type HostClientAckStatus = 'advanced' | 'duplicate';

export interface HostClientAckResponse {
  protocolVersion: typeof HOST_CLIENT_PROTOCOL_VERSION;
  status: HostClientAckStatus;
  /** Rows newly marked as acknowledged. A duplicate receipt always reports zero. */
  acknowledged: number;
  cursor: string;
  serverTime: number;
}

export interface HostSnapshotOrderState {
  hostDeviceId: string;
  seq: number;
  fingerprint: string;
}

export type HostSnapshotRejection =
  'host_device_mismatch' | 'stale_host_snapshot' | 'host_snapshot_seq_conflict';

export type HostSnapshotOrderDecision =
  | { action: 'store'; claimsHost: boolean }
  | { action: 'duplicate' }
  | { action: 'reject'; code: HostSnapshotRejection };

export type HostCommandAppendDecision = 'append' | 'duplicate' | 'op_conflict';

export type HostAckCursorDecision =
  | { status: 'advanced'; acknowledgedThrough: number }
  | { status: 'duplicate'; acknowledgedThrough: number }
  | { status: 'invalid_cursor' };

/**
 * Snapshot replacement policy.
 *
 * Last write wins only while `seq` increases. A lower seq can never roll the
 * register back; an equal seq is a retry only when the canonical body is
 * identical, otherwise the publisher reused a sequence with new content.
 */
export function decideHostSnapshotPublish(
  current: HostSnapshotOrderState | null,
  incoming: HostSnapshotPublishRequest,
): HostSnapshotOrderDecision {
  const fingerprint = fingerprintHostSnapshot(incoming);
  if (current === null) return { action: 'store', claimsHost: true };
  if (current.hostDeviceId !== incoming.hostDeviceId) {
    return { action: 'reject', code: 'host_device_mismatch' };
  }
  if (incoming.seq < current.seq) return { action: 'reject', code: 'stale_host_snapshot' };
  if (incoming.seq === current.seq) {
    return fingerprint === current.fingerprint
      ? { action: 'duplicate' }
      : { action: 'reject', code: 'host_snapshot_seq_conflict' };
  }
  return { action: 'store', claimsHost: false };
}

/** Command append idempotency. An opId is immutable once it owns a queue position. */
export function decideHostCommandAppend(
  existingFingerprint: string | null,
  incomingFingerprint: string,
): HostCommandAppendDecision {
  if (existingFingerprint === null) return 'append';
  return existingFingerprint === incomingFingerprint ? 'duplicate' : 'op_conflict';
}

/**
 * Cumulative receipt policy. A receipt can only move forward; replaying the same
 * (or an older) cursor is a no-op and never rewrites an acknowledged timestamp.
 */
export function resolveHostAckCursor(
  currentAckCursor: number,
  requestedCursor: string,
  nextCommandSeq: number,
): HostAckCursorDecision {
  if (
    !Number.isSafeInteger(currentAckCursor) ||
    currentAckCursor < 0 ||
    !Number.isSafeInteger(nextCommandSeq) ||
    nextCommandSeq < currentAckCursor
  ) {
    return { status: 'invalid_cursor' };
  }
  const requested = decodeHostClientCursor(requestedCursor, nextCommandSeq);
  if (requested === null) return { status: 'invalid_cursor' };
  if (requested <= currentAckCursor) {
    return { status: 'duplicate', acknowledgedThrough: currentAckCursor };
  }
  return { status: 'advanced', acknowledgedThrough: requested };
}

/** Canonical cursor text for a queue position. The empty queue is always `h0`. */
export function encodeHostClientCursor(commandSeq: number): string {
  if (!Number.isSafeInteger(commandSeq) || commandSeq < 0) {
    throw new RangeError('host client cursor requires a non-negative safe integer');
  }
  return `${HOST_CLIENT_CURSOR_PREFIX}${commandSeq.toString(36)}`;
}

/**
 * Parses a cursor against the highest queue position that exists. Returns null
 * for malformed, non-canonical or future cursors; callers map that to
 * `invalid_cursor` instead of silently clamping.
 */
export function decodeHostClientCursor(
  cursor: string | null,
  maximumCommandSeq: number,
): number | null {
  if (cursor === null) return 0;
  if (typeof cursor !== 'string' || !/^h[0-9a-z]+$/.test(cursor)) return null;
  const sequence = Number.parseInt(cursor.slice(1), 36);
  if (
    !Number.isSafeInteger(sequence) ||
    sequence < 0 ||
    sequence > maximumCommandSeq ||
    encodeHostClientCursor(sequence) !== cursor
  ) {
    return null;
  }
  return sequence;
}

export function parseHostClientPullLimit(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return HOST_CLIENT_DEFAULT_PULL_LIMIT;
  if (!/^[1-9]\d*$/.test(value)) return null;
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= HOST_CLIENT_MAX_PULL_LIMIT
    ? limit
    : null;
}

export function parseHostSnapshotPublishRequest(value: unknown): HostSnapshotPublishRequest | null {
  if (!isRecord(value) || !hasExactKeys(value, SNAPSHOT_PUBLISH_KEYS)) return null;
  if (
    value.protocolVersion !== HOST_CLIENT_PROTOCOL_VERSION ||
    !isDeviceId(value.hostDeviceId) ||
    !isPositiveSequence(value.seq) ||
    !isTimestamp(value.publishedAt) ||
    !isHostSnapshotPayload(value.payload) ||
    hostClientJsonByteLength(value.payload) > HOST_CLIENT_MAX_SNAPSHOT_BYTES
  ) {
    return null;
  }
  return {
    protocolVersion: HOST_CLIENT_PROTOCOL_VERSION,
    hostDeviceId: value.hostDeviceId,
    seq: value.seq,
    publishedAt: value.publishedAt,
    payload: value.payload,
  };
}

export function parseHostClientCommandAppendRequest(
  value: unknown,
): HostClientCommandAppendRequest | null {
  if (!isRecord(value) || !hasExactKeys(value, COMMAND_APPEND_KEYS)) return null;
  if (
    value.protocolVersion !== HOST_CLIENT_PROTOCOL_VERSION ||
    !isDeviceId(value.clientDeviceId) ||
    !isOperationId(value.opId) ||
    !isCommandKind(value.kind) ||
    !isHostClientJsonValue(value.payload, 0) ||
    !isTimestamp(value.issuedAt) ||
    hostClientJsonByteLength(value.payload) > HOST_CLIENT_MAX_COMMAND_BYTES
  ) {
    return null;
  }
  return {
    protocolVersion: HOST_CLIENT_PROTOCOL_VERSION,
    clientDeviceId: value.clientDeviceId,
    opId: value.opId,
    kind: value.kind,
    payload: value.payload,
    issuedAt: value.issuedAt,
  };
}

export function parseHostClientAckRequest(value: unknown): HostClientAckRequest | null {
  if (!isRecord(value) || !hasExactKeys(value, ACK_KEYS)) return null;
  if (
    value.protocolVersion !== HOST_CLIENT_PROTOCOL_VERSION ||
    !isDeviceId(value.hostDeviceId) ||
    typeof value.cursor !== 'string' ||
    value.cursor.length < 2 ||
    value.cursor.length > 64
  ) {
    return null;
  }
  return {
    protocolVersion: HOST_CLIENT_PROTOCOL_VERSION,
    hostDeviceId: value.hostDeviceId,
    cursor: value.cursor,
  };
}

/** Canonical JSON makes idempotency checks independent of property order. */
export function canonicalHostClientJson(value: HostClientJsonValue): string {
  return JSON.stringify(canonicalizeHostClientJson(value));
}

export function fingerprintHostSnapshot(
  request: Pick<HostSnapshotPublishRequest, 'hostDeviceId' | 'seq' | 'publishedAt' | 'payload'>,
): string {
  return canonicalHostClientJson({
    hostDeviceId: request.hostDeviceId,
    seq: request.seq,
    publishedAt: request.publishedAt,
    payload: request.payload,
  });
}

export function fingerprintHostClientCommand(
  request: Pick<HostClientCommandAppendRequest, 'clientDeviceId' | 'kind' | 'payload' | 'issuedAt'>,
): string {
  return canonicalHostClientJson({
    clientDeviceId: request.clientDeviceId,
    kind: request.kind,
    payload: request.payload,
    issuedAt: request.issuedAt,
  });
}

export function hostClientJsonByteLength(value: HostClientJsonValue): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

const SNAPSHOT_PUBLISH_KEYS = [
  'protocolVersion',
  'hostDeviceId',
  'seq',
  'publishedAt',
  'payload',
] as const;
const COMMAND_APPEND_KEYS = [
  'protocolVersion',
  'clientDeviceId',
  'opId',
  'kind',
  'payload',
  'issuedAt',
] as const;
const ACK_KEYS = ['protocolVersion', 'hostDeviceId', 'cursor'] as const;

function canonicalizeHostClientJson(value: HostClientJsonValue): HostClientJsonValue {
  if (Array.isArray(value)) return value.map(canonicalizeHostClientJson);
  if (value !== null && typeof value === 'object') {
    // Null-prototype target so a payload key named "__proto__" stays data instead
    // of mutating the fingerprint object's prototype.
    const sorted = Object.create(null) as { [key: string]: HostClientJsonValue };
    for (const key of Object.keys(value).sort())
      sorted[key] = canonicalizeHostClientJson(value[key]);
    return sorted;
  }
  return value;
}

function isHostSnapshotPayload(value: unknown): value is HostSnapshotPayload {
  return isRecord(value) && isHostClientJsonValue(value, 0);
}

function isHostClientJsonValue(value: unknown, depth: number): value is HostClientJsonValue {
  if (depth > 32) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) {
    return value.length <= 10_000 && value.every((item) => isHostClientJsonValue(item, depth + 1));
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    return (
      keys.length <= 1_000 &&
      keys.every(
        (key) =>
          key.length > 0 && key.length <= 200 && isHostClientJsonValue(value[key], depth + 1),
      )
    );
  }
  return false;
}

function isPositiveSequence(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}

function isTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isDeviceId(value: unknown): value is string {
  return typeof value === 'string' && /^device-[A-Za-z0-9-]{6,194}$/.test(value);
}

function isOperationId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 8 &&
    value.length <= 200 &&
    /^[A-Za-z0-9._:-]+$/.test(value)
  );
}

function isCommandKind(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 64 &&
    /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){0,3}$/.test(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    value !== null && Object.keys(value).length === keys.length && keys.every((key) => key in value)
  );
}
