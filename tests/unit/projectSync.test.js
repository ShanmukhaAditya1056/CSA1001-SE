// DevTrack unit tests: project data is shared between teammates' accounts
import assert from 'node:assert';
import { createProjectSync, wireJson, hashString } from '../../src/projectSync.js';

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
  const watchers = {}; // projectId -> Set(fn)
  const notify = (pid) => (watchers[pid] || new Set()).forEach(fn => setTimeout(() => fn([...(records[pid] || new Map()).values()]), 0));
  const canAccess = (pid, uid) => {
    const p = projects[pid];
    return Boolean(p && (p.createdBy === uid || (p.memberIds || []).includes(uid)));
  };
  return {
    projects,
    records,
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
          upserts.forEach(u => m.set(u.docId, { id: u.docId, kind: u.kind, data: u.data }));
          deletes.forEach(d => m.delete(d));
          notify(pid);
        },
        watchRecords(pid, onDocs, onError) {
          if (!canAccess(pid, uid)) { setTimeout(() => onError({ code: 'permission-denied' }), 0); return () => {}; }
          (watchers[pid] ||= new Set()).add(onDocs);
          setTimeout(() => onDocs([...(records[pid] || new Map()).values()]), 0);
          return () => watchers[pid].delete(onDocs);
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
  const syncB = createProjectSync({ store: B, transport: cloud.transportFor('uid-b'), userId: 'uid-b', storage: makeStorage(), debounceMs: 5, onRemoteChange: pid => bChanges.push(pid), log: quiet });
  syncB.setRemoteProjects([project.id]);
  await tick();
  assert.strictEqual(B.getTask(taskA.id)?.title, 'Build login', "A's task reaches B");
  assert.ok(bChanges.includes(project.id), 'B is told to refresh');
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
  console.log('✓ Deleting a record removes it for everyone');

  // 4. No echo writes once both sides agree
  const before = JSON.stringify([...cloud.records[project.id].values()]);
  A._save(); B._save();
  await tick();
  assert.strictEqual(JSON.stringify([...cloud.records[project.id].values()]), before, 'Unchanged data is not re-uploaded');
  console.log('✓ Unchanged data is not uploaded again');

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

  syncA3.stop(); syncB.stop(); syncC.stop();
  console.log('✓ All 10 Shared Project Data tests PASSED!\n');
}
