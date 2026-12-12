import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { identity, readStable } from './files.js';
import { object, type HandoffEnvelope, type HandoffRequest, type HandoffScope, type HandoffCheckResult } from './model.js';

const HANDOFF_FILE_BYTES = 16 * 1024;
const unknowns = ['native-resume', 'artifact-availability', 'evidence-approval'];
type EnvelopeBody = Omit<HandoffEnvelope, 'idempotencyKey'>;

const opaqueRef = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?![\s\S])/.test(value) &&
  !/^(?:(?:sk[-_]|pk_live_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|eyJ)[A-Za-z0-9._-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16})$/.test(value);
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}(?![\s\S])/.test(value);
const expiryDate = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function artifactList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 64 && Array.from(value).every(opaqueRef);
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** Keep SW1 field order and value normalization stable across encoders. */
function envelopeBody(sessionId: string, sourceId: string, originRevision: string, resumePlan: boolean,
  { projectRef, taskId, lastReviewedEvidenceRef, artifactRefs, expiry }: HandoffRequest): EnvelopeBody {
  return {
    schemaVersion: 1, sessionId, sourceId, projectRef, taskId, lastReviewedEvidenceRef,
    artifactRefs: [...new Set(artifactRefs)].sort(), originRevision, expiry,
    capabilities: { read: true, resumePlan }, unknowns: [...unknowns],
  };
}

function bodyKey(body: EnvelopeBody): string {
  return identity('handoff-v1', JSON.stringify(body));
}

export function encodeHandoff(sessionId: string, sourceId: string, originRevision: string, resumePlan: boolean,
  request: HandoffRequest): HandoffEnvelope {
  if (![sourceId, request.projectRef, request.taskId, request.lastReviewedEvidenceRef].every(opaqueRef) ||
      !artifactList(request.artifactRefs)) throw new Error('Handoff needs opaque reference IDs without credential values');
  if (!expiryDate(request.expiry) || Date.parse(request.expiry) <= Date.now()) {
    throw new Error('Handoff requires a future UTC expiry in ISO format with milliseconds');
  }
  const body = envelopeBody(sessionId, sourceId, originRevision, resumePlan, request);
  return { ...body, idempotencyKey: bodyKey(body) };
}

/** Reject duplicate JSON member names, including escaped aliases, before trusting parsed values. */
export async function readHandoffFile(file: string): Promise<unknown> {
  const absolute = path.resolve(file);
  const bytes = await readStable(await realpath(path.dirname(absolute)), path.basename(absolute), HANDOFF_FILE_BYTES);
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value: unknown = JSON.parse(json);
  const tokens = json.match(/"(?:[^"\\]|\\[\s\S])*"|[{}:[\],]/g) ?? [];
  const objects: Set<string>[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.startsWith('"') && tokens[i + 1] === ':') {
      const key: string = JSON.parse(token);
      const properties = objects.at(-1)!;
      if (properties.has(key)) throw new Error('Duplicate handoff member');
      properties.add(key);
    }
  }
  return value;
}

type Unaccepted = Exclude<HandoffCheckResult, { status: 'accepted' }>;

export function checkHandoffEnvelope(input: unknown, scope: HandoffScope): HandoffEnvelope | Unaccepted {
  if (!object(input) || !Object.hasOwn(input, 'schemaVersion')) return { status: 'rejected', reason: 'invalid-envelope' };
  if (input.schemaVersion !== 1) return { status: 'rejected', reason: 'unsupported-version' };
  const { sessionId, sourceId, projectRef, taskId, lastReviewedEvidenceRef, artifactRefs, originRevision, expiry,
    capabilities, unknowns: declaredUnknowns, idempotencyKey } = input;
  if (!exactKeys(input, ['schemaVersion', 'sessionId', 'sourceId', 'projectRef', 'taskId', 'lastReviewedEvidenceRef',
        'artifactRefs', 'originRevision', 'expiry', 'capabilities', 'unknowns', 'idempotencyKey']) ||
      !digest(sessionId) || !digest(originRevision) || !digest(idempotencyKey) ||
      !opaqueRef(sourceId) || !opaqueRef(projectRef) || !opaqueRef(taskId) || !opaqueRef(lastReviewedEvidenceRef) ||
      !artifactList(artifactRefs) || !expiryDate(expiry) || !object(capabilities) ||
      !exactKeys(capabilities, ['read', 'resumePlan']) || capabilities.read !== true ||
      typeof capabilities.resumePlan !== 'boolean' || !Array.isArray(declaredUnknowns) ||
      declaredUnknowns.length !== unknowns.length || !unknowns.every((value, index) => declaredUnknowns[index] === value)) {
    return { status: 'rejected', reason: 'invalid-envelope' };
  }
  const body = envelopeBody(sessionId, sourceId, originRevision, capabilities.resumePlan,
    { projectRef, taskId, lastReviewedEvidenceRef, artifactRefs, expiry });
  if (artifactRefs.length !== body.artifactRefs.length || artifactRefs.some((ref, index) => ref !== body.artifactRefs[index]) ||
      bodyKey(body) !== idempotencyKey) return { status: 'rejected', reason: 'checksum-mismatch' };

  if (!opaqueRef(scope.sourceId) || !opaqueRef(scope.currentEvidenceRef) || !digest(scope.expectedKey) ||
      (scope.projectTask !== undefined && (!object(scope.projectTask) ||
        !opaqueRef(scope.projectTask.projectRef) || !opaqueRef(scope.projectTask.taskId))) ||
      (scope.seenKeys !== undefined && (!Array.isArray(scope.seenKeys) || !scope.seenKeys.every(digest)))) {
    return { status: 'rejected', reason: 'invalid-local-scope' };
  }
  if (idempotencyKey !== scope.expectedKey) return { status: 'rejected', reason: 'event-key-mismatch' };
  if (sourceId !== scope.sourceId ||
      (scope.projectTask && (projectRef !== scope.projectTask.projectRef || taskId !== scope.projectTask.taskId))) {
    return { status: 'rejected', reason: 'scope-mismatch' };
  }
  if (lastReviewedEvidenceRef !== scope.currentEvidenceRef) return { status: 'rejected', reason: 'evidence-mismatch' };
  if (Date.parse(expiry) <= Date.now()) return { status: 'rejected', reason: 'expired' };
  if (scope.seenKeys?.includes(idempotencyKey)) return { status: 'duplicate', reason: 'already-seen' };
  return { ...body, idempotencyKey };
}
