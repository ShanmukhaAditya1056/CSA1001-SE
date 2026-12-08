// DevTrack unit tests: project data is shared between teammates' accounts
import assert from 'node:assert';
import { createProjectSync, wireJson, hashString, mergeRecords } from '../../src/projectSync.js';
import { canWriteKind } from '../../src/rules.js';

function makeStorage() {
  const data = {};
  return {
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => { data[key] = String(value); },
    removeItem: (key) => { delete data[key]; },
    clear: () => { Object.keys(data).forEach(key => delete data[key]); }
  };
}

const tick = (ms = 40) => new Promise(r => setTimeout(r, ms));

// In-memory stand-in for Firestore that applies the same membership checks as firestore.rules.
function makeCloud() {
  const projects = {};
  const records = {}; // projectId -> Map(docId -> doc)
  const watchers = {}; // projectId -> Set({ uid, fn })
  const paused = new Set();
  const snapshot = (pid) => [...(records[pid] || new Map()).values()].map(d => ({ ...d }));
  const notify = (pid) => (watchers[pid] || new Set()).forEach(w => { if (!paused.has(w.uid)) setTimeout(() => w.fn(snapshot(pid)), 0); });
  const canAccess = (pid, uid) => {
    const p = projects[pid];
    return Boolean(p && (p.createdBy === uid || (p.memberIds || []).includes(uid)));
  };
  return {
    projects,
    records,
    // While paused, an account's listener hears nothing (its view goes stale).
    pause(uid) { paused.add(uid); },
    resume(uid) { paused.delete(uid); Object.keys(watchers).forEach(notify); },
    transportFor(uid) {
      return {
        async publishProject(pid, { fields, members, removedUids = [] }) {
          const p = projects[pid];
          if (p && p.createdBy && p.createdBy !== uid) throw Object.assign(new Error('denied'), { code: 'permission-denied' });
          const next = p || { members: {}, memberIds: [] };
          Object.assign(next, fields);
          Object.assign(next.members, members);
          removedUids.forEach(u => { delete next.members[u]; });
          next.memberIds = [...new Set([...next.memberIds, ...Object.keys(members)])].filter(u => !removedUids.includes(u));
          projects[pid] = next;
        },
        async commitRecords(pid, { upserts = [], deletes = [] }) {
          if (!canAccess(pid, uid)) throw Object.assign(new Error('denied'), { code: 'permission-denied' });
          const m = (records[pid] ||= new Map());
          // Same as the rules: a create may use any rev, an update must be stored rev + 1; all or nothing.
          if (upserts.some(u => m.has(u.docId) && u.rev !== (m.get(u.docId).rev || 0) + 1)) throw Object.assign(new Error('stale'), { code: 'permission-denied' });
          upserts.forEach(u => m.set(u.docId, { id: u.docId, kind: u.kind, data: u.data, rev: u.rev }));
          deletes.forEach(d => m.delete(d));
          notify(pid);
        },
        watchRecords(pid, onDocs, onError) {
          if (!canAccess(pid, uid)) { setTimeout(() => onError({ code: 'permission-denied' }), 0); return () => {}; }
          const w = { uid, fn: onDocs };
          (watchers[pid] ||= new Set()).add(w);
          setTimeout(() => onDocs(snapshot(pid)), 0);
          return () => watchers[pid].delete(w);
        }
      };
    }
  };
}

async function freshStore(tag) {
  const { store } = await import(`../../src/store.js?account=${tag}`);
  store._data = null;
  store.resetData();
  return store;
}

const quiet = { warn: () => {} };

export async function runProjectSyncTests() {
  console.log('\n--- [UNIT TESTS] Shared Project Data Between Accounts ---');
  global.localStorage = makeStorage();
  global.sessionStorage = makeStorage();
  const cloud = makeCloud();

  // Account A owns a project and has invited B (B accepted as Developer).
  const A = await freshStore('a');
  A.setFirebaseUser({ uid: 'uid-a', email: 'a@team.io', displayName: 'Ana Owner' });
  const project = A.createProject({ name: 'Shared App', key: 'SHA', description: 'team project' }).data;
  A.setActiveProjectId(project.id);
  A._load().members.push({ id: 'mem-b', projectId: project.id, userId: 'uid-b', userName: 'Ben', userEmail: 'b@team.io', role: 'Developer', addedAt: new Date().toISOString() });
  A._save();

  const syncA = createProjectSync({ store: A, transport: cloud.transportFor('uid-a'), userId: 'uid-a', storage: makeStorage(), debounceMs: 5, log: quiet });
  await tick();
  const published = cloud.projects[project.id];
  assert.strictEqual(published?.createdBy, 'uid-a', 'Owner publishes the project');
  assert.deepStrictEqual([...published.memberIds].sort(), ['uid-a', 'uid-b'], 'Invited member gets access');
  assert.strictEqual(published.members['uid-b'].role, 'Developer');
  console.log('✓ Owner publishes the project with its members and roles');

  // 1. A task added by A shows up for B
  const taskA = A.createTask(project.id, { title: 'Build login' }).data;
  await tick();

  const B = await freshStore('b');
  B.setFirebaseUser({ uid: 'uid-b', email: 'b@team.io', displayName: 'Ben' });
  B.syncRemoteProject({ id: project.id, ...cloud.projects[project.id] });
  assert.ok(B.getProjects().some(p => p.id === project.id), 'B sees the project');
  assert.strictEqual(B.getUserRole(project.id), 'Developer', 'B has the invited role');
  const bChanges = [];
  const bConflicts = [];
  const bDeletes = [];
  const bStatuses = [];
  const bRefused = [];
  const syncB = createProjectSync({ store: B, transport: cloud.transportFor('uid-b'), userId: 'uid-b', storage: makeStorage(), debounceMs: 5, onRemoteChange: pid => bChanges.push(pid), onConflict: c => bConflicts.push(c), onRemoteDelete: (pid, items) => bDeletes.push(...items.map(i => ({ pid, ...i }))), onStatus: s => bStatuses.push(s), onRefused: (pid, items) => bRefused.push(...items), log: quiet });
  syncB.setRemoteProjects([project.id]);
  await tick();
  assert.strictEqual(B.getTask(taskA.id)?.title, 'Build login', "A's task reaches B");
  assert.ok(bChanges.includes(project.id), 'B is told to refresh');
  assert.strictEqual(bDeletes.length, 0, 'Catching up on first load reports no deletions');
  console.log("✓ A task created in one account appears in the teammate's account");

  // 2. B's edits and new records reach A
  const upd = B.updateTask(taskA.id, { status: 'To Do' }); assert.ok(!upd.error, upd.error);
  const bug = B.createBug(project.id, { title: 'Crash on submit', severity: 'High', priority: 'P1', stepsToReproduce: 'tap' }).data;
  await tick();
  assert.strictEqual(A.getTask(taskA.id).status, 'To Do', "B's status change reaches A");
  assert.strictEqual(A.getBug(bug.id)?.title, 'Crash on submit', "B's bug reaches A");
  console.log("✓ Teammate's edits and new records sync back to the owner");

  // 3. Deletions propagate
  assert.ok(!A.deleteTask(taskA.id).error);
  await tick();
  assert.strictEqual(B.getTask(taskA.id), undefined, 'Deleted task disappears for B');
  assert.deepStrictEqual(bDeletes, [{ pid: project.id, kind: 'tasks', id: taskA.id, title: 'Build login' }], 'B is told what a teammate deleted');
  assert.strictEqual(bStatuses.at(-1), 'synced', 'B reports everything shared');
  console.log('✓ Deleting a record removes it for everyone, and teammates are told');

  // 4. No echo writes once both sides agree
  const before = JSON.stringify([...cloud.records[project.id].values()]);
  A._save(); B._save();
  await tick();
  assert.strictEqual(JSON.stringify([...cloud.records[project.id].values()]), before, 'Unchanged data is not re-uploaded');
  console.log('✓ Unchanged data is not uploaded again');

  // 4b. Changes the role no longer allows are undone instead of retried forever
  const cloudBugBefore = cloud.records[project.id].get(`bugs__${bug.id}`).data;
  assert.ok(!B.updateBug(bug.id, { title: 'Edited before demotion' }).error);
  const orphan = B.createTask(project.id, { title: 'Made before demotion' }).data;
  B._load().members.find(mm => mm.projectId === project.id && mm.userId === 'uid-b').role = 'Viewer'; // owner demoted B meanwhile
  B._save();
  await tick();
  assert.strictEqual(cloud.records[project.id].get(`bugs__${bug.id}`).data, cloudBugBefore, 'Refused edit is not uploaded');
  assert.strictEqual(B.getBug(bug.id).title, 'Crash on submit', "B's copy goes back to the team's version");
  assert.strictEqual(B.getTask(orphan.id), undefined, 'A record the role may not create is removed locally');
  assert.ok(![...cloud.records[project.id].keys()].includes(`tasks__${orphan.id}`), 'and never reaches the cloud');
  assert.deepStrictEqual(bRefused.map(i => i.title).sort(), ['Edited before demotion', 'Made before demotion'], 'B is told which changes were undone');
  assert.strictEqual(bStatuses.at(-1), 'synced', 'Nothing is left stuck as unsynced');
  B._load().members.find(mm => mm.projectId === project.id && mm.userId === 'uid-b').role = 'Developer';
  B._save();
  await tick();
  assert.strictEqual(bRefused.length, 2, 'No further refusals once the role allows it again');
  console.log("✓ Changes the user's role does not allow are undone, not retried forever");

  // 5. A record deleted while an account was offline is not resurrected
  syncA.stop();
  const reqB = B.createRequirement(project.id, { title: 'Export CSV', description: 'd', acceptanceCriteria: 'a' }).data;
  await tick();
  assert.strictEqual(A.getRequirement(reqB.id), undefined, 'A is offline');
  const stateA = makeStorage();
  const syncA2 = createProjectSync({ store: A, transport: cloud.transportFor('uid-a'), userId: 'uid-a', storage: stateA, debounceMs: 5, log: quiet });
  await tick();
  assert.strictEqual(A.getRequirement(reqB.id)?.title, 'Export CSV', 'A catches up when back online');
  syncA2.stop();
  assert.ok(!B.deleteRequirement(reqB.id).error);
  await tick();
  const syncA3 = createProjectSync({ store: A, transport: cloud.transportFor('uid-a'), userId: 'uid-a', storage: stateA, debounceMs: 5, log: quiet });
  await tick();
  assert.strictEqual(A.getRequirement(reqB.id), undefined, 'Requirement deleted by B is removed for A');
  assert.ok(![...cloud.records[project.id].keys()].some(k => k.includes(reqB.id)), 'and is not uploaded again');
  console.log('✓ Records deleted while offline are removed, not re-uploaded');

  // 5b. Simultaneous edits to different fields are both kept
  const shared5 = A.createTask(project.id, { title: 'Payment page' }).data;
  await tick();
  assert.ok(B.getTask(shared5.id), 'B has the task');
  cloud.pause('uid-b');                       // B has not heard of A's edit yet
  assert.ok(!A.updateTask(shared5.id, { title: 'Payment page v2' }).error);
  await tick();
  assert.ok(!B.updateTask(shared5.id, { status: 'To Do' }).error);
  await tick();                               // B's upload is refused: it is based on an old version
  assert.strictEqual(JSON.parse(cloud.records[project.id].get(`tasks__${shared5.id}`).data).status, 'Backlog', "B's outdated upload did not overwrite A's edit");
  cloud.resume('uid-b');
  await tick(80);
  for (const s of [A, B]) {
    assert.strictEqual(s.getTask(shared5.id).title, 'Payment page v2', "A's title survives");
    assert.strictEqual(s.getTask(shared5.id).status, 'To Do', "B's status survives");
  }
  assert.ok(bConflicts.every(c => c.fields.length === 0), 'Different fields: nothing was overridden');
  console.log('\u2713 Two people editing different fields at once: both changes are kept');

  // 5c. Simultaneous edits to the same field: the teammate's value wins and it is reported
  bConflicts.length = 0;
  cloud.pause('uid-b');
  assert.ok(!A.updateTask(shared5.id, { title: 'Checkout' }).error);
  await tick();
  assert.ok(!B.updateTask(shared5.id, { title: 'Billing' }).error);
  await tick();
  cloud.resume('uid-b');
  await tick(80);
  assert.strictEqual(A.getTask(shared5.id).title, B.getTask(shared5.id).title, 'Both accounts end up with the same title');
  assert.strictEqual(B.getTask(shared5.id).title, 'Checkout', 'The version already in the cloud wins');
  assert.deepStrictEqual(bConflicts.map(c => c.fields), [['title']], 'The overridden field is reported');
  console.log('\u2713 Same field edited at once: one value wins everywhere and the other person is told');

  // 5d. The merge itself
  const m1 = mergeRecords({ a: 1, b: 1, updatedAt: '1' }, { a: 2, b: 1, updatedAt: '3' }, { a: 1, b: 5, updatedAt: '2' });
  assert.deepStrictEqual(m1, { merged: { a: 2, b: 5, updatedAt: '3' }, conflicts: [] });
  const m2 = mergeRecords({ tags: ['x'] }, { tags: ['x', 'y'] }, { tags: ['z'] });
  assert.deepStrictEqual(m2, { merged: { tags: ['z'] }, conflicts: ['tags'] });
  const m3 = mergeRecords({ a: 1, gone: true }, { a: 1 }, { a: 2, gone: true });
  assert.deepStrictEqual(m3.merged, { a: 2 }, 'A field removed locally stays removed');
  console.log('\u2713 Field-by-field merge keeps each side\'s changes');

  // 6a. Team working preferences set by the owner apply to teammates
  assert.ok(!A.updateProject(project.id, { preferences: { wipEnforcement: 'strict', sprintDurationWeeks: 3 } }).error);
  await tick();
  assert.deepStrictEqual(cloud.projects[project.id].preferences, { wipEnforcement: 'strict', sprintDurationWeeks: 3 });
  B.syncRemoteProject({ id: project.id, ...cloud.projects[project.id] });
  assert.strictEqual(B.getProject(project.id).preferences.wipEnforcement, 'strict', 'B adopts the owner preferences');
  console.log("✓ The owner's team working preferences reach teammates");

  // 6b. Project activity (audit log) is shared; trimming the local log never deletes teammates' history
  const t2 = A.createTask(project.id, { title: 'Temp' }).data;
  await tick();
  assert.ok(!A.deleteTask(t2.id).error);
  await tick();
  const shared = B.getAuditLogs().find(l => l.type === 'TASK_DELETED' && l.title.includes('Temp'));
  assert.ok(shared, "A's deletion shows in B's activity log");
  assert.strictEqual(shared.projectId, project.id);
  const auditDocs = () => [...cloud.records[project.id].keys()].filter(k => k.startsWith('auditLogs__')).length;
  const before6b = auditDocs();
  A._load().auditLogs = A._load().auditLogs.slice(0, 1);
  A._save();
  await tick();
  assert.strictEqual(auditDocs(), before6b, 'Trimming the local log deletes nothing in the cloud');
  A.setFirebaseUser({ uid: 'uid-a', email: 'a@team.io', displayName: 'Ana Owner' });
  await tick();
  assert.ok(!B.getAuditLogs().some(l => l.type === 'FIREBASE_AUTH_LOGIN' && l.projectId), 'Sign-in entries stay personal');
  console.log('✓ Project activity is shared; sign-ins stay personal; trimming never deletes history');

  // 6c. A new project is published on demand before inviting to it
  const fresh = A.createProject({ name: 'Brand New', key: 'BRN' }).data;
  await syncA3.ensurePublished(fresh.id);
  assert.strictEqual(cloud.projects[fresh.id]?.createdBy, 'uid-a', 'Published immediately for the invitation');
  console.log('✓ A brand-new project is published before an invitation is sent');

  // 6. Removing a member revokes their access
  const memB = A.getMembers(project.id).find(m => m.userId === 'uid-b');
  A._load().members = A._load().members.filter(m => m.id !== memB.id);
  A._save();
  await tick();
  assert.ok(!cloud.projects[project.id].memberIds.includes('uid-b'), 'Removed member loses access');
  console.log('✓ Removing a member revokes their access to the project data');

  // 7. Outsiders cannot read or write the project
  const outsider = cloud.transportFor('uid-x');
  await assert.rejects(outsider.commitRecords(project.id, { upserts: [{ docId: 'tasks__x', kind: 'tasks', id: 'x', data: '{}' }] }));
  console.log('✓ Accounts outside the project are refused');

  // 8. The legacy default project (same id in every browser) gets a unique id before sharing
  const C = await freshStore('c');
  C.setFirebaseUser({ uid: 'uid-c', email: 'c@solo.io', displayName: 'Cy' });
  const cd = C._load();
  const defaultProj = cd.projects[0];
  C.remapProjectId(defaultProj.id, 'proj-001');
  C.claimProjectOwnership('proj-001', 'system');
  cd.projects[0].createdBy = 'system';
  C._save();
  assert.strictEqual(C.getUserRole('proj-001'), 'Owner');
  const syncC = createProjectSync({ store: C, transport: cloud.transportFor('uid-c'), userId: 'uid-c', storage: makeStorage(), debounceMs: 5, log: quiet });
  await tick();
  const migrated = C.getProjects()[0];
  assert.notStrictEqual(migrated.id, 'proj-001', 'Default project gets a unique id');
  assert.strictEqual(migrated.createdBy, 'uid-c', 'and an explicit owner');
  assert.strictEqual(C.getUserRole(migrated.id), 'Owner', 'membership moves with it');
  assert.ok(!cloud.projects['proj-001'] && cloud.projects[migrated.id], 'Only the unique id is published');
  console.log('✓ The legacy default project is given a unique id before it is shared');

  // 9. Oversized screenshots stay local instead of breaking the upload
  const big = { id: 'b1', title: 't', screenshot: 'x'.repeat(950000) };
  const wire = JSON.parse(wireJson(big));
  assert.strictEqual(wire.screenshot, undefined);
  assert.strictEqual(wire.screenshotOmitted, true);
  assert.strictEqual(wireJson({ id: 'ok', title: 'small' }), JSON.stringify({ id: 'ok', title: 'small' }));
  assert.notStrictEqual(hashString('a'), hashString('b'));
  console.log('✓ Oversized screenshots are kept local so other changes still sync');

  // 10. Sync status: failed uploads report 'error' and recover once uploads work again
  syncC.stop();
  const cTransport = cloud.transportFor('uid-c');
  let offline = true;
  const flaky = { ...cTransport, async commitRecords(...args) { if (offline) throw new Error('network down'); return cTransport.commitRecords(...args); } };
  const cStatuses = [];
  const syncC2 = createProjectSync({ store: C, transport: flaky, userId: 'uid-c', storage: makeStorage(), debounceMs: 5, onStatus: s => cStatuses.push(s), log: quiet });
  C.createTask(migrated.id, { title: 'Offline task' });
  await tick(80);
  assert.strictEqual(cStatuses.at(-1), 'error', 'Failed upload reports error');
  offline = false;
  C._save();
  await tick(80);
  assert.strictEqual(cStatuses.at(-1), 'synced', 'Status recovers after a successful upload');
  assert.ok([...cloud.records[migrated.id].values()].some(d => d.data.includes('Offline task')), 'The pending task was uploaded');
  console.log('✓ Sync status reports failed uploads and recovers');

  const idleStatuses = [];
  const D = await freshStore('d');
  D.setFirebaseUser({ uid: 'uid-d', email: 'd@solo.io', displayName: 'Dee' });
  const syncD = createProjectSync({ store: D, transport: { ...cloud.transportFor('uid-d'), async publishProject() { throw new Error('down'); } }, userId: 'uid-d', storage: makeStorage(), debounceMs: 5, onStatus: s => idleStatuses.push(s), log: quiet });
  await tick();
  assert.ok(!idleStatuses.includes('synced'), 'A project that never reached the cloud is not reported as synced');
  assert.strictEqual(idleStatuses.at(-1), 'error', 'and the failure is shown');
  console.log('✓ Sync status never claims "synced" for unpublished work');

  // 11. The app's table of who may write what matches firestore.rules (writersOf)
  const RULES_WRITERS = {
    requirements: ['Owner', 'Developer'], requirementHistory: ['Owner', 'Developer'], sprints: ['Owner', 'Developer'], tasks: ['Owner', 'Developer'],
    testCases: ['Owner', 'Tester'], testRuns: ['Owner', 'Tester'], bugs: ['Owner', 'Developer', 'Tester'], releases: ['Owner'],
    auditLogs: ['Owner', 'Developer', 'Tester', 'Viewer']
  };
  for (const [kind, writers] of Object.entries(RULES_WRITERS)) {
    for (const role of ['Owner', 'Developer', 'Tester', 'Viewer']) {
      assert.strictEqual(canWriteKind(role, kind), writers.includes(role), `${role} / ${kind} must match firestore.rules`);
    }
    assert.strictEqual(canWriteKind(null, kind), false, `non-members never write ${kind}`);
  }
  console.log('✓ Role table matches the server rules for every record kind');

  syncA3.stop(); syncB.stop(); syncC2.stop(); syncD.stop();
  console.log('✓ All 20 Shared Project Data tests PASSED!\n');
}
