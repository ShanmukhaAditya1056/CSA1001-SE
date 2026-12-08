// DevTrack Firestore Real-Time Shared Directory & Invitation Delivery
// Collections, guarded by firestore.rules:
//   users/{uid}            — user profiles keyed by auth UID (merge: true)
//   userDirectory/{email}  — one record per registered account (lookup fallback)
//   invitations/{id}       — top-level invitations collection with live onSnapshot listener
//   projects/{projectId}   — workspace project document (owner publishes; invitees join on accept)
//   projects/{projectId}/records/{kind}__{id} — shared project data (see projectSync.js)
//   projects/{projectId}/live/{uid} — a member's presence heartbeat + recent actions (collab.js)
import {
  initializeFirestore,
  getFirestore,
  collection,
  doc,
  setDoc,
  getDocs,
  query,
  where,
  or,
  limit,
  onSnapshot,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js';
import { getFirebaseAuth, waitForAuthReady } from './firebase.js';
import { createFirestoreRest, toFields, toValue } from './firestoreRest.js';
import { buildPublishWrites, buildRecordWrites } from './projectSync.js';

const POLL_MS = 10000;

// SDK reads wait for the SDK's live connection; on networks that block it,
// getDocs can stall indefinitely, so the REST fallback after it never ran and
// "Send invitation" spun forever. Give up after a few seconds instead.
const SDK_READ_TIMEOUT_MS = 6000;
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('Firestore did not respond in time.'), { code: 'unavailable' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let cachedDb = null;
let cachedRest = null;

function auth() {
  const a = getFirebaseAuth();
  if (!a) throw new Error('Firebase is not initialized');
  return a;
}

export function db() {
  if (cachedDb) return cachedDb;
  try {
    // Campus/corporate proxies often break Firestore's streaming transport;
    // plain long-polling gets through them more reliably.
    cachedDb = initializeFirestore(auth().app, { experimentalForceLongPolling: true });
  } catch {
    cachedDb = getFirestore(auth().app);
  }
  return cachedDb;
}

function rest() {
  if (!cachedRest) {
    cachedRest = createFirestoreRest({
      projectId: auth().app.options.projectId,
      getToken: async () => {
        await waitForAuthReady();
        const user = auth().currentUser;
        if (!user) throw Object.assign(new Error('You are signed out. Sign in again.'), { code: 'unauthenticated' });
        return user.getIdToken();
      }
    });
  }
  return cachedRest;
}

// Live SDK listener with REST polling as a fallback. Polling runs until the
// listener delivers a server-confirmed snapshot, and resumes if it drops back
// to cached data (i.e. the connection was lost).
function watchInvitations(field, value, onChange, onError) {
  return watchLive(
    () => query(collection(db(), 'invitations'), where(field, '==', value)),
    () => rest().where('invitations', { [field]: value }),
    onChange,
    onError
  );
}

// retryOnError: keep polling after a failed REST read (used where errors are
// transient, e.g. rules or membership not visible yet). Invitations stop
// instead, because subscribeInbox starts a fallback watcher on error.
function watchLive(makeQuery, fetchRest, onChange, onError, { retryOnError = false } = {}) {
  let stopped = false;
  let live = false;
  let timer = null;

  const poll = async () => {
    timer = null;
    if (stopped || live) return;
    try {
      const results = await fetchRest();
      if (!stopped && !live) onChange(results);
    } catch (err) {
      onError?.(err);
      if (!retryOnError) return;
    }
    if (!stopped && !live) timer = setTimeout(poll, POLL_MS);
  };

  let unsubscribeLive = () => {};
  try {
    const q = makeQuery();
    unsubscribeLive = onSnapshot(
      q,
      { includeMetadataChanges: true },
      snap => {
        if (snap.metadata.fromCache) {
          if (live) { live = false; if (!timer) poll(); }
          return;
        }
        live = true;
        clearTimeout(timer);
        timer = null;
        onChange(snap.docs.map(d => ({ ...d.data(), id: d.id })));
      },
      () => { live = false; if (!timer && !stopped) poll(); }
    );
  } catch {
    // SDK unavailable; polling alone still works.
  }

  poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribeLive();
  };
}

/**
 * Top-Level Real-Time Invitations Live Listener (useRealtimeInvites)
 * Mounted at the top-level authenticated layout/navbar.
 * Query: where("invitedEmail", "==", currentUser.email.toLowerCase().trim()) && where("status", "==", "pending")
 * Includes proper unsubscribe() cleanup on unmount or user logout.
 */
export function useRealtimeInvites(currentUser, callbacks = {}) {
  const onInvites = typeof callbacks === 'function' ? callbacks : callbacks.onInvites;
  const onError = (typeof callbacks === 'object' && callbacks.onError) || ((err) => {
    console.error('[useRealtimeInvites] Firestore listener error:', err);
  });

  if (!currentUser?.email) {
    return () => {};
  }

  const cleanEmail = currentUser.email.toLowerCase().trim();
  let unsub = () => {};

  try {
    const database = db();
    const invitesRef = collection(database, 'invitations');
    // Query: where("invitedEmail", "==", currentUser.email.toLowerCase().trim()) and where("status", "==", "pending")
    const q = query(
      invitesRef,
      where('invitedEmail', '==', cleanEmail),
      where('status', '==', 'pending')
    );

    unsub = onSnapshot(
      q,
      { includeMetadataChanges: true },
      (snap) => {
        const invites = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        if (onInvites) onInvites(invites);
      },
      (err) => {
        console.error('[useRealtimeInvites] Snapshot listener error:', err);
        if (onError) onError(err);
      }
    );
  } catch (err) {
    console.warn('[useRealtimeInvites] Could not attach primary listener, trying watchInvitations fallback:', err);
    if (onError) onError(err);
    unsub = watchInvitations('invitedEmail', cleanEmail, onInvites, onError);
  }

  return () => {
    try {
      unsub();
    } catch (e) {
      console.warn('[useRealtimeInvites] Unsubscribe warning:', e);
    }
  };
}

/**
 * Real-Time Projects Live Listener (useRealtimeProjects)
 * Ensures newly joined projects appear in the workspace/project switcher list
 * immediately without page reloads.
 */
export function useRealtimeProjects(currentUser, onProjectsUpdate, onError) {
  if (!currentUser?.email) return () => {};
  const uid = currentUser.uid || currentUser.id;
  // Filter on the server: security rules only allow queries that are
  // constrained to the caller's own projects (rules are not filters).
  // Owners are always in memberIds, so the REST fallback needs only that.
  return watchLive(
    () => query(
      collection(db(), 'projects'),
      or(
        where('memberIds', 'array-contains', uid),
        where('createdBy', '==', uid)
      )
    ),
    () => rest().arrayContains('projects', 'memberIds', uid),
    (projects) => onProjectsUpdate?.(projects),
    (err) => onError?.(err),
    { retryOnError: true }
  );
}

// Cloud side of collab.js: one document per member per project carrying their
// presence heartbeat and last few team actions.
export const teamLiveTransport = {
  async publish(projectId, uid, fields) {
    const r = rest();
    await r.commit([{
      update: { name: r.docName(`projects/${projectId}/live`, uid), fields: toFields(fields) },
      updateMask: { fieldPaths: Object.keys(fields) }
    }]);
  },

  watch(projectId, onDocs, onError) {
    return watchLive(
      () => collection(db(), 'projects', projectId, 'live'),
      () => rest().list(`projects/${projectId}/live`),
      onDocs,
      onError,
      { retryOnError: true }
    );
  }
};

// Cloud side of projectSync.js. All writes go over REST (the SDK's writes can
// hang on networks that block its connection); reads use a live listener
// with REST polling as the fallback.
export const projectSyncTransport = {
  async publishProject(projectId, payload) {
    const r = rest();
    await r.commit(buildPublishWrites(r, projectId, payload));
  },

  async commitRecords(projectId, changes) {
    const r = rest();
    await r.commit(buildRecordWrites(r, projectId, auth().currentUser?.uid || '', changes));
  },

  watchRecords(projectId, onDocs, onError) {
    const map = docs => docs.map(d => ({ id: d.id, kind: d.kind, data: d.data, rev: d.rev }));
    return watchLive(
      () => collection(db(), 'projects', projectId, 'records'),
      async () => map(await rest().list(`projects/${projectId}/records`)),
      onDocs,
      onError,
      { retryOnError: true }
    );
  }
};

export const firestoreBackend = {
  remote: true,

  // Sync user profile: Always use Firebase Auth uid as doc ID (doc(db, "users", user.uid)) with { merge: true }
  async syncUser(user) {
    const cleanEmail = (user.email || '').toLowerCase().trim();
    const uid = user.uid || user.id;
    const nowIso = new Date().toISOString();

    // 1. Primary storage: users/{uid} with { merge: true }
    // Not awaited: when the SDK cannot connect, setDoc never settles, which
    // used to block step 2 and the inbox listeners that start after syncUser.
    try {
      const userRef = doc(db(), 'users', uid);
      setDoc(userRef, {
        uid: uid,
        email: cleanEmail,
        displayName: user.name || user.displayName || cleanEmail.split('@')[0],
        photoURL: user.photoURL || null,
        updatedAt: serverTimestamp()
      }, { merge: true }).catch(e => console.warn('[firestoreBackend] SDK syncUser failed:', e));
    } catch (e) {
      console.warn('[firestoreBackend] SDK syncUser failed:', e);
    }

    // 2. Directory lookup compatibility: userDirectory/{cleanEmail}
    try {
      const existing = await rest().get('userDirectory', cleanEmail);
      await rest().set('userDirectory', cleanEmail, {
        uid: uid,
        email: cleanEmail,
        displayName: user.name || user.displayName || cleanEmail.split('@')[0],
        photoURL: user.photoURL || null,
        createdAt: existing?.createdAt || nowIso,
        lastSeenAt: nowIso
      });
    } catch (e) {
      console.warn('[firestoreBackend] userDirectory sync warning:', e);
    }
  },

  // Case-insensitive user lookup by email
  async findUserByEmail(email) {
    const cleanEmail = (email || '').toLowerCase().trim();

    // 1. Try querying users collection by case-insensitive normalized email
    let sdkError = null;
    try {
      // limit(1) is required by the rules (no bulk listing of users).
      const q = query(collection(db(), 'users'), where('email', '==', cleanEmail), limit(1));
      const snap = await withTimeout(getDocs(q), SDK_READ_TIMEOUT_MS);
      if (!snap.empty) {
        const d = snap.docs[0].data();
        return {
          id: d.uid,
          name: d.displayName || cleanEmail.split('@')[0],
          email: d.email,
          photoURL: d.photoURL || null
        };
      }
    } catch (err) {
      console.warn('[firestoreBackend] users lookup failed, trying userDirectory:', err);
      sdkError = err;
    }

    // 2. Fallback to userDirectory/{cleanEmail} via REST
    const d = await rest().get('userDirectory', cleanEmail);
    if (d) return { id: d.uid, name: d.displayName || cleanEmail.split('@')[0], email: d.email, photoURL: d.photoURL || null };

    // A miss only means "not registered" if the primary lookup actually ran.
    // Otherwise surface the real failure (rules not deployed, network/proxy)
    // instead of telling the inviter the account doesn't exist.
    if (sdkError) throw sdkError;
    return null;
  },

  // Query invitations before creating to ensure no duplicate pending invite exists
  async findPendingInvitation(projectId, email, senderId) {
    const cleanEmail = (email || '').toLowerCase().trim();

    // 1. Try querying top-level invitations collection via SDK. The sender
    // filter is required: rules only allow listing your own sent/received invites.
    try {
      const q = query(
        collection(db(), 'invitations'),
        where('senderId', '==', senderId),
        where('invitedEmail', '==', cleanEmail)
      );
      const snap = await withTimeout(getDocs(q), SDK_READ_TIMEOUT_MS);
      const match = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .find(inv => inv.projectId === projectId && ['pending', 'Pending'].includes(inv.status) && (inv.expiresAtMs ? inv.expiresAtMs > Date.now() : true));
      if (match) return match;
    } catch {}

    // 2. Fallback via REST query
    try {
      const sent = await rest().where('invitations', { senderId, invitedEmail: cleanEmail });
      const found = sent.find(inv => inv.projectId === projectId && ['pending', 'Pending'].includes(inv.status) && inv.expiresAtMs > Date.now());
      if (found) return found;
    } catch {}

    // 3. Fallback with inviterId & inviteeEmail
    try {
      const sent = await rest().where('invitations', { inviterId: senderId, inviteeEmail: cleanEmail });
      return sent.find(inv => inv.projectId === projectId && ['pending', 'Pending'].includes(inv.status) && inv.expiresAtMs > Date.now()) || null;
    } catch {}

    return null;
  },

  // Create invite with required top-level invitations fields
  async createInvitation(invitation) {
    const cleanEmail = (invitation.invitedEmail || invitation.inviteeEmail || '').toLowerCase().trim();
    const senderId = invitation.senderId || invitation.inviterId || auth().currentUser?.uid || '';
    const invitedBy = invitation.invitedBy || invitation.inviterName || invitation.inviterEmail || auth().currentUser?.displayName || cleanEmail;

    const record = {
      id: invitation.id,
      projectId: invitation.projectId,
      projectName: invitation.projectName,
      projectKey: invitation.projectKey || 'DEV',
      invitedEmail: cleanEmail,
      inviteeEmail: cleanEmail,
      invitedBy: invitedBy,
      inviterName: invitedBy,
      senderId: senderId,
      inviterId: senderId,
      inviterEmail: (invitation.inviterEmail || auth().currentUser?.email || '').toLowerCase().trim(),
      inviteeId: invitation.inviteeId || '',
      role: invitation.role,
      status: 'pending',
      token: invitation.token || null,
      expiresAt: invitation.expiresAt,
      expiresAtMs: Date.parse(invitation.expiresAt) || (Date.now() + 7 * 86400000),
      createdAt: new Date().toISOString()
    };

    // Write over REST: one HTTPS request that either succeeds or fails. The
    // SDK's setDoc waits for its live connection, and on networks that block
    // that connection it never settles, so the invite never left the browser.
    await rest().create('invitations', invitation.id, record);
  },

  // Atomic accept in one REST :commit (all or nothing):
  // 1. invitations/{inviteId}: status "accepted" + respondedAt
  // 2. projects/{projectId}: adds the user to members/memberIds
  // REST instead of the SDK's writeBatch: on networks that block the SDK's
  // live connection, batch.commit() never settled and joining spun forever.
  async acceptInvitation(inviteId, user, invite) {
    const r = rest();
    const writes = [{
      update: { name: r.docName('invitations', inviteId), fields: toFields({ status: 'accepted' }) },
      updateMask: { fieldPaths: ['status'] },
      updateTransforms: [{ fieldPath: 'respondedAt', setToServerValue: 'REQUEST_TIME' }],
      currentDocument: { exists: true }
    }];

    if (invite?.projectId) {
      const uid = user.uid || user.id;
      const cleanEmail = (user.email || '').toLowerCase().trim();
      const displayName = user.displayName || user.name || cleanEmail.split('@')[0];
      const role = invite.role || 'Developer';
      const memberData = {
        uid,
        email: cleanEmail,
        displayName,
        name: displayName,
        role,
        joinedAt: new Date().toISOString()
      };
      writes.push({
        update: {
          name: r.docName('projects', invite.projectId),
          // Rules check this invitation (in the same commit) before letting a
          // non-member add themselves to the project.
          fields: toFields({ members: { [uid]: memberData }, joinedViaInvite: inviteId })
        },
        // Merge: touch only this member's entry, never other members.
        updateMask: { fieldPaths: [`members.\`${uid}\``, 'joinedViaInvite'] },
        updateTransforms: [
          { fieldPath: 'memberIds', appendMissingElements: { values: [toValue(uid)] } },
          { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }
        ]
      });
    }

    try {
      await r.commit(writes);
      return { success: true };
    } catch (err) {
      // Do not fall back to only flipping the status: that would show the
      // invite as accepted while the user was never added to the project.
      console.warn('[firestoreBackend] accept error:', err);
      throw err;
    }
  },

  // Decline Invitation: Updates status to "declined" over REST (the SDK's
  // updateDoc can hang on the same networks as the accept batch did).
  async declineInvitation(inviteId) {
    await this.updateInvitationStatus(inviteId, 'Declined');
    return { success: true };
  },

  // Make sure a locally pending invitation exists in Firestore. Returns true
  // if it had to be created (it never reached the recipient before).
  async ensureInvitation(invitation) {
    if (await rest().get('invitations', invitation.id)) return false;
    await this.createInvitation(invitation);
    return true;
  },

  // Resend: refresh the shared record, or create it if it never reached
  // Firestore (e.g. it was sent while the app was in browser-only mode).
  async resendInvitation(invitation) {
    const existing = await rest().get('invitations', invitation.id);
    if (!existing) {
      await this.createInvitation(invitation);
      return;
    }
    await rest().update('invitations', invitation.id, {
      // Lowercase so the invitee's where('status', '==', 'pending') listener matches.
      status: 'pending',
      expiresAt: invitation.expiresAt,
      expiresAtMs: Date.parse(invitation.expiresAt) || (Date.now() + 7 * 86400000)
    });
  },

  async updateInvitationStatus(id, status) {
    const norm = status.toLowerCase() === 'accepted' ? 'Accepted' : status.toLowerCase() === 'declined' ? 'Declined' : status;
    if (!(await rest().get('invitations', id))) return;
    await rest().update('invitations', id, { status: norm, respondedAt: new Date().toISOString() });
  },

  useRealtimeInvites(currentUser, callbacks) {
    return useRealtimeInvites(currentUser, callbacks);
  },

  useRealtimeProjects(currentUser, onProjectsUpdate, onError) {
    return useRealtimeProjects(currentUser, onProjectsUpdate, onError);
  },

  projectSyncTransport,
  teamLiveTransport,

  subscribeInbox(email, onChange, onError) {
    const cleanEmail = (email || '').toLowerCase().trim();
    return watchInvitations('invitedEmail', cleanEmail, onChange, () => {
      watchInvitations('inviteeEmail', cleanEmail, onChange, onError);
    });
  },

  subscribeSent(senderId, onChange, onError) {
    return watchInvitations('senderId', senderId, onChange, () => {
      watchInvitations('inviterId', senderId, onChange, onError);
    });
  }
};
