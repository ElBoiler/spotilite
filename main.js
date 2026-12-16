// main.js — Entry point. Wires auth → SDK → UI.
// All business logic lives here; modules handle I/O.

import {
  startAuth,
  handleCallback,
  getAccessToken,
  clearTokens,
  scheduleRefresh,
  getTokenExpiresIn,
  refreshTokens,
  getRedirectUri,
} from './auth.js';

import {
  playPlaylist,
  resumePlayback,
  pausePlayback,
  skipNext,
  skipPrevious,
} from './api.js';

import { initPlayer } from './player.js';

import {
  showCredentialsView,
  showLoginView,
  showSetupView,
  showPlayerView,
  showError,
  hideError,
  renderPlaylists,
  updateNowPlaying,
  updatePlayPauseButton,
  setShareEnabled,
  setControlsEnabled,
  setStatus,
  setPlaylistsDisabled,
  bindKeyboard,
  setVolumeSlider,
  bindVolume,
  getSetupInput,
  setSetupInput,
  getClientIdInput,
  setClientIdInput,
  setRedirectUriDisplay,
} from './ui.js';

// ─── Module-level state ───────────────────────────────────────────────────────

const CLIENT_ID_KEY = 'spotify_client_id';

function getClientId() {
  return (localStorage.getItem(CLIENT_ID_KEY) || '').trim();
}

function saveClientId(id) {
  localStorage.setItem(CLIENT_ID_KEY, id.trim());
}

let deviceId      = null;
let isPaused      = true;
let playlists     = [];
let activeUri     = null;
let _player       = null;
let _reconnecting = false;
let _refreshTimer = null;
let currentTrackUri = null;  // spotify:track:… of the song now playing

// ─── Playlist storage (localStorage) ─────────────────────────────────────────

const PLAYLISTS_KEY = 'saved_playlists';

// Built-in default list, shown whenever nothing is saved yet. These are a seed,
// not a lock: once logged in the user can edit or remove any of them from the
// Edit view. Saving a custom list replaces them; clearing the list brings them
// back on the next load.
const DEFAULT_PLAYLISTS = [
  { name: 'placebo_radio', uri: 'spotify:playlist:37i9dQZF1E4zqejKbuGPWU' },
  { name: 'mix6',          uri: 'spotify:playlist:37i9dQZF1E36gaMxorV4cD' },
  { name: 'mix5',          uri: 'spotify:playlist:37i9dQZF1E35TKaU0OpfVk' },
  { name: 'mix4',          uri: 'spotify:playlist:37i9dQZF1E36Inuet4uKj3' },
  { name: 'mix3',          uri: 'spotify:playlist:37i9dQZF1E359qMBoqos1I' },
  { name: 'mix2',          uri: 'spotify:playlist:37i9dQZF1E36skodKAAAMe' },
  { name: 'mix1',          uri: 'spotify:playlist:37i9dQZF1E35a5ms7QJl1Z' },
  { name: 'tvorr',         uri: 'spotify:playlist:37i9dQZF1E4FeswcduSyXY' },
];

/** @returns {Array<{uri: string, name: string}>} */
function loadSavedPlaylists() {
  try {
    const raw = JSON.parse(localStorage.getItem(PLAYLISTS_KEY) || '[]');
    // Migrate old format (array of URI strings)
    if (raw.length && typeof raw[0] === 'string') {
      return raw.map((uri, i) => ({ uri, name: `Playlist ${i + 1}` }));
    }
    if (raw.length) return raw;
  } catch { /* fall through to defaults */ }
  // Nothing saved — seed the built-in defaults (copies, so the constant is never mutated).
  return DEFAULT_PLAYLISTS.map(p => ({ ...p }));
}

/** @param {Array<{uri: string, name: string}>} items */
function savePlaylists(items) {
  localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(items));
}

/**
 * Parse textarea input into [{uri, name}] objects.
 * Each line may be:
 *   "Name | https://open.spotify.com/playlist/ID"
 *   "https://open.spotify.com/playlist/ID"
 *   "spotify:playlist:ID"
 *   "ID"  (bare 22-char base62)
 */
function parsePlaylistInput(raw) {
  const seen   = new Set();
  const result = [];

  for (const line of raw.split('\n').map(l => l.trim()).filter(Boolean)) {
    let name    = null;
    let urlPart = line;

    const pipe = line.indexOf('|');
    if (pipe !== -1) {
      name    = line.slice(0, pipe).trim() || null;
      urlPart = line.slice(pipe + 1).trim();
    }

    let uri = null;
    const m = urlPart.match(/open\.spotify\.com\/playlist\/([A-Za-z0-9]+)/);
    if (m) {
      uri = `spotify:playlist:${m[1]}`;
    } else if (/^spotify:playlist:[A-Za-z0-9]+$/.test(urlPart)) {
      uri = urlPart;
    } else if (/^[A-Za-z0-9]{22}$/.test(urlPart)) {
      uri = `spotify:playlist:${urlPart}`;
    }

    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    result.push({ uri, name: name || `Playlist ${result.length + 1}` });
  }

  return result;
}

function playlistsToText(items) {
  return items
    .map(p => {
      const url = `https://open.spotify.com/playlist/${p.uri.replace('spotify:playlist:', '')}`;
      return `${p.name} | ${url}`;
    })
    .join('\n');
}

// ─── Volume (localStorage, per-tab SDK device) ───────────────────────────────

const VOLUME_KEY = 'volume';

/** @returns {number} 0..1 */
function loadVolume() {
  const raw = parseFloat(localStorage.getItem(VOLUME_KEY));
  return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 0.8;
}

function saveVolume(v) {
  localStorage.setItem(VOLUME_KEY, String(v));
}

let volume = loadVolume();

/**
 * Set this tab's playback volume. SDK-local only — does not touch the Spotify
 * account's other devices. @param {number} percent 0..100
 */
function handleVolumeChange(percent) {
  volume = Math.min(100, Math.max(0, percent)) / 100;
  saveVolume(volume);
  _player?.setVolume(volume).catch(() => {}); // ignore if SDK not ready yet
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function handleApiError(err, context) {
  if (err.status === 401) {
    if (_refreshTimer) { clearTimeout(_refreshTimer); _refreshTimer = null; }
    clearTokens();
    showLoginView();
    showError('Session expired. Please log in again.');
  } else {
    showError(`${context}: ${err.message}`);
  }
}

/**
 * Run an API call; if it fails with 401, try a single token refresh and retry
 * once. The access token may have expired between scheduled refreshes (e.g. the
 * laptop slept and the timer never fired) — refreshing on demand avoids ejecting
 * the user when their refresh token is still good. A terminal refresh failure
 * (dead refresh token) re-throws the 401 so handleApiError sends them to login.
 *
 * @template T
 * @param {() => Promise<T>} fn  - performs the Spotify API call
 * @returns {Promise<T>}
 */
async function withAuthRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err.status !== 401) throw err;
    try {
      await refreshTokens(getClientId()); // single-flight; rotates token in sessionStorage
    } catch {
      throw err; // terminal or transient refresh failure — surface the original 401
    }
    return fn(); // retry once with the fresh token; a second 401 propagates
  }
}

function reRenderPlaylists() {
  renderPlaylists(playlists, activeUri, selectPlaylist);
}

// ─── Playlist selection ───────────────────────────────────────────────────────

async function selectPlaylist(playlist) {
  // Gate clicks until the SDK has registered a device with us.
  // Without this, ?device_id=null is sent and Spotify returns 404.
  if (!deviceId) {
    showError('Still connecting to Spotify — please wait a moment.');
    return;
  }

  activeUri = playlist.uri;
  reRenderPlaylists();

  try {
    await withAuthRetry(() => playPlaylist(getAccessToken(), deviceId, playlist.uri));
    hideError();
  } catch (err) {
    // Spotify's API sometimes 404s the first play after SDK 'ready' because
    // the device hasn't propagated server-side yet. Retry once after a short
    // delay before surfacing the error.
    if (err.status === 404) {
      await new Promise(r => setTimeout(r, 600));
      try {
        await playPlaylist(token, deviceId, playlist.uri);
        hideError();
        return;
      } catch (retryErr) {
        handleApiError(retryErr, 'Play playlist');
        return;
      }
    }
    handleApiError(err, 'Play playlist');
  }
}

// ─── Transport ────────────────────────────────────────────────────────────────

async function handlePrev() {
  try {
    await withAuthRetry(() => skipPrevious(getAccessToken()));
    hideError();
  } catch (err) {
    handleApiError(err, 'Skip previous');
  }
}

async function handleTogglePlay() {
  try {
    if (isPaused) {
      await withAuthRetry(() => resumePlayback(getAccessToken(), deviceId));
    } else {
      await withAuthRetry(() => pausePlayback(getAccessToken()));
    }
    hideError();
  } catch (err) {
    handleApiError(err, 'Toggle play');
  }
}

async function handleNext() {
  try {
    await withAuthRetry(() => skipNext(getAccessToken()));
    hideError();
  } catch (err) {
    handleApiError(err, 'Skip next');
  }
}

// ─── Share ────────────────────────────────────────────────────────────────────

function trackUrl(uri) {
  return `https://open.spotify.com/track/${uri.split(':').pop()}`;
}

async function handleShare() {
  if (!currentTrackUri) return;
  const url = trackUrl(currentTrackUri);
  try {
    await navigator.clipboard.writeText(url);
    hideError();
    setStatus('Link copied');
    setTimeout(() => {
      if (document.getElementById('status-msg').textContent === 'Link copied') setStatus('');
    }, 2000);
  } catch {
    // Clipboard API needs a secure context and focus; show the link so it can be copied by hand.
    showError(`Couldn't copy automatically. Song link: ${url}`);
  }
}

// ─── SDK callbacks ────────────────────────────────────────────────────────────

function onReady(id) {
  deviceId = id;
  _reconnecting = false;
  _player?.setVolume(volume).catch(() => {});
  setControlsEnabled(true);
  setPlaylistsDisabled(false);
  setStatus('');
}

function onNotReady(_id) {
  if (_reconnecting) return;
  _reconnecting = true;
  deviceId = null;
  setControlsEnabled(false);
  setPlaylistsDisabled(true);
  setStatus('Reconnecting…');
  _player?.disconnect();
  setTimeout(async () => {
    try {
      _player = await initPlayer(getAccessToken, onReady, onNotReady, onState, onSdkError, volume);
    } catch (err) {
      showError(`SDK reconnect failed: ${err.message}`);
      _reconnecting = false;
    }
  }, 3000);
}

function onState(state) {
  if (!state) return;

  const track      = state.track_window?.current_track;
  const trackName  = track?.name   ?? null;
  const artistName = track?.artists?.map(a => a.name).join(', ') ?? null;

  updateNowPlaying(trackName, artistName);

  // Relinked tracks report the substitute; share the original the user sees in Spotify.
  // Local files and episodes have no open.spotify.com/track link, so only accept spotify:track:….
  const uri = track?.linked_from?.uri ?? track?.uri ?? null;
  const trackUri = uri?.startsWith('spotify:track:') ? uri : null;
  if (trackUri !== currentTrackUri) {
    currentTrackUri = trackUri;
    setShareEnabled(!!trackUri);
  }

  isPaused = state.paused;
  updatePlayPauseButton(isPaused);

  if (state.context?.uri) {
    activeUri = state.context.uri;
    reRenderPlaylists();
  }
}

function onSdkError(type, message) {
  showError(`SDK error (${type}): ${message}`);
}

// ─── Setup view ───────────────────────────────────────────────────────────────

function showSetup() {
  showSetupView();
  const existing = loadSavedPlaylists();
  if (existing.length) setSetupInput(playlistsToText(existing));
}

function handleSavePlaylists() {
  const items = parsePlaylistInput(getSetupInput());
  if (!items.length) {
    showError('No valid playlist links found. Paste Spotify playlist URLs, one per line.');
    return;
  }

  savePlaylists(items);
  playlists = items;
  hideError();

  if (_player) {
    renderPlaylists(playlists, activeUri, selectPlaylist);
    showPlayerView();
  } else {
    showPlayer();
  }
}

// ─── Player view bootstrap ────────────────────────────────────────────────────

async function showPlayer() {
  showPlayerView();
  setControlsEnabled(false);
  setPlaylistsDisabled(true);
  setStatus('Connecting to Spotify…');

  // Load playlists from storage — no API call needed
  playlists = loadSavedPlaylists();
  renderPlaylists(playlists, activeUri, selectPlaylist);
  hideError();

  // One-time SDK init and event wiring
  if (!_player) {
    try {
      _player = await initPlayer(getAccessToken, onReady, onNotReady, onState, onSdkError, volume);
    } catch (err) {
      showError(`Failed to load Spotify SDK: ${err.message}`);
    }

    _refreshTimer = scheduleRefresh(getClientId(), getTokenExpiresIn() || 60, () => {
      if (_refreshTimer) { clearTimeout(_refreshTimer); _refreshTimer = null; }
      clearTokens();
      showLoginView();
      showError('Session expired. Please log in again.');
    });

    document.getElementById('btn-prev').addEventListener('click', handlePrev);
    document.getElementById('btn-playpause').addEventListener('click', handleTogglePlay);
    document.getElementById('btn-next').addEventListener('click', handleNext);
    document.getElementById('btn-share').addEventListener('click', handleShare);
    setVolumeSlider(Math.round(volume * 100));
    bindVolume(handleVolumeChange);

    bindKeyboard({
      togglePlay:    handleTogglePlay,
      next:          handleNext,
      prev:          handlePrev,
      share:         handleShare,
      selectByIndex: i => { if (playlists[i]) selectPlaylist(playlists[i]); },
    });
  }
}

// ─── Credentials view ────────────────────────────────────────────────────────

function showCredentials() {
  setRedirectUriDisplay(getRedirectUri());
  setClientIdInput(getClientId());
  showCredentialsView();
}

function handleSaveClientId() {
  const id = getClientIdInput().trim();
  if (!id) {
    showError('Client ID cannot be empty.');
    return;
  }
  const prev = getClientId();
  saveClientId(id);
  // If the Client ID changed, any existing tokens belong to the old app.
  if (prev && prev !== id) {
    if (_refreshTimer) { clearTimeout(_refreshTimer); _refreshTimer = null; }
    clearTokens();
  }
  hideError();
  showLoginView();
}

// ─── Init ─────────────────────────────────────────────────────────────────────

async function init() {
  document.getElementById('btn-login').addEventListener('click', () => startAuth(getClientId()));
  document.getElementById('btn-save-playlists').addEventListener('click', handleSavePlaylists);
  document.getElementById('btn-manage').addEventListener('click', showSetup);
  document.getElementById('btn-save-client-id').addEventListener('click', handleSaveClientId);
  document.getElementById('btn-edit-credentials').addEventListener('click', showCredentials);
  document.getElementById('btn-edit-credentials-player').addEventListener('click', showCredentials);

  if (!getClientId()) {
    showCredentials();
    return;
  }

  const params = new URLSearchParams(window.location.search);
  if (params.has('code') || params.has('error')) {
    try {
      const tokens = await handleCallback(getClientId());
      if (tokens === null) { showLoginView(); return; }
    } catch (err) {
      showError(err.message);
      showLoginView();
      return;
    }
  }

  if (getAccessToken()) {
    const saved = loadSavedPlaylists();
    if (saved.length === 0) {
      showSetup();
    } else {
      await showPlayer();
    }
  } else {
    showLoginView();
  }
}

document.addEventListener('DOMContentLoaded', init);
