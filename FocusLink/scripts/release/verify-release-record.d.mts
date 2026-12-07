export interface ReleaseRecordCheck {
  name: string;
  ok: boolean;
  actual: string;
}

export interface ReleaseRecordInput {
  version: string;
  files: Record<string, string | string[] | undefined>;
  releaseDirEntries?: string[] | null;
}

export interface ReleaseRecordResult {
  ok: boolean;
  results: ReleaseRecordCheck[];
}

export function releaseDirectoryName(version: string): string;
export function evaluateReleaseRecord(input: ReleaseRecordInput): ReleaseRecordResult;
export function readReleaseRecordInput(
  repoRoot: string,
  version: string,
): ReleaseRecordInput & { releaseDirEntries: string[] | null };
