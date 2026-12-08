// DevTrack Enterprise Real-Time Team Collaboration & Live Presence Engine
import { store } from './store.js';
import { showToast } from './ui.js';
import { dispatchWebhookEvent } from './webhooks.js';

const CHANNEL_NAME = 'devtrack_team_collab_bus';
const PRESENCE_TTL_MS = 15000; // 15 seconds before inactive peer is removed
// Teammates on other devices are seen through the cloud: a heartbeat every
// 30s, and they count as online for 90s after their last one.
const REMOTE_HEARTBEAT_MS = 30000;
const REMOTE_PRESENCE_TTL_MS = 90000;
const REMOTE_ACTIONS_KEPT = 20;

const str = (v, max = 300) => (typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, max);

class TeamCollabEngine {
  constructor() {
    this.channel = null;
    this.activePeers = new Map(); // userId -> { user, projectId, lastSeen, currentHash }
    this.activityLog = [];
    this.presenceListeners = new Set();
    this.activityListeners = new Set();
    this.heartbeatInterval = null;
    this.remote = null;
    this.remoteTimer = null;

    if (typeof window !== 'undefined') {
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          this.channel = new BroadcastChannel(CHANNEL_NAME);
          this.channel.onmessage = (e) => this._handleMessage(e.data);
        }
      } catch (err) {
        console.warn('[Collab] BroadcastChannel unavailable, using storage bus fallback:', err);
      }

      // Storage event fallback for older browsers
      window.addEventListener('storage', (e) => {
        if (e.key === 'devtrack_collab_event' && e.newValue) {
          try {
            const data = JSON.parse(e.newValue);
            this._handleMessage(data);
          } catch {}
        }
      });

      this._startHeartbeat();
    }
  }

  // Subscribe to live presence roster changes
  onPresenceChange(fn) {
    this.presenceListeners.add(fn);
    return () => this.presenceListeners.delete(fn);
  }

  // Subscribe to real-time team activity events
  onActivity(fn) {
    this.activityListeners.add(fn);
    return () => this.activityListeners.delete(fn);
  }

  _notifyPresence() {
    const list = this.getOnlineMembers();
    this.presenceListeners.forEach(fn => fn(list));
  }

  _notifyActivity(evt) {
    this.activityListeners.forEach(fn => fn(evt));
  }

  _startHeartbeat() {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    // Send immediate ping
    this.sendPresencePing();
    // Re-ping every 6 seconds
    this.heartbeatInterval = setInterval(() => {
      this.sendPresencePing();
      this._pruneStalePeers();
    }, 6000);
  }

  sendPresencePing() {
    const user = store.currentUser;
    const project = store.getActiveProject();
    if (!user) return;

    const ping = {
      type: 'PRESENCE_PING',
      user: {
        id: user.id,
        name: user.name || user.email,
        email: user.email,
        photoURL: user.photoURL || null
      },
      projectId: project?.id || null,
      currentHash: window.location.hash || '#/dashboard',
      timestamp: Date.now()
    };

    this._send(ping);
  }

  broadcastAction(actionData) {
    const user = store.currentUser;
    const project = store.getActiveProject();
    if (!user || !project) return;

    const payload = {
      type: 'TEAM_ACTION',
      id: 'act-' + Math.random().toString(36).slice(2, 9),
      projectId: project.id,
      projectKey: project.key,
      user: {
        id: user.id,
        name: user.name || user.email,
        email: user.email
      },
      action: actionData.action, // 'TASK_MOVED' | 'DEFECT_LOGGED' | 'REQUIREMENT_UPDATED' | 'PREFERENCES_SAVED' | 'RELEASE_PROMOTED'
      title: actionData.title,
      details: actionData.details,
      timestamp: Date.now()
    };

    // Log locally
    this._recordActivity(payload);

    // Send to other tabs / teammates
    this._send(payload);
    this._publishRemoteAction(payload);

    // Outbound Webhook Integration Dispatch
    const webhookEventMap = {
      'DEFECT_LOGGED': 'defect.created',
      'RELEASE_PROMOTED': 'release.promoted',
      'RELEASE_SIGNOFF': 'release.signed_off',
      'TASK_MOVED': 'task.moved'
    };
    const targetWebhookEvent = webhookEventMap[actionData.action];
    if (targetWebhookEvent) {
      dispatchWebhookEvent(project.id, targetWebhookEvent, {
        title: actionData.title,
        details: actionData.details
      }).catch(() => {});
    }
  }

  _send(message) {
    if (this.channel) {
      try {
        this.channel.postMessage(message);
      } catch (err) {
        console.warn('[Collab] Failed to post message:', err);
      }
    }
    // Also broadcast through localStorage bus
    try {
      localStorage.setItem('devtrack_collab_event', JSON.stringify({ ...message, _busNonce: Math.random() }));
    } catch {}
  }

  _handleMessage(msg) {
    if (!msg || !msg.type) return;

    if (msg.type === 'PRESENCE_PING') {
      const { user, projectId, currentHash, timestamp } = msg;
      if (!user || !user.id) return;
      this.activePeers.set(user.id, {
        user,
        projectId,
        currentHash,
        lastSeen: timestamp || Date.now()
      });
      this._notifyPresence();
      return;
    }

    if (msg.type === 'TEAM_ACTION') {
      const activeProject = store.getActiveProject();
      // Only process events matching the current active project
      if (activeProject && msg.projectId === activeProject.id) {
        this._recordActivity(msg);
        this._notifyActivity(msg);

        // Don't toast self-originated storage bounces
        const isMe = store.currentUser?.id === msg.user.id;
        if (!isMe) {
          const pref = getTeamPreferences(activeProject.id);
          if (pref.toastOnTeamActivity) {
            // showToast renders text (not HTML), so no escaping here.
            showToast(`⚡ ${msg.user.name}: ${msg.title} (${msg.details})`, 'info');
          }
          // Trigger route refresh to reflect state updates smoothly
          window.dispatchEvent(new CustomEvent('devtrack:team-action', { detail: msg }));
        }
      }
    }
  }

  _recordActivity(entry) {
    this.activityLog.unshift(entry);
    if (this.activityLog.length > 50) this.activityLog.pop();
  }

  _pruneStalePeers() {
    const now = Date.now();
    let changed = false;
    for (const [uid, peer] of this.activePeers.entries()) {
      if (now - peer.lastSeen > (peer.ttl || PRESENCE_TTL_MS)) {
        this.activePeers.delete(uid);
        changed = true;
      }
    }
    if (changed) this._notifyPresence();
  }

  getOnlineMembers(projectId = null) {
    const targetProjId = projectId || store.getActiveProject()?.id;
    const now = Date.now();
    const result = [];

    // Always include current user as active
    const me = store.currentUser;
    if (me) {
      result.push({
        id: me.id,
        name: me.name || me.email,
        email: me.email,
        photoURL: me.photoURL || null,
        isMe: true,
        lastSeen: now
      });
    }

    for (const [uid, peer] of this.activePeers.entries()) {
      if (me && uid === me.id) continue;
      if (now - peer.lastSeen <= (peer.ttl || PRESENCE_TTL_MS)) {
        if (!targetProjId || !peer.projectId || peer.projectId === targetProjId) {
          result.push({ ...peer.user, isMe: false, lastSeen: peer.lastSeen, currentHash: peer.currentHash });
        }
      }
    }

    return result;
  }

  // ===== Cross-account presence & activity (through the cloud) =====
  attachRemote(transport) {
    this.detachRemote();
    this.remote = { transport, projectId: null, unsub: null, seen: new Set(), primed: false, mine: [], mineLoaded: false, pending: [] };
    this._remoteTick();
    this.remoteTimer = setInterval(() => this._remoteTick(), REMOTE_HEARTBEAT_MS);
    // Switching projects: follow straight away rather than at the next heartbeat.
    this.remoteStoreUnsub = store.subscribe(() => {
      if (this.remote && (store.getActiveProject()?.id || null) !== this.remote.projectId) this._remoteTick();
    });
  }

  detachRemote() {
    clearInterval(this.remoteTimer);
    this.remoteTimer = null;
    this.remoteStoreUnsub?.();
    this.remoteStoreUnsub = null;
    if (this.remote?.unsub) { try { this.remote.unsub(); } catch {} }
    this.remote = null;
    this._dropRemotePeers();
  }

  _dropRemotePeers() {
    let changed = false;
    for (const [uid, peer] of this.activePeers.entries()) {
      if (peer.remote) { this.activePeers.delete(uid); changed = true; }
    }
    if (changed) this._notifyPresence();
  }

  // Follows the active project and sends this user's heartbeat.
  _remoteTick() {
    const r = this.remote;
    const user = store.currentUser;
    if (!r || !user) return;
    const pid = store.getActiveProject()?.id || null;
    if (pid !== r.projectId) {
      if (r.unsub) { try { r.unsub(); } catch {} }
      Object.assign(r, { projectId: pid, unsub: null, seen: new Set(), primed: false, mine: [], mineLoaded: false, pending: [] });
      this._dropRemotePeers();
      if (pid) {
        r.unsub = r.transport.watch(pid, docs => this._onRemoteDocs(pid, docs), () => {});
      }
    }
    if (pid) {
      r.transport.publish(pid, user.id, {
        uid: user.id,
        name: str(user.name || user.email, 120),
        email: str(user.email, 200),
        photoURL: str(user.photoURL || '', 500),
        currentHash: str((typeof window !== 'undefined' && window.location.hash) || '#/dashboard', 200),
        lastSeen: Date.now()
      }).catch(() => {}); // e.g. project not shared yet; retried next heartbeat
    }
  }

  _publishRemoteAction(payload) {
    const r = this.remote;
    if (!r || !r.projectId || payload.projectId !== r.projectId) return;
    r.seen.add(payload.id);
    // Until this user's earlier actions are loaded, queue instead of overwriting them.
    if (!r.mineLoaded) { r.pending.unshift(payload); return; }
    r.mine = [payload, ...r.mine].slice(0, REMOTE_ACTIONS_KEPT);
    this._publishMine();
  }

  _publishMine() {
    const r = this.remote;
    const me = store.currentUser?.id;
    if (!r || !r.projectId || !me) return;
    r.transport.publish(r.projectId, me, { actions: JSON.stringify(r.mine), lastSeen: Date.now() }).catch(() => {});
  }

  _loadMine(actions) {
    const r = this.remote;
    r.mineLoaded = true;
    actions.forEach(a => r.seen.add(str(a?.id, 60)));
    r.mine = [...r.pending, ...actions].slice(0, REMOTE_ACTIONS_KEPT);
    const hadPending = r.pending.length > 0;
    r.pending = [];
    if (hadPending) this._publishMine();
  }

  _onRemoteDocs(projectId, docs) {
    const r = this.remote;
    if (!r || projectId !== r.projectId) return;
    const me = store.currentUser?.id;
    const now = Date.now();
    const history = [];

    docs.forEach(doc => {
      if (!doc?.id) return;
      let actions = [];
      try { actions = JSON.parse(doc.actions || '[]'); } catch {}
      if (!Array.isArray(actions)) actions = [];

      if (doc.id === me) {
        // Keep this user's earlier actions when appending new ones.
        if (!r.mineLoaded) this._loadMine(actions);
        return;
      }

      const lastSeen = Number(doc.lastSeen) || 0;
      const user = { id: doc.id, name: str(doc.name, 120) || 'Teammate', email: str(doc.email, 200), photoURL: str(doc.photoURL, 500) || null };
      if (now - lastSeen <= REMOTE_PRESENCE_TTL_MS) {
        this.activePeers.set(doc.id, { user, projectId, currentHash: str(doc.currentHash, 200), lastSeen, ttl: REMOTE_PRESENCE_TTL_MS, remote: true });
      } else if (this.activePeers.get(doc.id)?.remote) {
        this.activePeers.delete(doc.id);
      }

      actions.forEach(a => {
        const id = str(a?.id, 60);
        if (!id || r.seen.has(id)) return;
        r.seen.add(id);
        // Rebuild from plain strings; the sender is always the document's owner.
        const msg = {
          type: 'TEAM_ACTION', id, projectId, projectKey: str(a.projectKey, 20), user,
          action: str(a.action, 60), title: str(a.title), details: str(a.details), timestamp: Number(a.timestamp) || now
        };
        if (r.primed) this._handleMessage(msg); else history.push(msg);
      });
    });

    // No document of ours yet: nothing earlier to keep.
    if (!r.mineLoaded) this._loadMine([]);

    if (!r.primed) {
      // What happened before this session: show in the activity feed, no toasts.
      history.sort((a, b) => a.timestamp - b.timestamp).forEach(m => this._recordActivity(m));
      this.activityLog.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      r.primed = true;
    }
    this._notifyPresence();
  }

  getRecentActivities(projectId = null) {
    const targetProjId = projectId || store.getActiveProject()?.id;
    if (!targetProjId) return this.activityLog.slice(0, 20);
    return this.activityLog.filter(a => a.projectId === targetProjId).slice(0, 20);
  }
}

export const teamCollab = new TeamCollabEngine();

// ===== TEAM WORKING PREFERENCES & AGREEMENTS =====
export const DEFAULT_TEAM_PREFERENCES = {
  sprintDurationWeeks: 2, // 1 | 2 | 3 | 4
  estimationScale: 'fibonacci', // 'fibonacci' (1,2,3,5,8,13) | 'linear' (1,2,3,4,5) | 'tshirt' (XS,S,M,L,XL)
  wipEnforcement: 'warning', // 'warning' | 'strict'
  autoAssignOnProgress: true, // auto-assign unassigned tasks to mover
  requireRequirementLink: true, // enforce MoSCoW requirement link for sprint tasks
  strictReleaseGate: true, // block release if open Critical/High defects exist
  toastOnTeamActivity: true // show live collaborator toasts
};

export function getTeamPreferences(projectId) {
  if (!projectId) return { ...DEFAULT_TEAM_PREFERENCES };
  // The project's copy is shared with the team (the owner publishes it).
  const shared = store.getProject(projectId)?.preferences;
  if (shared && typeof shared === 'object') return { ...DEFAULT_TEAM_PREFERENCES, ...shared };
  const raw = localStorage.getItem(`devtrack_team_prefs_${projectId}`);
  if (raw) {
    try {
      return { ...DEFAULT_TEAM_PREFERENCES, ...JSON.parse(raw) };
    } catch {}
  }
  return { ...DEFAULT_TEAM_PREFERENCES };
}

export function saveTeamPreferences(projectId, preferences) {
  if (!projectId) return;
  const merged = { ...getTeamPreferences(projectId), ...preferences };
  localStorage.setItem(`devtrack_team_prefs_${projectId}`, JSON.stringify(merged));
  
  // Also save onto project record in store
  store.updateProject(projectId, { preferences: merged });

  // Broadcast preferences change event
  teamCollab.broadcastAction({
    action: 'PREFERENCES_SAVED',
    title: 'Team Working Agreements Updated',
    details: `${merged.sprintDurationWeeks}wk cadence, ${merged.estimationScale} points, ${merged.wipEnforcement} WIP mode`
  });

  return merged;
}

