/**
 * RxForge Sync Layer
 * OAuth 2.0 Authorization Code Flow + RxDB generic replication protocol.
 */

import { replicateRxCollection } from 'rxdb/plugins/replication';
import { Subject } from 'rxjs';

// ── Constants ─────────────────────────────────────────────────────────────────

const CLIENT_ID    = 'rxf_e470821710cb4751';
const APP_ID       = '39d5d39d-ec97-45a0-ab2a-1db1257a9810';
const RXFORGE_BASE = 'https://rxforge.de';

// Detect redirect URI based on runtime environment
const REDIRECT_URI = (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
  ? `${location.origin}${location.pathname}`
  : 'https://casparjones.github.io/budget';

const TOKEN_KEY      = 'rxforge_token';
const OAUTH_STATE_KEY = 'rxforge_oauth_state';

// ── Token helpers ─────────────────────────────────────────────────────────────

function getStoredToken() {
  try { return JSON.parse(localStorage.getItem(TOKEN_KEY)); } catch { return null; }
}

function storeToken({ accessToken, refreshToken, expiresIn }) {
  localStorage.setItem(TOKEN_KEY, JSON.stringify({
    accessToken,
    refreshToken,
    expiresAt: Date.now() + (expiresIn ?? 3600) * 1000
  }));
}

export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

export function isConnected() {
  return !!getStoredToken();
}

// Coalesce concurrent refresh attempts to a single request
let _refreshPromise = null;

async function refreshToken() {
  if (_refreshPromise) return _refreshPromise;

  _refreshPromise = (async () => {
    const stored = getStoredToken();
    if (!stored?.refreshToken) throw new Error('no_refresh_token');

    const resp = await fetch(`${RXFORGE_BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type:    'refresh_token',
        client_id:     CLIENT_ID,
        refresh_token: stored.refreshToken
      })
    });

    if (!resp.ok) {
      clearToken();
      throw new Error(`Token refresh failed: ${resp.status}`);
    }

    const data = await resp.json();
    storeToken({ accessToken: data.access_token, refreshToken: data.refresh_token, expiresIn: data.expires_in });
    return getStoredToken();
  })().finally(() => { _refreshPromise = null; });

  return _refreshPromise;
}

/**
 * Returns a valid access token, refreshing proactively if needed.
 * Throws if not authenticated.
 */
export async function getValidAccessToken() {
  let token = getStoredToken();
  if (!token) throw new Error('not_authenticated');

  if (Date.now() >= token.expiresAt - 60_000) {
    token = await refreshToken();
  }

  return token.accessToken;
}

// ── OAuth flow ────────────────────────────────────────────────────────────────

/**
 * Initiates OAuth 2.0 Authorization Code flow by redirecting the browser.
 */
export function startOAuthFlow() {
  const state = crypto.randomUUID();
  sessionStorage.setItem(OAUTH_STATE_KEY, state);

  const params = new URLSearchParams({
    client_id:     CLIENT_ID,
    redirect_uri:  REDIRECT_URI,
    response_type: 'code',
    state
  });

  window.location.href = `${RXFORGE_BASE}/oauth/authorize?${params}`;
}

/**
 * Handles the OAuth callback after redirect.
 * Returns true if the token was successfully exchanged, false if no code in URL.
 * Throws on errors.
 */
export async function handleOAuthCallback() {
  const params = new URLSearchParams(window.location.search);
  const code   = params.get('code');
  const state  = params.get('state');

  if (!code || !state) return false;

  const savedState = sessionStorage.getItem(OAUTH_STATE_KEY);
  if (state !== savedState) throw new Error('OAuth state mismatch — possible CSRF');

  sessionStorage.removeItem(OAUTH_STATE_KEY);

  const resp = await fetch(`${RXFORGE_BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type:   'authorization_code',
      client_id:    CLIENT_ID,
      code,
      redirect_uri: REDIRECT_URI
    })
  });

  if (!resp.ok) throw new Error(`Token exchange failed: ${resp.status}`);

  const data = await resp.json();
  storeToken({ accessToken: data.access_token, refreshToken: data.refresh_token, expiresIn: data.expires_in });

  // Strip OAuth params from URL without reload
  window.history.replaceState({}, document.title, window.location.pathname);
  return true;
}

/**
 * Revokes the current token and disconnects.
 */
export async function disconnectSync() {
  const token = getStoredToken();
  if (token?.accessToken) {
    try {
      await fetch(`${RXFORGE_BASE}/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: token.accessToken })
      });
    } catch { /* ignore revoke errors */ }
  }
  clearToken();
}

// ── SSE stream helper ─────────────────────────────────────────────────────────

function createPullStream() {
  const subject = new Subject();
  let abort     = null;
  let retryMs   = 1000;
  let stopped   = false;

  async function connect() {
    if (stopped) return;
    try {
      const accessToken = await getValidAccessToken();
      abort = new AbortController();

      const resp = await fetch(`${RXFORGE_BASE}/api/v1/sync/${APP_ID}/stream`, {
        headers: { 'Authorization': `Bearer ${accessToken}` },
        signal: abort.signal
      });

      if (!resp.ok) throw new Error(`SSE connect failed: ${resp.status}`);

      retryMs = 1000; // reset backoff on successful connect
      const reader  = resp.body.getReader();
      const decoder = new TextDecoder();
      let   buffer  = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            try {
              const payload = JSON.parse(line.slice(6));
              subject.next(payload);
            } catch { /* skip malformed event */ }
          }
        }
      }
    } catch (err) {
      if (err.name === 'AbortError' || stopped) return;
      console.warn('[RxForge SSE] reconnect in', retryMs, 'ms');
    }

    if (!stopped) {
      setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 30_000);
    }
  }

  connect();

  return {
    stream$: subject.asObservable(),
    stop() {
      stopped = true;
      abort?.abort();
      subject.complete();
    }
  };
}

// ── Active replications registry ──────────────────────────────────────────────

const _replications = [];

/**
 * Starts bidirectional RxDB ↔ RxForge replication for all collections.
 * @param {import('rxdb').RxDatabase} db
 */
export async function startSync(db) {
  await stopSync(); // cancel any previous

  const collections = ['settings', 'categories', 'expenses'];

  for (const colName of collections) {
    const { stream$, stop } = createPullStream();

    const state = await replicateRxCollection({
      collection:           db[colName],
      replicationIdentifier: `rxforge-${APP_ID}-${colName}-v1`,

      pull: {
        async handler(checkpointOrNull, batchSize) {
          const at  = await getValidAccessToken();
          const url = new URL(`${RXFORGE_BASE}/api/v1/sync/${APP_ID}/pull`);
          if (checkpointOrNull !== null) {
            url.searchParams.set('checkpoint', JSON.stringify(checkpointOrNull));
          }
          url.searchParams.set('limit', String(batchSize));

          const resp = await fetch(url.toString(), {
            headers: { 'Authorization': `Bearer ${at}` }
          });
          if (!resp.ok) throw new Error(`Pull failed: ${resp.status}`);
          const data = await resp.json();
          return { documents: data.documents, checkpoint: data.checkpoint };
        },
        stream$
      },

      push: {
        async handler(rows) {
          const at   = await getValidAccessToken();
          const resp = await fetch(`${RXFORGE_BASE}/api/v1/sync/${APP_ID}/push`, {
            method:  'POST',
            headers: { 'Authorization': `Bearer ${at}`, 'Content-Type': 'application/json' },
            body:    JSON.stringify({ rows })
          });
          if (!resp.ok) throw new Error(`Push failed: ${resp.status}`);
          const data = await resp.json();
          return data.conflicts ?? [];
        },
        batchSize: 50
      },

      // Last-write-wins via updatedAt
      conflictHandler: async ({ newDocumentState, realMasterState }) => ({
        documentData: newDocumentState.updatedAt >= realMasterState.updatedAt
          ? newDocumentState
          : realMasterState
      }),

      live:      true,
      retryTime: 5_000
    });

    _replications.push({ state, stop });
  }

  return _replications;
}

export async function stopSync() {
  for (const { state, stop } of _replications.splice(0)) {
    stop?.();
    await state.cancel();
  }
}

export function getSyncStatus(onStatusChange) {
  // Returns cleanup fn
  const handlers = [];
  for (const { state } of _replications) {
    const s1 = state.active$.subscribe(a => onStatusChange(a ? 'syncing' : 'idle'));
    const s2 = state.error$.subscribe(e => { if (e) onStatusChange('error'); });
    handlers.push(s1, s2);
  }
  return () => handlers.forEach(h => h.unsubscribe());
}
