// Shares project data (requirements, sprints, tasks, tests, bugs, releases)
// between teammates. Each record is one cloud document:
//   projects/{projectId}/records/{kind}__{id}  ->  { kind, id, data: <JSON>, updatedBy, updatedAt }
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

const STATE_PREFIX = 'devtrack_sync_v1_';
const MAX_DOC_CHARS = 900000; // Firestore documents are capped at 1 MiB
const BATCH_LIMIT = 400;      // Firestore commits accept at most 500 writes
const RETRY_MS = 15000;
// Legacy default project id that every browser shared; never synced as-is.
export const LEGACY_DEFAULT_PROJECT_ID = 'proj-001';

export function hashString(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + ':' + str.length;
}

export const docIdFor = (kind, id) => `${kind}__${id}`;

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
    ...upserts.map(u => ({ update: { name: r.docName(path, u.docId), fields: toFields({ kind: u.kind, id: u.id, data: u.data, updatedBy: uid, updatedAt: stamp }) } })),
    ...deletes.map(docId => ({ delete: r.docName(path, docId) }))
  ];
}

export function createProjectSync({ store, transport, userId, storage = globalThis.localStorage, debounceMs = 400, onRemoteChange = () => {}, log = console }) {
  const stateKey = STATE_PREFIX + userId;
  let state;
  try { state = JSON.parse(storage?.getItem(stateKey) || 'null'); } catch { state = null; }
  if (!state || typeof state !== 'object') state = {};
  state.records ||= {};   // projectId -> { docId: hash }
  state.published ||= {}; // projectId -> { hash, uids }

  const remoteProjects = new Set(); // projects the cloud says we belong to
  const watchers = new Map();       // projectId -> { unsub, ready }
  let timer = null;
  let flushing = false;
  let again = false;
  let stopped = false;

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
      createdBy: userId
    };
    return { fields, members };
  }

  async function publishOwned() {
    for (const project of ownedProjects()) {
      const { fields, members } = projectPayload(project);
      const uids = Object.keys(members).sort();
      const hash = hashString(JSON.stringify({ fields, members }));
      const prev = state.published[project.id];
      if (prev?.hash === hash) continue;
      const removedUids = (prev?.uids || []).filter(u => !members[u]);
      // An invitee may have created the cloud document before the owner ever
      // published it; the owner proves ownership with an invitation they sent.
      const claimInviteId = store.getProjectInvitations(project.id).find(i => i.inviterId === userId)?.id || null;
      try {
        await transport.publishProject(project.id, { fields, members, removedUids, claimInviteId });
        state.published[project.id] = { hash, uids };
        saveState();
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
      });
    });
  }

  function handleRemote(projectId, docs) {
    if (stopped) return;
    const known = (state.records[projectId] ||= {});
    const local = new Map(store.getSyncRecords(projectId).map(r => [docIdFor(r.kind, r.id), wireJson(r.record)]));
    const upserts = [];
    const deletes = [];
    const seen = new Set();

    docs.forEach(doc => {
      if (!doc?.id || typeof doc.data !== 'string') return;
      seen.add(doc.id);
      const h = hashString(doc.data);
      if (known[doc.id] === h) return;           // nothing new from the cloud
      const mine = local.get(doc.id);
      if (mine && hashString(mine) === h) { known[doc.id] = h; return; } // same content already
      const ref = parseDocId(doc.id);
      let record;
      try { record = JSON.parse(doc.data); } catch { return; }
      if (!ref || record?.id !== ref.id) return;
      upserts.push({ kind: ref.kind, record });  // teammate's newer version wins
      known[doc.id] = h;
    });

    Object.keys(known).forEach(docId => {
      if (seen.has(docId)) return;
      const mine = local.get(docId);
      const editedHere = mine && hashString(mine) !== known[docId];
      delete known[docId];
      // Deleted by a teammate. Keep it only if it was edited here meanwhile
      // (it will be uploaded again by the next push).
      if (mine && !editedHere) {
        const ref = parseDocId(docId);
        if (ref) deletes.push(ref);
      }
    });

    saveState();
    if (upserts.length || deletes.length) {
      store.applyRemoteRecords(projectId, { upserts, deletes });
      onRemoteChange(projectId);
    }
    const w = watchers.get(projectId);
    if (w) w.ready = true;
    schedule();
  }

  async function pushProject(projectId) {
    const known = (state.records[projectId] ||= {});
    const upserts = [];
    const seen = new Set();
    store.getSyncRecords(projectId).forEach(({ kind, id, record }) => {
      const data = wireJson(record);
      if (data === null) { log.warn?.(`[projectSync] ${kind} ${id} is too large to share`); return; }
      const docId = docIdFor(kind, id);
      seen.add(docId);
      const h = hashString(data);
      if (known[docId] !== h) upserts.push({ docId, kind, id, data, h });
    });
    const deletes = Object.keys(known).filter(docId => !seen.has(docId));

    while (upserts.length || deletes.length) {
      const up = upserts.splice(0, BATCH_LIMIT);
      const del = deletes.splice(0, BATCH_LIMIT - up.length);
      try {
        await transport.commitRecords(projectId, { upserts: up.map(({ h, ...u }) => u), deletes: del });
      } catch (err) {
        log.warn?.(`[projectSync] could not upload changes for ${projectId}:`, err?.code || err?.message || err);
        retryLater();
        return;
      }
      up.forEach(u => { known[u.docId] = u.h; });
      del.forEach(d => { delete known[d]; });
      saveState();
    }
  }

  async function flush() {
    if (stopped) return;
    if (flushing) { again = true; return; }
    flushing = true;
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
