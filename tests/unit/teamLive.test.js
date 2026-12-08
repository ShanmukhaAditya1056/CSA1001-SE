// DevTrack unit tests: presence and team activity reach teammates on other accounts
import assert from 'node:assert';

function makeStorage() {
  const data = {};
  return {
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => { data[key] = String(value); },
    removeItem: (key) => { delete data[key]; },
    clear: () => { Object.keys(data).forEach(key => delete data[key]); }
  };
}

// Just enough DOM for showToast; counts the toasts shown.
function stubDocument() {
  const shown = [];
  const el = () => ({ className: '', innerHTML: '', classList: { add() {} }, remove() {}, querySelector: () => ({ set textContent(v) { shown.push(v); } }) });
  global.document = { getElementById: () => ({ appendChild() {} }), createElement: el };
  return shown;
}

// Fake cloud: projects/{pid}/live/{uid} documents with partial (masked) updates.
function makeLiveCloud() {
  const docs = {};
  const watchers = {};
  return {
    docs,
    emit(pid) { (watchers[pid] || []).forEach(fn => fn(Object.entries(docs[pid] || {}).map(([id, d]) => ({ id, ...d })))); },
    transport: {
      async publish(pid, uid, fields) { ((docs[pid] ||= {})[uid] ||= {}); Object.assign(docs[pid][uid], fields); },
      watch(pid, onDocs) { (watchers[pid] ||= []).push(onDocs); return () => { watchers[pid] = watchers[pid].filter(f => f !== onDocs); }; }
    }
  };
}

const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

export async function runTeamLiveTests() {
  console.log('\n--- [UNIT TESTS] Live Presence & Team Activity Across Accounts ---');
  global.localStorage = makeStorage();
  global.sessionStorage = makeStorage();
  const toasts = stubDocument();

  const { store } = await import('../../src/store.js');
  store._data = null;
  store.resetData();
  store.setFirebaseUser({ uid: 'me', email: 'me@team.io', displayName: 'Mia' });
  const project = store.createProject({ name: 'Live', key: 'LIVE' }).data;
  store.setActiveProjectId(project.id);
  const { teamCollab } = await import('../../src/collab.js');
  // After import, so the engine's same-browser heartbeat (window-only) stays off.
  global.window = { location: { hash: '#/board' }, dispatchEvent() {} };
  const cloud = makeLiveCloud();
  const pid = project.id;

  // My own earlier action is already in the cloud (e.g. from another device).
  cloud.docs[pid] = { me: { uid: 'me', name: 'Mia', lastSeen: Date.now(), actions: JSON.stringify([{ id: 'act-old-mine', title: 'Earlier', details: 'x', timestamp: 1 }]) } };

  teamCollab.attachRemote(cloud.transport);
  await tick();
  assert.ok(Number(cloud.docs[pid].me.lastSeen) > 0, 'Heartbeat published');
  console.log('✓ This user publishes a presence heartbeat for the open project');

  // A teammate is online and did something before this session started.
  cloud.docs[pid].tom = { uid: 'tom', name: 'Tom', email: 't@team.io', lastSeen: Date.now(), actions: JSON.stringify([{ id: 'act-1', action: 'TASK_MOVED', title: 'Moved Login', details: 'To Do', timestamp: Date.now() - 5000 }]) };
  cloud.emit(pid);
  const online = teamCollab.getOnlineMembers().map(m => m.id);
  assert.deepStrictEqual(online.sort(), ['me', 'tom'], 'Teammate on another account shows as online');
  assert.strictEqual(toasts.length, 0, 'Earlier actions do not pop up as toasts');
  assert.ok(teamCollab.getRecentActivities().some(a => a.id === 'act-1'), 'but appear in the activity feed');
  console.log('✓ Teammates on other accounts appear online; earlier activity fills the feed quietly');

  // A new action by the teammate pops up, attributed to them even if the payload lies.
  const events = [];
  const off = teamCollab.onActivity(e => events.push(e));
  cloud.docs[pid].tom.actions = JSON.stringify([
    { id: 'act-2', action: 'DEFECT_LOGGED', title: 'Crash <b>on</b> save', details: 'High', user: { id: 'me', name: 'Mia' }, timestamp: Date.now() },
    { id: 'act-1', action: 'TASK_MOVED', title: 'Moved Login', details: 'To Do', timestamp: Date.now() - 5000 }
  ]);
  cloud.emit(pid);
  assert.strictEqual(toasts.length, 1, 'New teammate action shows one toast');
  assert.ok(toasts[0].startsWith('⚡ Tom: Crash <b>on</b> save'), 'Toast names the real sender, shown as plain text');
  assert.strictEqual(events[0].user.id, 'tom', 'Sender cannot be spoofed');
  cloud.emit(pid);
  assert.strictEqual(toasts.length, 1, 'The same action is not shown twice');
  off();
  console.log('✓ New teammate actions pop up once, attributed to the real sender');

  // My actions are added to my cloud history without dropping earlier ones.
  teamCollab.broadcastAction({ action: 'TASK_MOVED', title: 'Moved Export', details: 'Done' });
  await tick();
  const mine = JSON.parse(cloud.docs[pid].me.actions);
  assert.strictEqual(mine[0].title, 'Moved Export');
  assert.ok(mine.some(a => a.id === 'act-old-mine'), 'Earlier actions are kept');
  console.log("✓ This user's actions are shared without losing earlier ones");

  // A teammate who stopped sending heartbeats drops off.
  cloud.docs[pid].tom.lastSeen = Date.now() - 120000;
  cloud.emit(pid);
  assert.deepStrictEqual(teamCollab.getOnlineMembers().map(m => m.id), ['me'], 'Stale teammate is no longer online');
  console.log('✓ Teammates who go quiet are shown offline');

  teamCollab.detachRemote();
  delete global.document;
  delete global.window;
  console.log('✓ All 5 Live Presence & Team Activity tests PASSED!\n');
}
