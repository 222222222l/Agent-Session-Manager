import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli-main.js';
import txcript from 'txcript';
import { builtinRegistry, AdapterRegistry, SessionStore, SessionManager, createBackup, verifyBackup, restoreBackup,
  type HandoffEnvelope, type HandoffScope } from '../src/index.js';
import { hash, identity, writeNewDirectory } from '../src/files.js';

const now = '2026-10-03T10:00:00.000Z';
function claude(id = 'shared-id', cwd = '/example/project'): string {
  return [
    { type: 'user', uuid: 'u1', parentUuid: null, sessionId: id, timestamp: now, cwd,
      message: { role: 'user', content: '修复缓存 cache invalidation' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: id, timestamp: now,
      message: { role: 'assistant', content: [{ type: 'text', text: 'I will inspect the cache.' },
        { type: 'tool_use', id: 'tool1', name: 'Read', input: { file_path: 'cache.ts' } }] } },
    { type: 'user', uuid: 'u2', parentUuid: 'a1', sessionId: id, timestamp: now,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool1', content: 'cached = false' }] } },
    { type: 'future-native-state', secret: 'retained-original-value' },
  ].map(x => JSON.stringify(x)).join('\n') + '\n';
}
function codex(): string {
  return [
    { type: 'session_meta', timestamp: now, payload: { id: 'codex-test', timestamp: now, cwd: '/example/project', cli_version: 'test' } },
    { type: 'response_item', timestamp: now, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check queue ordering' }] } },
    { type: 'response_item', timestamp: now, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Queue ordering verified' }] } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n';
}
async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'asm-test-'));
  const source = path.join(root, 'source');
  await mkdir(source);
  const store = new SessionStore(path.join(root, 'store'));
  const registry = builtinRegistry();
  const manager = new SessionManager(store, registry);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, source, store, registry, manager };
}
async function seed(ctx: Awaited<ReturnType<typeof setup>>, text = claude()) {
  await writeFile(path.join(ctx.source, 'session.jsonl'), text);
  return ctx.manager.scan({ id: 'laptop', adapterId: 'claude_code', root: ctx.source });
}

test('real txcript ingestion preserves raw bytes, tool pairing and Chinese/English search', async t => {
  const c = await setup(t);
  const original = claude();
  const report = await seed(c, original);
  assert.equal(report.imported, 1);
  assert.ok(report.diagnostics.some(d => d.code === 'unknown-records'));
  const session = c.store.list()[0]!;
  assert.equal(session.document.nativeId, 'shared-id');
  const blocks = session.document.messages.flatMap(m => m.blocks);
  assert.ok(blocks.some(b => b.type === 'tool_use' && b.id === 'tool1'));
  assert.ok(blocks.some(b => b.type === 'tool_result' && b.tool_use_id === 'tool1'));
  assert.equal((await c.manager.raw(session.id)).toString(), original);
  assert.equal((await readFile(path.join(c.source, 'session.jsonl'))).toString(), original);
  assert.equal(c.store.list({ query: '缓存' }).length, 1); // short-query fallback
  assert.equal(c.store.list({ query: 'cache invalidation' }).length, 1); // trigram index
  assert.equal(c.store.list({ query: 'never mentioned' }).length, 0);
});
test('Codex native records use the actual WASM decoder', async t => {
  const c = await setup(t);
  await writeFile(path.join(c.source, 'rollout-test.jsonl'), codex());
  assert.equal((await c.manager.scan({ id: 'codex', adapterId: 'codex', root: c.source })).imported, 1);
  assert.equal(c.store.list()[0]!.document.messages.length, 2);
  assert.equal(c.store.list({ query: 'queue' }).length, 1);
});
test('repeat scans are idempotent and source pruning does not delete archive', async t => {
  const c = await setup(t); await seed(c); await seed(c);
  assert.equal(c.store.catalog().captures.length, 1);
  assert.equal(c.store.list().length, 1);
  await rm(path.join(c.source, 'session.jsonl'));
  await c.manager.scan({ id: 'laptop', adapterId: 'claude_code', root: c.source });
  assert.equal(c.store.list().length, 1);
  assert.equal((await c.manager.raw(c.store.list()[0]!.id)).toString(), claude());
});
test('revisions remain archived while latest session projection is updated', async t => {
  const c = await setup(t); await seed(c);
  await seed(c, claude().replace('cache invalidation', 'cache refreshed'));
  assert.equal(c.store.catalog().captures.length, 2);
  assert.equal(c.store.list().length, 1);
  assert.equal(c.store.list({ query: 'cache refreshed' }).length, 1);
});
test('native IDs are scoped by source and duplicate files are explicit conflicts', async t => {
  const c = await setup(t); await seed(c);
  await c.manager.scan({ id: 'other-machine', adapterId: 'claude_code', root: c.source });
  assert.equal(c.store.list().length, 2);
  await writeFile(path.join(c.source, 'duplicate.jsonl'), claude());
  const report = await c.manager.scan({ id: 'laptop', adapterId: 'claude_code', root: c.source });
  assert.ok(report.diagnostics.some(d => d.severity === 'error' && d.message.includes('Conflicting')));
  assert.equal(c.store.list().length, 2);
});
test('partial trailing record is retained and not passed to codec', async t => {
  const c = await setup(t); const raw = claude() + '{"type":"assistant"';
  const report = await seed(c, raw);
  assert.equal(report.imported, 1);
  assert.ok(report.diagnostics.some(d => d.code === 'partial-tail'));
  assert.equal((await c.manager.raw(c.store.list()[0]!.id)).toString(), raw);
});
test('malformed interior record preserves evidence and does not replace known good session', async t => {
  const c = await setup(t); await seed(c);
  const report = await seed(c, claude() + '{broken}\n');
  assert.equal(report.imported, 0);
  assert.ok(report.diagnostics.some(d => d.severity === 'error'));
  assert.equal(c.store.list().length, 1);
  assert.equal(c.store.catalog().captures.filter(c => c.status === 'error').length, 1);
});
test('Gemini port retains array content, info records and exact tool data; new JSONL fails visibly', async t => {
  const c = await setup(t);
  await writeFile(path.join(c.source, 'session-g.json'), JSON.stringify({ sessionId: 'gemini-id', startTime: now,
    messages: [{ type: 'user', content: [{ text: '你好' }, { text: '世界' }] },
      { type: 'gemini', content: 'Done', toolCalls: [{ name: 'read_file', args: { file: 'a' }, result: 'contents' }] },
      { type: 'info', content: 'system banner' }] }));
  await writeFile(path.join(c.source, 'session-new.jsonl'), '{"sessionId":"new"}\n');
  const report = await c.manager.scan({ id: 'gemini', adapterId: 'gemini', root: c.source });
  assert.equal(report.imported, 1); assert.equal(report.captured, 2);
  assert.ok(report.diagnostics.some(d => d.message.includes('JSONL is not yet supported')));
  assert.equal(c.store.list()[0]!.document.messages.length, 3);
  assert.equal(c.store.list({ query: 'read_file' }).length, 1);
});
test('new-format plugin imports, searches and survives backup without changing core', async t => {
  const c = await setup(t);
  await c.registry.loadPlugin(path.resolve('examples/notebook-adapter.mjs'));
  await writeFile(path.join(c.source, 'example.notebook.json'), JSON.stringify({ format: 'notebook-agent/v1', key: 'novel-id', opened: now, turns: [{ speaker: 'user', body: '新产品格式已接入' }] }));
  assert.equal((await c.manager.scan({ id: 'notebook', adapterId: 'example.notebook', root: c.source })).imported, 1);
  assert.equal(c.store.list({ query: '新产品' }).length, 1);
  await createBackup(c.store, path.join(c.root, 'backup'));
  assert.equal((await verifyBackup(path.join(c.root, 'backup'))).catalog.sessions[0]!.adapterId, 'example.notebook');
});
test('registry rejects duplicate IDs, unknown ABI and incomplete capabilities', () => {
  const registry = new AdapterRegistry(); const adapter = builtinRegistry().get('simple');
  registry.register(adapter);
  assert.throws(() => registry.register(adapter), /Duplicate/);
  assert.throws(() => registry.register({ ...adapter, apiVersion: 2 as 1 }), /API version/);
  assert.throws(() => new AdapterRegistry().register({ ...adapter, capabilities: { read: true, resume: true } }), /descriptor/);
});
test('export uses real txcript conversion and new identity with loss report', async t => {
  const c = await setup(t); await seed(c);
  const session = c.store.list()[0]!;
  const out = path.join(c.root, 'converted');
  await c.manager.exportConversion(session.id, 'codex', out);
  const text = await readFile(path.join(out, 'transcript.txt'), 'utf8');
  const common = JSON.parse(txcript.toCommon(text, 'codex'));
  assert.notEqual(common.meta.id, session.document.nativeId);
  assert.ok(common.messages.some((m: { content: unknown }) => JSON.stringify(m.content).includes('修复缓存')));
  const report = JSON.parse(await readFile(path.join(out, 'report.json'), 'utf8'));
  assert.equal(report.nativeInstalled, false);
  assert.ok(report.diagnostics.some((d: { code: string }) => d.code === 'lossy-conversion'));
  await assert.rejects(c.manager.exportConversion(session.id, 'codex', out), /already exists/);
  await assert.rejects(c.manager.exportConversion(session.id, 'imaginary', path.join(c.root, 'bad')), /Unvalidated/);
});
test('resume plan uses argv, requires cwd, rejects argument-like session IDs', async t => {
  const c = await setup(t); await seed(c, claude('resume-id', c.source));
  const plan = await c.manager.resume(c.store.list()[0]!.id);
  assert.deepEqual(plan.args, ['--resume', 'resume-id']);
  assert.equal(plan.execute, false);
  await assert.rejects(c.manager.resume(c.store.list()[0]!.id, path.join(c.root, 'missing')));
  const adapter = c.registry.get('claude_code');
  assert.throws(() => adapter.planResume!({ ...c.store.list()[0]!.document, nativeId: '--help' }, c.source), /unsafe/);
});
test('backup verifies and restores into a fresh manager with identical raw evidence', async t => {
  const c = await setup(t); await seed(c);
  const backup = path.join(c.root, 'backup'); const restored = path.join(c.root, 'restored');
  await createBackup(c.store, backup);
  const verified = await verifyBackup(backup);
  assert.equal(verified.catalog.sessions.length, 1);
  await restoreBackup(backup, restored);
  const store = new SessionStore(restored);
  try {
    assert.deepEqual(store.list(), c.store.list());
    const manager = new SessionManager(store, c.registry);
    assert.equal((await manager.raw(store.list()[0]!.id)).toString(), claude());
  } finally { store.close(); }
  await assert.rejects(restoreBackup(backup, restored), /already exists/);
});
test('ASM-SW0 keeps same-ID profiles, original digests and conversion losses associated after restore', async t => {
  const c = await setup(t);
  function record(content: string): string {
    return JSON.stringify({ type: 'user', uuid: 'u1', sessionId: 'shared-id', timestamp: now, message: { role: 'user', content } });
  }
  // Golden SHA-256 values include the original line endings and the unrecognized native record.
  const profiles = [
    { id: 'alpha', raw: record('alpha') + '\r\n{"type":"future-native-state","marker":"raw-only"}\r\n',
      digest: 'c222b96d6c031b848bae0adafa16540a156b795b6e73f225f36f6d7c831b61bc',
      warnings: ['derived-view', 'lossy-conversion', 'unknown-records'] },
    { id: 'beta', raw: record('beta') + '\n',
      digest: 'cc2c1e16bad2c9ce9c0fae61f8bfafeac15543888282170bbe8b69c714e18757',
      warnings: ['derived-view', 'lossy-conversion'] },
  ];
  for (const profile of profiles) {
    const root = path.join(c.source, profile.id);
    await mkdir(root);
    await writeFile(path.join(root, 'session.jsonl'), profile.raw);
    assert.equal((await c.manager.scan({ id: profile.id, adapterId: 'claude_code', root })).imported, 1);
  }
  const backup = path.join(c.root, 'backup');
  await createBackup(c.store, backup);
  const { manifest } = await verifyBackup(backup);
  assert.deepEqual(manifest.objects.map(obj => obj.hash).sort(), profiles.map(profile => profile.digest).sort());
  await rm(c.source, { recursive: true });
  const restored = path.join(c.root, 'restored');
  await restoreBackup(backup, restored);
  const store = new SessionStore(restored);
  try {
    const manager = new SessionManager(store, c.registry);
    const sessions = store.list();
    assert.equal(sessions.length, 2);
    for (const profile of profiles) {
      const session = sessions.find(s => s.sourceId === profile.id);
      assert.ok(session);
      assert.equal(session.document.nativeId, 'shared-id');
      assert.equal(session.id, c.store.list().find(s => s.sourceId === profile.id)?.id);
      assert.deepEqual(await manager.raw(session.id), Buffer.from(profile.raw));
      const output = path.join(c.root, 'export-' + profile.id);
      await manager.exportConversion(session.id, 'codex', output);
      const report = JSON.parse(await readFile(path.join(output, 'report.json'), 'utf8'));
      assert.equal(report.sourceSessionId, session.id);
      assert.equal(report.rawHash, profile.digest);
      assert.deepEqual(report.diagnostics.map((d: { code: string }) => d.code).sort(), profile.warnings);
      const transcript = await readFile(path.join(output, 'transcript.txt'), 'utf8');
      const projected = JSON.parse(txcript.toCommon(transcript, 'codex'));
      assert.equal(projected.messages[0].content[0].text, profile.id);
      assert.ok(!transcript.includes('raw-only'));
    }
  } finally { store.close(); }
});
test('tampered raw evidence and catalog fail before any restore publication', async t => {
  const c = await setup(t); await seed(c); const backup = path.join(c.root, 'backup');
  await createBackup(c.store, backup);
  const digest = c.store.catalog().captures[0]!.rawHash;
  await writeFile(path.join(backup, 'objects', digest), 'changed');
  await assert.rejects(verifyBackup(backup), /checksum mismatch/);
  await assert.rejects(restoreBackup(backup, path.join(c.root, 'no-restore')));
  assert.ok(!(await readdir(c.root)).includes('no-restore'));
  await writeFile(path.join(backup, 'objects', digest), claude());
  await writeFile(path.join(backup, 'catalog.json'), '{}');
  await assert.rejects(verifyBackup(backup), /Catalog checksum/);
});
test('archive traversal paths and dangling session references are rejected even with recomputed catalog hash', async t => {
  const c = await setup(t); await seed(c); const backup = path.join(c.root, 'backup');
  await createBackup(c.store, backup);
  const catalog = JSON.parse(await readFile(path.join(backup, 'catalog.json'), 'utf8'));
  catalog.sessions[0].captureId = 'absent';
  const text = JSON.stringify(catalog);
  await writeFile(path.join(backup, 'catalog.json'), text);
  const manifest = JSON.parse(await readFile(path.join(backup, 'manifest.json'), 'utf8'));
  manifest.catalogHash = hash(text);
  await writeFile(path.join(backup, 'manifest.json'), JSON.stringify(manifest));
  await assert.rejects(verifyBackup(backup), /reference mismatch/);
  catalog.captures[0].relativePath = '..\\outside.jsonl';
  const traversal = JSON.stringify(catalog);
  await writeFile(path.join(backup, 'catalog.json'), traversal);
  manifest.catalogHash = hash(traversal);
  await writeFile(path.join(backup, 'manifest.json'), JSON.stringify(manifest));
  await assert.rejects(verifyBackup(backup), /Unsafe capture path/);
});
test('same-byte parse retry recovers, and a later failure preserves the last good view and backup', async t => {
  const c = await setup(t);
  const original = c.registry.get('claude_code');
  let fail = true;
  c.registry.register({ ...original, id: 'retry-agent', parse(input) {
    if (fail) throw new Error('temporary parser failure');
    return original.parse(input);
  } });
  await writeFile(path.join(c.source, 'retry.jsonl'), claude());
  const config = { id: 'retry', adapterId: 'retry-agent', root: c.source };
  assert.equal((await c.manager.scan(config)).imported, 0);
  fail = false;
  assert.equal((await c.manager.scan(config)).imported, 1);
  assert.equal(c.store.catalog().captures.length, 1);
  assert.equal(c.store.catalog().captures[0]!.status, 'parsed');
  fail = true;
  assert.equal((await c.manager.scan(config)).imported, 0);
  assert.equal(c.store.list().length, 1);
  assert.equal(c.store.catalog().captures[0]!.status, 'parsed');
  await createBackup(c.store, path.join(c.root, 'retry-backup'));
  assert.equal((await verifyBackup(path.join(c.root, 'retry-backup'))).catalog.sessions.length, 1);
});
test('incomplete publications are rejected even if a commit marker exists', async t => {
  const c = await setup(t); await seed(c);
  const backup = path.join(c.root, 'incomplete');
  await createBackup(c.store, backup);
  await writeFile(path.join(backup, '.asm-incomplete'), 'interrupted');
  await assert.rejects(verifyBackup(backup), /Incomplete/);
  assert.throws(() => new SessionStore(backup), /Incomplete/);
  assert.ok(!(await readdir(backup)).includes('index.sqlite'));
});
test('source identity cannot be rebound and corrupt stored evidence cannot be reused', async t => {
  const c = await setup(t); await seed(c);
  const another = path.join(c.root, 'another-source'); await mkdir(another);
  await assert.rejects(c.manager.scan({ id: 'laptop', adapterId: 'claude_code', root: another }), /different root/);
  const capture = c.store.catalog().captures[0]!;
  await writeFile(path.join(c.store.root, 'objects', capture.rawHash), 'corrupt');
  const result = await seed(c);
  assert.equal(result.imported, 0);
  assert.ok(result.diagnostics.some(d => d.message.includes('checksum mismatch')));
  await assert.rejects(createBackup(c.store, path.join(c.root, 'invalid-backup')), /checksum mismatch/);
  assert.ok(!(await readdir(c.root)).includes('invalid-backup'));
});
test('failed publication cleans its reservation and preserves other existing data', async t => {
  const c = await setup(t); const destination = path.join(c.root, 'new-output');
  await assert.rejects(writeNewDirectory(destination, async stage => {
    await writeFile(path.join(stage, 'partial'), 'test'); throw new Error('simulated interruption');
  }), /simulated/);
  assert.ok(!(await readdir(c.root)).includes('new-output'));
  await assert.rejects(writeNewDirectory(c.source, async () => {}), /already exists/);
});
test('source symlinks are not followed and a source cannot overlap the manager store', async t => {
  const c = await setup(t); const outside = path.join(c.root, 'outside.jsonl'); await writeFile(outside, claude());
  assert.equal(c.store.root, await realpath(path.join(c.root, 'store')));
  await assert.rejects(c.manager.scan({ id: 'overlap', adapterId: 'claude_code', root: c.root }), /contain/);
  try { await symlink(outside, path.join(c.source, 'linked.jsonl')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { t.skip('Host cannot create symlinks'); return; } throw error; }
  assert.equal((await c.manager.scan({ id: 'links', adapterId: 'claude_code', root: c.source })).captured, 0);
});
test('CLI contract gives nonzero status for parse failures and reports actual results', async t => {
  const c = await setup(t);
  await writeFile(path.join(c.source, 'bad.jsonl'), '{broken}\n');
  const output: string[] = [];
  const status = await runCli(['scan', '--root', c.source, '--source', 'cli', '--adapter', 'claude_code', '--store', path.join(c.root, 'cli-store')], text => output.push(text));
  assert.equal(status, 2);
  assert.equal(JSON.parse(output.pop()!).captured, 1);
  assert.equal(await runCli(['adapters'], text => output.push(text)), 0);
  assert.equal(JSON.parse(output.pop()!).length, 4);
});

test('handoff v1 binds the current archive revision without sharing paths or text', async t => {
  const c = await setup(t);
  await seed(c);
  const id = c.store.list()[0]!.id;
  const input = { projectRef:'product', taskId:'task-1', lastReviewedEvidenceRef:'evidence-1',
    artifactRefs:['asset2','asset1','asset2'], expiry:new Date(Date.now()+3600000).toISOString() };
  const envelope = await c.manager.handoff(id, input);
  assert.equal(envelope.originRevision, hash(claude()));
  assert.equal(envelope.sourceId, 'laptop');
  assert.deepEqual(envelope.artifactRefs, ['asset1','asset2']);
  assert.doesNotMatch(JSON.stringify(envelope), /cache|example|shared-id|retained-original|session.jsonl|修复/);
  let result = '';
  await runCli(['handoff','--store',c.store.root,'--id',id,'--project','product','--task','task-1',
    '--evidence','evidence-1','--artifact','asset1','--artifact','asset2','--expiry',input.expiry], text=>{result=text;});
  assert.deepEqual(JSON.parse(result), envelope);
  await assert.rejects(c.manager.handoff(id,{...input,expiry:'2000-01-01T00:00:00.000Z'}), /expiry/);
  await assert.rejects(c.manager.handoff(id,{...input,artifactRefs:['file:///private']}), /reference/);
  await assert.rejects(c.manager.handoff(id,{...input,artifactRefs:['sk-fixture-credential-placeholder']}), /credential/);
  await seed(c, claude().replace('cache invalidation','cache refresh'));
  assert.notEqual((await c.manager.handoff(id, input)).idempotencyKey, envelope.idempotencyKey);
});

async function handoffFixture(t: TestContext) {
  const ctx = await setup(t);
  await seed(ctx);
  const envelope = await ctx.manager.handoff(ctx.store.list()[0]!.id, {
    projectRef: 'project-1', taskId: 'task-1', lastReviewedEvidenceRef: 'approved-1',
    artifactRefs: ['build-1'], expiry: new Date(Date.now() + 3600000).toISOString(),
  });
  const scope: HandoffScope = { sourceId: 'laptop', currentEvidenceRef: 'approved-1', expectedKey: envelope.idempotencyKey,
    projectTask: { projectRef: 'project-1', taskId: 'task-1' } };
  return { ...ctx, envelope, scope };
}

function rekey(envelope: HandoffEnvelope): HandoffEnvelope {
  const { idempotencyKey, ...body } = envelope;
  return { ...body, idempotencyKey: identity('handoff-v1', JSON.stringify(body)) };
}

test('handoff-check agrees on v1 keys across JSON key ordering and reads only the selected local profile', async t => {
  const c = await handoffFixture(t);
  const envelopeFile = path.join(c.root, 'envelope.json');
  await writeFile(envelopeFile, JSON.stringify(Object.fromEntries(Object.entries(c.envelope).reverse())));
  const invoke = async (...args: string[]) => {
    let output = '';
    const exit = await runCli(['handoff-check', '--envelope', envelopeFile, '--source', 'laptop',
      '--expected-key', c.envelope.idempotencyKey, '--evidence', 'approved-1', ...args], data => { output = data; });
    assert.doesNotMatch(output, /session\.jsonl|index\.sqlite|cache|example|retained-original-value|shared-id/);
    return { exit, result: JSON.parse(output) };
  };
  const selected = ['--store', c.store.root, '--project', 'project-1', '--task', 'task-1'];
  const accepted = { status: 'accepted', historyAvailable: true, resume: { suggested: true } };
  assert.deepEqual(await invoke(...selected), { exit: 0, result: accepted });
  assert.deepEqual(await invoke('--store', c.store.root), { exit: 0, result: accepted });
  assert.deepEqual(await invoke(...selected, '--seen-key', c.envelope.idempotencyKey),
    { exit: 0, result: { status: 'duplicate', reason: 'already-seen' } });
  assert.deepEqual(await invoke(...selected), { exit: 0, result: accepted }); // Checking never records a receipt.
  assert.deepEqual(await invoke('--store', c.store.root, '--project', 'project-1'),
    { exit: 2, result: { status: 'rejected', reason: 'invalid-local-scope' } });
  assert.deepEqual(await invoke(...selected, '--plugin', path.join(c.root, 'no-plugin.mjs')),
    { exit: 2, result: { status: 'rejected', reason: 'invalid-local-scope' } });
  const missing = path.join(c.root, 'missing-store');
  assert.deepEqual(await invoke('--store', missing),
    { exit: 2, result: { status: 'rejected', reason: 'store-unavailable' } });
  assert.ok(!(await readdir(c.root)).includes('missing-store'));
  const otherStore = new SessionStore(path.join(c.root, 'another-store'));
  try {
    await new SessionManager(otherStore, c.registry).scan({ id: 'another-profile', adapterId: 'claude_code', root: c.source });
    assert.deepEqual(await invoke('--store', otherStore.root),
      { exit: 2, result: { status: 'rejected', reason: 'session-unavailable' } });
  } finally { otherStore.close(); }
  const readOnly = new SessionStore(c.store.root, { readOnly: true });
  try { assert.throws(() => readOnly.registerSource({ id: 'read-only-check', adapterId: 'claude_code', root: c.source }), /readonly/i); }
  finally { readOnly.close(); }
});

test('handoff-check requires independent event, scope, evidence and expiry checks before local resolution', async t => {
  const { manager, envelope, scope } = await handoffFixture(t);
  const expired = rekey({ ...envelope, expiry: '2000-01-01T00:00:00.000Z' });
  const forged = rekey({ ...envelope, artifactRefs: ['build-forged'] });
  const credential = rekey({ ...envelope, artifactRefs: ['ghp_fixture_credential_placeholder'] });
  const cases: Array<{ input: unknown; local?: HandoffScope; reason: string }> = [
    { input: { ...envelope, schemaVersion: 2 }, reason: 'unsupported-version' },
    { input: { ...envelope, authToken: 'fixture-private-value' }, reason: 'invalid-envelope' },
    { input: { ...envelope, capabilities: { ...envelope.capabilities, cwd: '/private/path' } }, reason: 'invalid-envelope' },
    { input: { ...envelope, unknowns: ['constructor', 'artifact-availability', 'evidence-approval'] }, reason: 'invalid-envelope' },
    { input: credential, local: { ...scope, expectedKey: credential.idempotencyKey }, reason: 'invalid-envelope' },
    { input: { ...envelope, taskId: 'changed' }, reason: 'checksum-mismatch' },
    { input: { ...envelope, artifactRefs: ['build-1', 'build-1'] }, reason: 'checksum-mismatch' },
    { input: forged, reason: 'event-key-mismatch' },
    { input: envelope, local: { ...scope, sourceId: 'another-profile' }, reason: 'scope-mismatch' },
    { input: envelope, local: { ...scope, projectTask: { projectRef: 'project-1', taskId: 'changed' } }, reason: 'scope-mismatch' },
    { input: envelope, local: { ...scope, currentEvidenceRef: 'new-approval', seenKeys: [envelope.idempotencyKey] }, reason: 'evidence-mismatch' },
    { input: expired, local: { ...scope, expectedKey: expired.idempotencyKey }, reason: 'expired' },
  ];
  for (const { input, local, reason } of cases) {
    assert.deepEqual(await manager.checkHandoff(input, local ?? scope), { status: 'rejected', reason });
  }
});

test('handoff-check rejects oversized, malformed, duplicate-member and non-regular files without echoing inputs', async t => {
  const c = await handoffFixture(t);
  const file = path.join(c.root, 'read-envelope.json');
  const json = JSON.stringify(c.envelope);
  const cases: Array<string | Buffer> = [
    json + ' '.repeat(16 * 1024),
    '{malformed-fixture-private',
    '{"project\\u0052ef":"fixture-private",' + json.slice(1),
    json.replace('"read":true', '"read":"fixture-private","read":true'),
    Buffer.from([0xc0, 0xaf]),
  ];
  const rejectFile = async (input: string) => {
    let result = '';
    const exit = await runCli(['handoff-check', '--envelope', input, '--store', c.store.root,
      '--source', 'laptop', '--expected-key', c.envelope.idempotencyKey, '--evidence', 'approved-1'], text => { result = text; });
    assert.equal(exit, 2);
    assert.deepEqual(JSON.parse(result), { status: 'rejected', reason: 'invalid-envelope-file' });
  };
  for (const contents of cases) {
    await writeFile(file, contents);
    await rejectFile(file);
  }
  await rejectFile(c.root);
});

test('handoff-check distinguishes stale capture, missing adapter, missing native source, and damaged archived evidence', async t => {
  const { manager, store, registry, envelope, scope, source } = await handoffFixture(t);
  const checked = async () => manager.checkHandoff(envelope, scope);
  const accepted = (reason: string) => ({ status: 'accepted', historyAvailable: true, resume: { suggested: false, reason } });
  const isolated = new AdapterRegistry();
  assert.deepEqual(await new SessionManager(store, isolated).checkHandoff(envelope, scope), accepted('adapter-unavailable'));
  const adapter = registry.get('claude_code');
  isolated.register({ ...adapter, version: 'new-fixture-version' });
  assert.deepEqual(await new SessionManager(store, isolated).checkHandoff(envelope, scope), accepted('adapter-version-changed'));
  const restricted = new AdapterRegistry();
  restricted.register({ ...adapter, capabilities: { read: true, resume: false } });
  assert.deepEqual(await new SessionManager(store, restricted).checkHandoff(envelope, scope), accepted('resume-capability-unavailable'));
  const noPlanning = new AdapterRegistry();
  noPlanning.register({ ...adapter, planResume() { assert.fail('Handoff checks must never invoke the resume planner'); } });
  assert.deepEqual(await new SessionManager(store, noPlanning).checkHandoff(envelope, scope),
    { status: 'accepted', historyAvailable: true, resume: { suggested: true } });
  const native = path.join(source, 'session.jsonl');
  await writeFile(native, claude().replace('cache invalidation', 'cache replacement'));
  assert.deepEqual(await checked(), accepted('native-source-changed'));
  await rm(native);
  assert.deepEqual(await checked(), accepted('native-source-unavailable'));
  const object = path.join(store.root, 'objects', envelope.originRevision);
  await rm(object);
  assert.deepEqual(await checked(), { status: 'rejected', reason: 'archive-object-unavailable' });
  await writeFile(object, 'modified-fixture-object');
  assert.deepEqual(await checked(), { status: 'rejected', reason: 'archive-checksum-mismatch' });
  await writeFile(object, claude());
  await writeFile(native, claude().replace('cache invalidation', 'cache replacement'));
  await manager.scan({ id: 'laptop', adapterId: 'claude_code', root: source });
  assert.deepEqual(await checked(), { status: 'rejected', reason: 'stale-revision' });
});
