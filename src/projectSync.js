// Shares project data (requirements, sprints, tasks, tests, bugs, releases)
// between teammates. Each record is one cloud document:
//   projects/{projectId}/records/{kind}__{id}  ->  { kind, id, data: <JSON>, rev, updatedBy, updatedAt }
//
// rev is a version number. The rules only accept an update whose rev is the
// stored rev + 1, so an upload based on an outdated copy is refused instead of
// silently overwriting a teammate's edit. The engine then merges field by
// field (using the last synced copy as the base) and uploads again.
//
// The local store stays the working copy. This engine pushes local changes,
// merges teammates' changes back in, and propagates deletions. What was last
// exchanged with the cloud is remembered (as hashes, per user) so that a record
// deleted by a teammate is removed here instead of being re-uploaded.
//
// The transport is injected so the engine can be tested without Firebase:
//   publishProject(projectId, { fields, members, removedUids, claimInviteId })
//   commitRecords(projectId, { upserts: [{ docId, kind, id, data }], deletes: [docId] })
//   watchRecords(projectId, onDocs([{ id, kind, data }]), onError) -> unsubscribe

import { toFields, toValue } from './firestoreRest.js';
import { canWriteKind } from './rules.js';

const STATE_PREFIX = 'devtrack_sync_v1_';
const MAX_DOC_CHARS = 900000; // Firestore documents are capped at 1 MiB
const BATCH_LIMIT = 400;      // Firestore commits accept at most 500 writes
const RETRY_MS = 15000;
// Only ever appended: trimming the local copy must not delete teammates'
// history in the cloud.
const APPEND_ONLY_KINDS = new Set(['auditLogs']);
// Legacy default project id that every browser shared; never synced as-is.
export const LEGACY_DEFAULT_PROJECT_ID = 'proj-001';

export function hashString(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + ':' + str.length;
}

export const docIdFor = (kind, id) => `${kind}__${id}`;

// Bookkeeping fields: both sides always touch them, so they never count as a conflict.
const MERGE_IGNORED = new Set(['updatedAt']);

// Three-way merge of two edited copies of the same record. Fields changed on
// only one side keep that change; a field changed on both sides takes the
// teammate's (remote) value and is reported as a conflict.
export function mergeRecords(base, local, remote) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const merged = { ...remote };
  const conflicts = [];
  new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]).forEach(key => {
    const localChanged = !same(local[key], base[key]);
    const remoteChanged = !same(remote[key], base[key]);
    if (localChanged && !remoteChanged) {
      if (key in local) merged[key] = local[key]; else delete merged[key];
    } else if (localChanged && remoteChanged && !same(local[key], remote[key]) && !MERGE_IGNORED.has(key)) {
      conflicts.push(key);
    }
  });
  if (local.updatedAt && remote.updatedAt) merged.updatedAt = local.updatedAt > remote.updatedAt ? local.updatedAt : remote.updatedAt;
  return { merged, conflicts };
}

export function parseDocId(docId) {
  const at = docId.indexOf('__');
  return at === -1 ? null : { kind: docId.slice(0, at), id: docId.slice(at + 2) };
}

// The JSON that goes to the cloud. Oversized screenshots stay local.
export function wireJson(record) {
  let json = JSON.stringify(record);
  if (json.length > MAX_DOC_CHARS && record.screenshot) {
    const { screenshot, ...slim } = record;
    json = JSON.stringify({ ...slim, screenshotOmitted: true });
  }
  return json.length > MAX_DOC_CHARS ? null : json;
}

// :commit writes that publish a project. Only the listed fields and member
// entries are touched; memberIds grows/shrinks with array transforms.
export function buildPublishWrites(r, projectId, { fields, members, removedUids = [], claimInviteId = null }) {
  const name = r.docName('projects', projectId);
  const memberUids = Object.keys(members);
  const allFields = { ...fields, members };
  const mask = [...Object.keys(fields), ...[...memberUids, ...removedUids].map(u => `members.\`${u}\``)];
  if (claimInviteId) { allFields.claimedViaInvite = claimInviteId; mask.push('claimedViaInvite'); }
  const writes = [{
    update: { name, fields: toFields(allFields) },
    updateMask: { fieldPaths: mask },
    updateTransforms: [
      { fieldPath: 'memberIds', appendMissingElements: { values: memberUids.map(toValue) } },
      { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }
    ]
  }];
  if (removedUids.length) {
    writes.push({ transform: { document: name, fieldTransforms: [{ fieldPath: 'memberIds', removeAllFromArray: { values: removedUids.map(toValue) } }] } });
  }
  return writes;
}

// :commit writes that upload/delete shared records.
export function buildRecordWrites(r, projectId, uid, { upserts = [], deletes = [] }) {
  const path = `projects/${projectId}/records`;
  const stamp = new Date().toISOString();
  return [
    ...upserts.map(u => ({ update: { name: r.docName(path, u.docId), fields: toFields({ kind: u.kind, id: u.id, data: u.data, rev: u.rev, updatedBy: uid, updatedAt: stamp }) } })),
    ...deletes.map(docId => ({ delete: r.docName(path, docId) }))
  ];
}

export function createProjectSync({ store, transport, userId, storage = globalThis.localStorage, debounceMs = 400, onRemoteChange = () => {}, onConflict = () => {}, onRemoteDelete = () => {}, onRefused = () => {}, onStatus = () => {}, log = console }) {
  const stateKey = STATE_PREFIX + userId;
  let state;
  try { state = JSON.parse(storage?.getItem(stateKey) || 'null'); } catch { state = null; }
  if (!state || typeof state !== 'object') state = {};
  state.records ||= {};   // projectId -> { docId: hash }
  state.published ||= {}; // projectId -> { hash, uids }
  state.revs ||= {};      // projectId -> { docId: rev last seen/written }
  // Last synced content per record: the base for three-way merges. Kept in
  // memory only; rebuilt from records that are in sync when a project loads.
  const base = new Map();

  const remoteProjects = new Set(); // projects the cloud says we belong to
  const watchers = new Map();       // projectId -> { unsub, ready }
  let timer = null;
  let flushing = false;
  let again = false;
  let stopped = false;
  let failing = false;     // the last upload/publish attempt failed; a retry is scheduled
  let lastStatus = null;

  const saveState = () => { try { storage?.setItem(stateKey, JSON.stringify(state)); } catch (e) { log.warn?.('[projectSync] could not save state', e); } };

  function ownedProjects() {
    return store.getProjects().filter(p => p.id !== LEGACY_DEFAULT_PROJECT_ID && p.createdBy === userId);
  }

  function sharedProjectIds() {
    const ids = new Set();
    ownedProjects().forEach(p => { if (state.published[p.id]) ids.add(p.id); });
    remoteProjects.forEach(id => ids.add(id));
    return ids;
  }

  // The default project used to have the same id in every browser. Give the
  // owner's copy a unique id (and make ownership explicit) before sharing it.
  function migrateLegacyProjects() {
    const data = store.getProjects();
    data.forEach(p => {
      const myRole = store.getMembers(p.id).find(m => m.userId === userId)?.role;
      if (myRole !== 'Owner') return;
      if (p.id === LEGACY_DEFAULT_PROJECT_ID) {
        const newId = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `proj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        store.remapProjectId(p.id, newId);
        store.claimProjectOwnership(newId, userId);
      } else if (!p.createdBy || p.createdBy === 'system') {
        store.claimProjectOwnership(p.id, userId);
      }
    });
  }

  // Preferences saved before they were stored on the project lived only here.
  function legacyPreferences(projectId) {
    try { return JSON.parse(globalThis.localStorage?.getItem(`devtrack_team_prefs_${projectId}`) || 'null'); } catch { return null; }
  }

  function projectPayload(project) {
    const members = {};
    store.getMembers(project.id).forEach(m => {
      if (!m.userId) return;
      members[m.userId] = { uid: m.userId, email: m.userEmail || '', name: m.userName || '', displayName: m.userName || '', role: m.role };
    });
    if (!members[userId]) {
      const me = store.getCurrentUser();
      members[userId] = { uid: userId, email: me?.email || '', name: me?.name || '', displayName: me?.name || '', role: 'Owner' };
    }
    const fields = {
      name: project.name || '',
      key: project.key || '',
      description: project.description || '',
      startDate: project.startDate || null,
      endDate: project.endDate || null,
      // Team working agreements (WIP limits, quality gates...) apply to everyone.
      preferences: project.preferences || legacyPreferences(project.id),
      createdBy: userId
    };
    return { fields, members };
  }

  // Publishes one owned project if it changed since the last publish.
  async function publishOne(project) {
    const { fields, members } = projectPayload(project);
    const uids = Object.keys(members).sort();
    const hash = hashString(JSON.stringify({ fields, members }));
    const prev = state.published[project.id];
    if (prev?.hash === hash) return;
    const removedUids = (prev?.uids || []).filter(u => !members[u]);
    // An invitee may have created the cloud document before the owner ever
    // published it; the owner proves ownership with an invitation they sent.
    const claimInviteId = store.getProjectInvitations(project.id).find(i => i.inviterId === userId)?.id || null;
    await transport.publishProject(project.id, { fields, members, removedUids, claimInviteId });
    state.published[project.id] = { hash, uids };
    saveState();
  }

  async function publishOwned() {
    for (const project of ownedProjects()) {
      try {
        await publishOne(project);
      } catch (err) {
        log.warn?.(`[projectSync] could not publish project ${project.id}:`, err?.code || err?.message || err);
        retryLater();
      }
    }
  }

  function syncWatchers() {
    const wanted = sharedProjectIds();
    for (const [pid, w] of watchers) {
      if (!wanted.has(pid)) { try { w.unsub(); } catch {} watchers.delete(pid); }
    }
    wanted.forEach(pid => {
      if (watchers.has(pid)) return;
      const w = { ready: false, unsub: () => {} };
      watchers.set(pid, w);
      w.unsub = transport.watchRecords(pid, docs => handleRemote(pid, docs), err => {
        log.warn?.(`[projectSync] watch ${pid} failed:`, err?.code || err?.message || err);
        w.error = true;
        emitStatus();
      });
    });
  }

  function handleRemote(projectId, docs) {
    if (stopped) return;
    const known = (state.records[projectId] ||= {});
    const revs = (state.revs[projectId] ||= {});
    const local = new Map(store.getSyncRecords(projectId).map(r => [docIdFor(r.kind, r.id), wireJson(r.record)]));
    const upserts = [];
    const deletes = [];
    const removed = []; // deleted by a teammate: { kind, id, title }
    const seen = new Set();
    const baseKey = id => `${projectId}/${id}`;

    // Records that are in sync can serve as the merge base for later edits.
    local.forEach((json, id) => { if (json && known[id] === hashString(json) && !base.has(baseKey(id))) base.set(baseKey(id), json); });

    docs.forEach(doc => {
      if (!doc?.id || typeof doc.data !== 'string') return;
      seen.add(doc.id);
      const h = hashString(doc.data);
      const rev = Number(doc.rev) || 0;
      if (known[doc.id] === h) { revs[doc.id] = Math.max(revs[doc.id] || 0, rev); base.set(baseKey(doc.id), doc.data); return; } // nothing new
      const mine = local.get(doc.id);
      revs[doc.id] = rev;
      if (mine && hashString(mine) === h) { known[doc.id] = h; base.set(baseKey(doc.id), doc.data); return; } // same content already
      const ref = parseDocId(doc.id);
      let record;
      try { record = JSON.parse(doc.data); } catch { return; }
      if (!ref || record?.id !== ref.id) return;

      const editedHere = mine && known[doc.id] !== undefined && hashString(mine) !== known[doc.id];
      const baseJson = base.get(baseKey(doc.id));
      if (editedHere && baseJson) {
        // Both sides changed it: keep both sets of changes.
        const { merged, conflicts } = mergeRecords(JSON.parse(baseJson), JSON.parse(mine), record);
        upserts.push({ kind: ref.kind, record: merged });
        onConflict({ projectId, kind: ref.kind, id: ref.id, title: merged.title || merged.name || '', fields: conflicts });
      } else {
        if (editedHere) onConflict({ projectId, kind: ref.kind, id: ref.id, title: record.title || record.name || '', fields: ['*'] });
        upserts.push({ kind: ref.kind, record }); // teammate's newer version
      }
      known[doc.id] = h;
      base.set(baseKey(doc.id), doc.data);
    });

    Object.keys(known).forEach(docId => {
      if (seen.has(docId)) return;
      const mine = local.get(docId);
      const editedHere = mine && hashString(mine) !== known[docId];
      delete known[docId];
      delete revs[docId];
      base.delete(baseKey(docId));
      // Deleted by a teammate. Keep it only if it was edited here meanwhile
      // (it will be uploaded again by the next push).
      if (mine && !editedHere) {
        const ref = parseDocId(docId);
        if (ref) {
          deletes.push(ref);
          let title = '';
          try { const rec = JSON.parse(mine); title = rec.title || rec.name || ''; } catch {}
          removed.push({ ...ref, title });
        }
      }
    });

    saveState();
    if (upserts.length || deletes.length) {
      store.applyRemoteRecords(projectId, { upserts, deletes });
      onRemoteChange(projectId);
    }
    // The first read only catches up; deletions are news only after that.
    const w = watchers.get(projectId);
    if (removed.length && w?.ready) onRemoteDelete(projectId, removed);
    if (w) { w.ready = true; w.error = false; }
    schedule();
  }

  // Local changes not uploaded yet.
  function pendingChanges(projectId, { quiet = false } = {}) {
    const known = (state.records[projectId] ||= {});
    const revs = (state.revs[projectId] ||= {});
    const upserts = [];
    const seen = new Set();
    store.getSyncRecords(projectId).forEach(({ kind, id, record }) => {
      const data = wireJson(record);
      if (data === null) { if (!quiet) log.warn?.(`[projectSync] ${kind} ${id} is too large to share`); return; }
      const docId = docIdFor(kind, id);
      seen.add(docId);
      const h = hashString(data);
      if (known[docId] !== h) upserts.push({ docId, kind, id, data, h, rev: (revs[docId] || 0) + 1 });
    });
    const deletes = Object.keys(known).filter(docId => !seen.has(docId) && !APPEND_ONLY_KINDS.has(parseDocId(docId)?.kind));
    return { upserts, deletes };
  }

  // 'idle' (nothing shared), 'syncing', 'synced', or 'error' (retrying).
  function currentStatus() {
    if (failing || [...watchers.values()].some(w => w.error)) return 'error';
    if (!watchers.size) return 'idle';
    for (const [pid, w] of watchers) {
      if (!w.ready) return 'syncing';
      const { upserts, deletes } = pendingChanges(pid, { quiet: true });
      if (upserts.length || deletes.length) return 'syncing';
    }
    return 'synced';
  }

  function emitStatus() {
    if (stopped) return;
    const status = currentStatus();
    if (status === lastStatus) return;
    lastStatus = status;
    try { onStatus(status); } catch {}
  }

  // Changes this user's role may not make (e.g. made before being moved to
  // Viewer) would be refused by the server forever. Put the team's version
  // back instead and say so.
  function revertRefused(projectId, upserts, deletes) {
    const known = state.records[projectId];
    const revs = state.revs[projectId];
    const restore = [];
    const remove = [];
    const items = [];
    const titleOf = (json) => { try { const r = JSON.parse(json); return r.title || r.name || ''; } catch { return ''; } };
    upserts.forEach(u => {
      const cloud = base.get(`${projectId}/${u.docId}`);
      if (cloud) restore.push({ kind: u.kind, record: JSON.parse(cloud) });
      else remove.push({ kind: u.kind, id: u.id }); // never shared: nothing to go back to
      items.push({ kind: u.kind, id: u.id, title: titleOf(u.data) });
    });
    deletes.forEach(docId => {
      const ref = parseDocId(docId);
      const cloud = base.get(`${projectId}/${docId}`);
      if (ref && cloud) {
        restore.push({ kind: ref.kind, record: JSON.parse(cloud) });
        items.push({ ...ref, title: titleOf(cloud) });
      } else {
        // Unknown content: forget it so the next read brings it back.
        delete known[docId];
        delete revs[docId];
      }
    });
    saveState();
    if (restore.length || remove.length) {
      store.applyRemoteRecords(projectId, { upserts: restore, deletes: remove });
      onRemoteChange(projectId);
    }
    if (items.length) onRefused(projectId, items);
  }

  async function pushProject(projectId) {
    const known = (state.records[projectId] ||= {});
    const revs = (state.revs[projectId] ||= {});
    const pending = pendingChanges(projectId);
    const role = store.getUserRole(projectId);
    const allowed = kind => canWriteKind(role, kind);
    const refusedUps = pending.upserts.filter(u => !allowed(u.kind));
    const refusedDels = pending.deletes.filter(d => !allowed(parseDocId(d)?.kind));
    if (refusedUps.length || refusedDels.length) revertRefused(projectId, refusedUps, refusedDels);
    const upserts = pending.upserts.filter(u => allowed(u.kind));
    const deletes = pending.deletes.filter(d => allowed(parseDocId(d)?.kind));

    const commit = async (up, del) => {
      await transport.commitRecords(projectId, { upserts: up.map(({ h, ...u }) => u), deletes: del });
      up.forEach(u => { known[u.docId] = u.h; revs[u.docId] = u.rev; base.set(`${projectId}/${u.docId}`, u.data); });
      del.forEach(d => { delete known[d]; delete revs[d]; base.delete(`${projectId}/${d}`); });
      saveState();
    };

    while (upserts.length || deletes.length) {
      const up = upserts.splice(0, BATCH_LIMIT);
      const del = deletes.splice(0, BATCH_LIMIT - up.length);
      try {
        await commit(up, del);
      } catch (err) {
        if (up.length + del.length > 1) {
          // One outdated record refuses the whole batch. Send them one by one so
          // the rest still go through; the outdated ones merge on the next read.
          for (const u of up) { try { await commit([u], []); } catch {} }
          for (const d of del) { try { await commit([], [d]); } catch {} }
        }
        log.warn?.(`[projectSync] some changes for ${projectId} were not uploaded yet:`, err?.code || err?.message || err);
        retryLater();
        return;
      }
    }
  }

  async function flush() {
    if (stopped) return;
    if (flushing) { again = true; return; }
    flushing = true;
    failing = false;
    try {
      await publishOwned();
      syncWatchers();
      for (const [pid, w] of watchers) {
        // Only upload once the cloud copy has been read, so stale local data
        // never overwrites a teammate's newer changes.
        if (w.ready) await pushProject(pid);
      }
    } finally {
      flushing = false;
      emitStatus();
      if (again && !stopped) { again = false; schedule(); }
    }
  }

  function schedule() {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
  }

  let retryTimer = null;
  function retryLater() {
    failing = true;
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; schedule(); }, RETRY_MS);
  }

  migrateLegacyProjects();
  const unsubscribeStore = store.subscribe(() => schedule());
  schedule();

  return {
    // Ids of projects the cloud lists this user as a member of.
    setRemoteProjects(ids) {
      remoteProjects.clear();
      ids.forEach(id => { if (id && id !== LEGACY_DEFAULT_PROJECT_ID) remoteProjects.add(id); });
      schedule();
    },
    flushNow: flush,
    // Invitations can only be created for a published project; make sure the
    // owner's project is in the cloud first. Throws if publishing fails.
    async ensurePublished(projectId) {
      const project = ownedProjects().find(p => p.id === projectId);
      if (project) await publishOne(project);
      schedule();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(retryTimer);
      unsubscribeStore();
      for (const w of watchers.values()) { try { w.unsub(); } catch {} }
      watchers.clear();
    }
  };
}
