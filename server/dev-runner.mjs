// Sandboxed development runner. VM only (DEV_RUNNER=1). Never on Netlify, never against live business systems.
// Flow per task: download the allowlisted repo (GitHub tarball, read-only token) -> isolated workspace under DEV_WORKDIR ->
// pick relevant files (BM25, no model) -> retrieve internal docs, memory and optional web docs -> model proposes edits as JSON ->
// edits applied with path checks -> allowlisted commands run (npm ci --ignore-scripts, npm test, npm run build/lint, node --test) ->
// failures fed back, up to DEV_MAX_ATTEMPTS -> unified diff + ZIP of changed files saved to storage. Validated patches can optionally be opened as draft PRs.
// Limits: one task at a time, wall clock DEV_TASK_MINUTES (15), command timeout DEV_COMMAND_SECONDS (240), child heap 256 MB,
// output tails only, child env without any secrets (PATH, HOME, CI, npm cache only), shell never used.
import { securityEvent } from '../netlify/functions/lib/security-log.mjs';
import { sandboxValidate } from './dev-sandbox.mjs';
import { mkdir, readFile, rm, writeFile, realpath, lstat, readdir } from 'node:fs/promises';
import { dirname, join, normalize, relative, sep } from 'node:path';
import { createDev, devArtifactKey, devRepos } from '../netlify/functions/lib/intel/dev.mjs';
import { untarGz, unifiedDiff, zip } from '../netlify/functions/lib/intel/archive.mjs';
import { bm25, clip, tokenize } from '../netlify/functions/lib/intel/text.mjs';
import { createRouter } from '../netlify/functions/lib/intel/router.mjs';
import { createKnowledge, typeOf } from '../netlify/functions/lib/intel/knowledge.mjs';
import { createFacts } from '../netlify/functions/lib/intel/memory.mjs';
import { research } from '../netlify/functions/lib/intel/web.mjs';
import { audit, containsSecret, redact, UNTRUSTED_RULE } from '../netlify/functions/lib/intel/safety.mjs';

const ALLOWED_SCRIPTS = ['test', 'build', 'lint', 'typecheck', 'check'];
const SKIP = /(?:^|\/)(?:node_modules|\.git|dist|build|coverage|\.netlify|vendor)(?:\/|$)|package-lock\.json$|\.min\.js$|(?:^|\/)\.env/;

// Resolve a repo-relative path inside the workspace or throw. Refuses .., absolute paths, .git, node_modules and symlink escapes.
export async function safePath(root, rel) {
  const clean = normalize(String(rel || '')).replace(/^(\.\/)+/, '');
  if (!clean || clean.startsWith('..') || clean.startsWith(sep) || /(?:^|[\\/])(?:\.git|node_modules)(?:[\\/]|$)|(?:^|[\\/])\.env/.test(clean)) throw new Error('Path not allowed: ' + rel);
  const target = join(root, clean);
  const realRoot = await realpath(root);
  let probe = target;
  for (;;) {
    try { const real = await realpath(probe); if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new Error('Path escapes the workspace: ' + rel); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; probe = dirname(probe); }
  }
  try { if ((await lstat(target)).isSymbolicLink()) throw new Error('Symlinks cannot be edited: ' + rel); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { abs: target, rel: clean.split(sep).join('/') };
}

// Only these command shapes run. Arguments are fixed here, never taken from the model.
export function commandFor(id, pkg) {
  if (id === 'install') return ['npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline']];
  if (id === 'node-test') return ['node', ['--test']];
  if (ALLOWED_SCRIPTS.includes(id) && pkg?.scripts?.[id]) return ['npm', id === 'test' ? ['test'] : ['run', id]];
  return null;
}

async function walk(root, dir = root, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = relative(root, abs).split(sep).join('/');
    if (SKIP.test(rel)) continue;
    if (entry.isDirectory()) await walk(root, abs, out);
    else if (entry.isFile() && typeOf(rel)) out.push(rel);
    if (out.length > 4000) break;
  }
  return out;
}

export function applyEdits(files, edits) {
  const changed = new Map();
  const errors = [];
  for (const edit of Array.isArray(edits) ? edits.slice(0, 20) : []) {
    if (!edit || typeof edit.path !== 'string') { errors.push('Edit without a path.'); continue; }
    const current = changed.has(edit.path) ? changed.get(edit.path) : files.get(edit.path) ?? null;
    if (typeof edit.content === 'string') {
      if (edit.content.length > 200000) { errors.push(edit.path + ': file too large'); continue; }
      changed.set(edit.path, edit.content); continue;
    }
    if (typeof edit.search !== 'string' || typeof edit.replace !== 'string' || !edit.search) { errors.push(edit.path + ': needs search and replace, or content.'); continue; }
    if (current === null) { errors.push(edit.path + ': file does not exist; use content to create it.'); continue; }
    const first = current.indexOf(edit.search);
    if (first < 0) { errors.push(edit.path + ': search text not found.'); continue; }
    if (current.indexOf(edit.search, first + 1) >= 0) { errors.push(edit.path + ': search text matches more than once; include more context.'); continue; }
    changed.set(edit.path, current.slice(0, first) + edit.replace + current.slice(first + edit.search.length));
  }
  return { changed, errors };
}

export function createDevRunner({ env = process.env, openStore, fetchImpl = fetch, log = console.log, validate = sandboxValidate }) {
  const prohibitedEdit = /(?:^|\/)(?:\.github|deploy|\.env[^/]*|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Dockerfile|\.dockerignore|docker-compose[^/]*|dev-(?:sandbox|runner)\.mjs)(?:\/|$)/;
  const workdir = env.DEV_WORKDIR || join(env.DATA_DIR || '/data', 'dev');
  const maxAttempts = Math.min(5, Math.max(1, Number(env.DEV_MAX_ATTEMPTS) || 3));
  const commandMs = Math.min(600, Math.max(30, Number(env.DEV_COMMAND_SECONDS) || 240)) * 1000;
  const taskMs = Math.min(60, Math.max(3, Number(env.DEV_TASK_MINUTES) || 15)) * 60000;
  let busy = false;

  async function download(repo, ref) {
    const headers = { 'user-agent': 'A2Z-JARVIS-Dev', accept: 'application/vnd.github+json', ...(env.GITHUB_TOKEN?.trim() ? { authorization: 'Bearer ' + env.GITHUB_TOKEN.trim() } : {}) };
    const signal = AbortSignal.timeout(120000);
    let response = await fetchImpl('https://api.github.com/repos/' + repo + '/tarball' + (ref ? '/' + encodeURIComponent(ref) : ''), { headers, redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const target = URL.parse(response.headers.get('location') || '');
      await response.body?.cancel();
      if (target?.origin !== 'https://codeload.github.com' || target.username || target.password) throw new Error('GitHub archive redirect rejected.');
      response = await fetchImpl(target, { redirect: 'error', signal });
    }
    if (!response.ok) throw new Error('GitHub tarball HTTP ' + response.status);
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 50 * 1048576) throw new Error('Repository archive exceeds 50 MB.');
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    return untarGz(buffer);
  }

  async function github(path, body) {
    const response = await fetchImpl('https://api.github.com/repos/jrjpickar/a2zmcpv1' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'user-agent': 'A2Z-JARVIS-Dev', accept: 'application/vnd.github+json',
        authorization: 'Bearer ' + env.DEV_GITHUB_PR_TOKEN.trim(), 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error('GitHub HTTP ' + response.status);
    return response.json();
  }

  async function openDraft(task, parent, changed) {
    const branch = 'jarvis/' + task.id;
    const base = await github('/git/commits/' + parent);
    const tree = await github('/git/trees', { base_tree: base.tree.sha, tree: [...changed].map(([path, content]) => ({
      path, mode: '100644', type: 'blob', content,
    })) });
    const commit = await github('/git/commits', { message: 'Jarvis development task ' + task.id, tree: tree.sha, parents: [parent] });
    await github('/git/refs', { ref: 'refs/heads/' + branch, sha: commit.sha });
    const output = (task.attempts.at(-1)?.results || []).flatMap(result => [
      result.command + ' exited ' + result.code + ' (' + result.ms + ' ms)',
      ...result.tail.split('\n'),
    ]).map(line => '    ' + line).join('\n');
    const pull = await github('/pulls', { base: 'main', head: branch, draft: true,
      title: 'Jarvis development task ' + task.id, body: 'Validated sandbox patch.\n\n' + output });
    return pull.html_url;
  }

  async function runTask(task, store) {
    if (!/^[a-f0-9-]{36}$/i.test(task.id)) throw new Error('Invalid development task ID.');
    const dev = createDev({ store, env });
    const deadline = Date.now() + taskMs;
    const note = text => { task.log.push({ at: new Date().toISOString(), text: clip(text, 400) }); };
    const root = join(workdir, task.id, 'repo');
    await rm(join(workdir, task.id), { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    try {
      if (!devRepos(env).some(repo => repo.toLowerCase() === task.repo?.toLowerCase())) throw new Error('Repository is not approved on this VM.');
      const publish = task.repo.toLowerCase() === 'jrjpickar/a2zmcpv1' &&
        (!task.ref || task.ref === 'main') && env.DEV_GITHUB_PR_TOKEN?.trim();
      const base = publish ? await github('/git/ref/heads/main') : null;
      const entries = await download(task.repo, base?.object.sha || task.ref);
      for (const file of entries) {
        if (/(?:^|\/)(?:node_modules|\.git)(?:\/|$)|(?:^|\/)\.env/.test(file.path)) continue;
        const { abs } = await safePath(root, file.path);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, file.content);
      }
      note('Downloaded ' + task.repo + ' (' + entries.length + ' files) into an isolated workspace.');
      const paths = await walk(root);
      const original = new Map();
      for (const rel of paths) { try { const text = await readFile(join(root, rel), 'utf8'); if (text.length <= 200000) original.set(rel, text); } catch { /* skip unreadable */ } }
      let pkg = null;
      try { pkg = JSON.parse(original.get('package.json') || 'null'); } catch { /* not a Node repo */ }
      // Relevant files: BM25 over path + content, top 8 within 60 KB.
      const list = [...original.keys()];
      const scores = bm25(tokenize(task.objective), list.map(p => tokenize(p + ' ' + p + ' ' + original.get(p).slice(0, 20000))));
      const picked = []; let size = 0;
      for (const [p] of list.map((p, i) => [p, scores[i]]).sort((a, b) => b[1] - a[1])) {
        const text = original.get(p);
        if (size + text.length > 60000) continue;
        picked.push(p); size += text.length;
        if (picked.length >= 8) break;
      }
      note('Selected files: ' + picked.join(', '));
      // Research: internal docs, memory, and web docs when the objective names a library or doc.
      const knowledge = createKnowledge({ store, env, fetchImpl });
      const facts = createFacts({ store, env });
      const [docs, memories, webDocs] = await Promise.all([
        knowledge.search(task.objective, { limit: 4 }).catch(() => ({ results: [] })),
        facts.search(task.objective, { limit: 5, kinds: ['architecture', 'decision', 'bug', 'fix', 'instruction', 'preference'] }).catch(() => []),
        /\b(?:docs?|api|library|package|sdk|upgrade|deprecat)/i.test(task.objective) ? research(task.objective, { env, fetchImpl, pages: 1, budgetMs: 15000 }).catch(() => null) : null,
      ]);
      const scripts = ['test', 'build', 'lint'].filter(id => pkg?.scripts?.[id]);
      const plan = scripts.length ? scripts : (paths.some(p => /\.test\.m?js$/.test(p)) ? ['node-test'] : []);
      const router = createRouter({ env, fetchImpl, store, timeoutMs: 90000 });
      let feedback = null, best = null;
      if (pkg && !original.has('package-lock.json')) note('No npm lockfile. The sandbox will run without installing dependencies.');
      for (let attempt = 1; attempt <= maxAttempts && Date.now() < deadline - 60000; attempt++) {
        const current = await createDev({ store, env }).get(task.id);
        if (current?.status === 'cancelled') { task.status = 'cancelled'; note('Cancelled by the operator.'); return task; }
        const context = {
          objective: task.objective, repo: task.repo, attempt, rule: UNTRUSTED_RULE,
          files: Object.fromEntries(picked.map(p => [p, redact(original.get(p))])), otherPaths: list.filter(p => !picked.includes(p)).slice(0, 300),
          evidence: '<evidence>' + JSON.stringify({ docs: docs.results.map(d => ({ path: d.path, text: d.text })), memory: memories.map(m => m.kind + ': ' + m.text),
            web: (webDocs?.findings || []).slice(0, 4).map(f => ({ url: f.url, text: f.text })) }) + '</evidence>',
          commands: plan, previousFailure: feedback,
        };
        let proposal;
        try {
          const { output, model } = await router.call(attempt > 1 ? 'debugging' : 'coding',
            'You are a senior engineer working in an isolated copy of a repository. Make the smallest change that meets the objective and keeps existing behavior. ' +
            'Find the root cause before editing. Return JSON {"rootCause": string, "summary": string, "edits": [{"path": string, "search": string, "replace": string} or {"path": string, "content": string}], "tests": string}. ' +
            'search must match the current file text exactly once. Use content only for new files. Do not edit lockfiles, secrets or CI config. If the objective cannot be met, return edits [] and explain.',
            context, { structured: true });
          proposal = output; task.model = model;
        } catch (error) { note('Model call failed: ' + error.message); task.attempts.push({ attempt, error: clip(error.message, 300) }); break; }
        const { changed, errors } = applyEdits(original, proposal?.edits);
        for (const [path, content] of changed) {
          if (prohibitedEdit.test(path) || containsSecret(content)) {
            securityEvent('development_edit_rejected', 403);
            changed.delete(path);
            errors.push('A proposed edit touched a protected file or included credential-like content.');
          }
        }
        if (!changed.size) { task.attempts.push({ attempt, summary: clip(proposal?.summary || '', 600), errors }); feedback = 'No applicable edits. ' + errors.join(' '); note('Attempt ' + attempt + ': no applicable edits.'); continue; }
        // Fresh files for each attempt: restore originals, then write this attempt's edits.
        if (best) for (const p of best.changed.keys()) {
          const { abs } = await safePath(root, p);
          if (original.has(p)) await writeFile(abs, original.get(p)); else await rm(abs, { force: true });
        }
        for (const [p, text] of changed) { const { abs } = await safePath(root, p); await mkdir(dirname(abs), { recursive: true }); await writeFile(abs, text); }
        const results = plan.length ? (await validate(root, plan, {
          timeoutMs: Math.min(commandMs * plan.length, deadline - Date.now()),
        })).map(result => ({ ...result, output: redact(result.output).slice(-2500) })) : [];
        for (const result of results) note(result.command + ' exited ' + result.code + ' (' + result.ms + ' ms).');
        const passed = results.length > 0 && results.every(r => r.code === 0);
        task.attempts.push({ attempt, rootCause: clip(proposal.rootCause || '', 600), summary: clip(proposal.summary || '', 800), files: [...changed.keys()], errors,
          results: results.map(r => ({ command: r.command, code: r.code, ms: r.ms, tail: r.output.slice(-1200) })), passed });
        best = { changed, passed, proposal };
        note('Attempt ' + attempt + ': ' + changed.size + ' files changed, ' + (plan.length ? (passed ? 'all checks passed.' : 'checks failed.') : 'no test command found.'));
        if (passed || !plan.length) break;
        const failed = results.find(r => r.code !== 0);
        feedback = 'Command "' + failed.command + '" exited ' + failed.code + '. Output tail:\n' + failed.output.slice(-3000);
      }
      if (!best) { task.status = 'failed'; task.error = 'No usable change was produced.'; return task; }
      const patch = [...best.changed].map(([p, text]) => unifiedDiff(p, original.get(p) ?? null, text)).join('\n');
      const archive = zip([...best.changed].map(([p, text]) => ({ path: p, content: text })));
      if (archive.length <= 2 * 1048576) await store.setJSON(devArtifactKey(task.id), { zipBase64: archive.toString('base64'), patch: patch.slice(0, 400000), files: [...best.changed.keys()], createdAt: new Date().toISOString() });
      await writeFile(join(workdir, task.id, 'patch.zip'), archive);
      Object.assign(task, { status: best.passed ? 'validated' : plan.length ? 'failed-checks' : 'unvalidated', files: [...best.changed.keys()], summary: clip(best.proposal?.summary || '', 1000),
        rootCause: clip(best.proposal?.rootCause || '', 800), artifactBytes: archive.length, deployed: false });
      if (publish && best.passed && plan.includes('test') && plan.includes('build')) {
        try { task.pullRequest = await openDraft(task, base.object.sha, best.changed); }
        catch (error) { note('Draft PR creation failed: ' + error.message); }
      }
      await facts.add({ kind: best.passed ? 'fix' : 'outcome', text: 'Dev task on ' + task.repo + ': ' + clip(task.objective, 200) + ' => ' + task.status + '. ' + clip(task.summary, 300), tags: ['dev'] }, { scope: 'a2z', by: 'dev-runner' }).catch(() => {});
      return task;
    } catch (error) {
      task.status = 'failed'; task.error = clip(redact(error.message), 400); note('Failed: ' + task.error);
      return task;
    } finally {
      task.finishedAt = new Date().toISOString();
      await rm(root, { recursive: true, force: true }).catch(() => {}); // the patch.zip stays next to it
      await dev.save(task).catch(error => log('dev task save failed', error.message));
      await audit(store, { actor: 'dev-runner', action: 'dev.run', target: task.id, result: task.status, detail: { repo: task.repo, files: task.files || [] } });
    }
  }

  // One claim per tick. Returns the finished task or null.
  async function tick() {
    if (busy) return null;
    busy = true;
    try {
      const store = await openStore();
      const task = await createDev({ store, env }).claim('vm');
      if (!task) return null;
      log('dev task', task.id, task.repo);
      return await runTask(task, store);
    } finally { busy = false; }
  }
  return { tick, runTask };
}
