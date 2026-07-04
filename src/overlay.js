// squad-overlay — overlay renderer
// Owns the camera and every WebRTC connection. The control window just sends
// commands over IPC (create/join/leave, device change, mute).
//
// Topology: full mesh. The room creator's PeerJS id doubles as the room code.
// Joiners open a data connection to the host; the host maintains the roster
// and rebroadcasts it. Every pair of peers then establishes a direct media
// call, with the lexicographically-smaller id initiating (avoids call glare).
//
// Audio is captured but NEVER played — you're on Discord for voice. The audio
// track only drives the "speaking ping" flash on tiles.

/* global Peer */

const ROOM_PREFIX = "sqov-";
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L
const SPEAK_THRESHOLD = 0.055;
const SPEAK_HOLD_MS = 450;

// Add a TURN server here later if a friend behind strict NAT can't connect.
// Free options: Open Relay (metered.ca), Cloudflare Calls TURN, etc.
const RTC_CONFIG = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    // { urls: "turn:YOUR_TURN_HOST:3478", username: "...", credential: "..." },
  ],
};

const MEDIA_CONSTRAINTS = (deviceId) => ({
  video: {
    deviceId: deviceId ? { exact: deviceId } : undefined,
    width: { ideal: 320 },
    height: { ideal: 240 },
    frameRate: { ideal: 20, max: 24 },
  },
  audio: {
    echoCancellation: true,
    noiseSuppression: true,
  },
});

const tilesEl = document.getElementById("tiles");
const emptyEl = document.getElementById("empty");

const state = {
  peer: null,          // PeerJS instance
  isHost: false,
  roomCode: null,
  myName: "me",
  localStream: null,
  noCamera: false,     // true → self video is the generated name card
  muted: false,
  // peerId -> { call, conn (host only), name, tile, video, analyser, speakUntil, muted }
  peers: new Map(),
  hostConn: null,      // joiner's data connection to the host
  audioCtx: null,
  meters: new Map(),   // peerId (or "self") -> { analyser, data }
};

// ---------------------------------------------------------------- utilities

const sendStatus = (text) => window.squad.send("status:update", text);
const sendError = (text) => window.squad.send("status:error", text);

function randomCode(len = 5) {
  let out = "";
  const buf = new Uint32Array(len);
  crypto.getRandomValues(buf);
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
  return out;
}

function pushPeerList() {
  const list = [{ id: "self", name: state.myName + " (you)" }];
  for (const [id, p] of state.peers) list.push({ id, name: p.name || id });
  window.squad.send("status:peers", list);
  emptyEl.classList.toggle("hidden", !!state.roomCode);
}

// ------------------------------------------------------------------- tiles

function makeTile(id, name, isSelf) {
  const tile = document.createElement("div");
  tile.className = "tile" + (isSelf ? " self" : " remote");
  tile.dataset.peer = id;

  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true; // ALWAYS muted — audio is only for the speaking meter
  tile.appendChild(video);

  const label = document.createElement("div");
  label.className = "name";
  label.textContent = name;
  tile.appendChild(label);

  tilesEl.appendChild(tile);
  return { tile, video, label };
}

function removeTile(id) {
  const p = state.peers.get(id);
  if (p && p.tile) p.tile.remove();
  state.meters.delete(id);
}

// -------------------------------------------------------- speaking meter

function attachMeter(id, stream, tile) {
  const audioTrack = stream.getAudioTracks()[0];
  if (!audioTrack) return;
  if (!state.audioCtx) state.audioCtx = new AudioContext();
  const src = state.audioCtx.createMediaStreamSource(new MediaStream([audioTrack]));
  const analyser = state.audioCtx.createAnalyser();
  analyser.fftSize = 512;
  src.connect(analyser); // analyser is not connected to destination → no playback
  state.meters.set(id, {
    analyser,
    data: new Uint8Array(analyser.fftSize),
    tile,
    speakUntil: 0,
  });
}

function meterLoop() {
  const now = performance.now();
  for (const m of state.meters.values()) {
    m.analyser.getByteTimeDomainData(m.data);
    let sum = 0;
    for (let i = 0; i < m.data.length; i++) {
      const v = (m.data[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / m.data.length);
    if (rms > SPEAK_THRESHOLD) m.speakUntil = now + SPEAK_HOLD_MS;
    m.tile.classList.toggle("speaking", now < m.speakUntil);
  }
  requestAnimationFrame(meterLoop);
}
requestAnimationFrame(meterLoop);

// ------------------------------------------------------------------ media

// A "name card" video track for people with no camera: dark tile + initials.
// Lets camera-less machines join and still send *something* to render remotely.
function placeholderVideoTrack() {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 240;
  const ctx = canvas.getContext("2d");
  const draw = () => {
    ctx.fillStyle = "#171d23";
    ctx.fillRect(0, 0, 320, 240);
    ctx.fillStyle = "#57e389";
    ctx.beginPath();
    ctx.arc(160, 96, 44, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#08130c";
    ctx.font = "700 36px 'Segoe UI', system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText((state.myName || "?").slice(0, 2).toUpperCase(), 160, 98);
    ctx.fillStyle = "#8b98a5";
    ctx.font = "600 16px 'Segoe UI', system-ui, sans-serif";
    ctx.fillText("no camera", 160, 176);
  };
  draw();
  const stream = canvas.captureStream(2);
  // Repaint periodically — captureStream only emits frames when the canvas
  // changes, and some receivers show black until a frame arrives.
  const track = stream.getVideoTracks()[0];
  track._repaintTimer = setInterval(draw, 1000); // cleared in teardown
  return track;
}

async function ensureLocalStream(deviceId) {
  if (state.localStream) return state.localStream;
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia(MEDIA_CONSTRAINTS(deviceId));
  } catch (_) {
    // No camera (or blocked)? Keep the mic alone so the speaking ping works.
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: MEDIA_CONSTRAINTS().audio });
    } catch (_) {
      stream = new MediaStream(); // no devices at all — name card only
    }
  }
  state.noCamera = stream.getVideoTracks().length === 0;
  if (state.noCamera) stream.addTrack(placeholderVideoTrack());
  state.localStream = stream;
  const { tile, video } = makeTile("self", state.myName + " (you)", true);
  if (state.noCamera) tile.classList.add("placeholder");
  video.srcObject = state.localStream;
  attachMeter("self", state.localStream, tile);
  return state.localStream;
}

async function switchDevice(deviceId) {
  if (!state.localStream) return;
  try {
    const fresh = await navigator.mediaDevices.getUserMedia(MEDIA_CONSTRAINTS(deviceId));
    const newVideo = fresh.getVideoTracks()[0];
    const oldVideo = state.localStream.getVideoTracks()[0];

    // Swap the track on every live call without renegotiating.
    for (const p of state.peers.values()) {
      const senders = p.call?.peerConnection?.getSenders() || [];
      const sender = senders.find((s) => s.track && s.track.kind === "video");
      if (sender) await sender.replaceTrack(newVideo);
    }

    if (oldVideo) {
      if (oldVideo._repaintTimer) clearInterval(oldVideo._repaintTimer);
      state.localStream.removeTrack(oldVideo);
      oldVideo.stop();
    }
    state.localStream.addTrack(newVideo);
    fresh.getAudioTracks().forEach((t) => t.stop()); // keep original mic
    newVideo.enabled = !state.muted;
    if (state.noCamera) {
      // Was on the name card; a real camera is live now.
      state.noCamera = false;
      state.meters.get("self")?.tile.classList.remove("placeholder");
    }
    sendStatus("Camera switched.");
  } catch (err) {
    sendError("Couldn't switch camera: " + err.message);
  }
}

function setMuted(muted) {
  state.muted = muted;
  const track = state.localStream?.getVideoTracks()[0];
  if (track) track.enabled = !muted;
  const selfMeter = state.meters.get("self");
  if (selfMeter) selfMeter.tile.classList.toggle("muted", muted);
  broadcastThroughHost({ type: "mute", id: state.peer?.id, muted });
  sendStatus(muted ? "Camera off." : "Camera on.");
}

// ------------------------------------------------------------- mesh logic

function newPeer(requestedId) {
  const peer = requestedId
    ? new Peer(requestedId, { config: RTC_CONFIG })
    : new Peer({ config: RTC_CONFIG });

  peer.on("call", async (call) => {
    // Someone in the roster is calling us with their stream.
    try {
      const stream = await ensureLocalStream();
      call.answer(stream);
      wireCall(call, call.metadata?.name || call.peer);
    } catch (err) {
      sendError("Camera error answering call: " + err.message);
    }
  });

  peer.on("error", (err) => {
    if (err.type === "peer-unavailable") {
      sendError("No room found with that code. Double-check it with the host.");
    } else if (err.type === "unavailable-id") {
      sendError("Room code collision — try creating the room again.");
    } else {
      sendError("Connection error: " + (err.type || err.message));
    }
  });

  peer.on("disconnected", () => {
    sendStatus("Signaling dropped — reconnecting…");
    try { peer.reconnect(); } catch (_) { /* already destroyed */ }
  });

  return peer;
}

function wireCall(call, name) {
  const id = call.peer;
  let entry = state.peers.get(id);
  if (!entry) { entry = {}; state.peers.set(id, entry); }
  if (entry.call && entry.call !== call) entry.call.close();
  entry.call = call;
  entry.name = entry.name || name || id;

  call.on("stream", (remoteStream) => {
    if (!entry.tile) {
      const made = makeTile(id, entry.name, false);
      entry.tile = made.tile;
      entry.video = made.video;
      entry.label = made.label;
    }
    entry.video.srcObject = remoteStream;
    attachMeter(id, remoteStream, entry.tile);
    if (entry.muted) entry.tile.classList.add("muted");
    pushPeerList();
  });

  call.on("close", () => dropPeer(id));
  call.on("error", () => dropPeer(id));
}

function dropPeer(id) {
  const entry = state.peers.get(id);
  if (!entry) return;
  try { entry.call?.close(); } catch (_) {}
  try { entry.conn?.close(); } catch (_) {}
  removeTile(id);
  state.peers.delete(id);
  pushPeerList();
  if (state.isHost) broadcastRoster();
}

function maybeCall(id, name) {
  if (id === state.peer.id || state.peers.get(id)?.call) return;
  // Glare rule: only the smaller id initiates.
  if (state.peer.id < id) {
    const call = state.peer.call(id, state.localStream, {
      metadata: { name: state.myName },
    });
    wireCall(call, name);
  } else {
    // Remember the name so the tile is labeled when they call us.
    let entry = state.peers.get(id);
    if (!entry) { entry = {}; state.peers.set(id, entry); }
    entry.name = name;
  }
}

// ---- host-side roster ------------------------------------------------------

function broadcastRoster() {
  if (!state.isHost) return;
  const roster = [{ id: state.peer.id, name: state.myName }];
  for (const [id, p] of state.peers) {
    if (p.conn && p.conn.open) roster.push({ id, name: p.name });
  }
  const msg = { type: "roster", roster };
  for (const p of state.peers.values()) {
    if (p.conn && p.conn.open) p.conn.send(msg);
  }
  handleRoster(roster); // host reacts to its own roster too
}

function broadcastThroughHost(msg) {
  if (state.isHost) {
    for (const p of state.peers.values()) if (p.conn?.open) p.conn.send(msg);
  } else if (state.hostConn?.open) {
    state.hostConn.send(msg);
  }
}

function handleRoster(roster) {
  for (const { id, name } of roster) maybeCall(id, name);
}

function handleDataMessage(msg, fromId) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "roster") handleRoster(msg.roster || []);
  if (msg.type === "mute") {
    const entry = state.peers.get(msg.id);
    if (entry) {
      entry.muted = !!msg.muted;
      entry.tile?.classList.toggle("muted", entry.muted);
    }
    // Host relays mute notices to everyone else.
    if (state.isHost) {
      for (const [id, p] of state.peers) {
        if (id !== fromId && p.conn?.open) p.conn.send(msg);
      }
    }
  }
}

// ------------------------------------------------------------ room actions

async function createRoom({ name, deviceId }) {
  await teardown();
  state.myName = (name || "host").trim().slice(0, 20);
  await ensureLocalStream(deviceId); // never throws — falls back to a name card
  if (state.noCamera) sendStatus("No camera — friends will see your name card. Tip: join from your phone too.");

  const code = randomCode();
  state.roomCode = code;
  state.isHost = true;
  state.peer = newPeer(ROOM_PREFIX + code);

  state.peer.on("open", () => {
    window.squad.send("status:room", { code, role: "host" });
    sendStatus("Room live. Share the code — friends' faces appear as they join.");
    pushPeerList();
  });

  state.peer.on("connection", (conn) => {
    const id = conn.peer;
    let entry = state.peers.get(id);
    if (!entry) { entry = {}; state.peers.set(id, entry); }
    entry.conn = conn;
    entry.name = conn.metadata?.name || id;

    conn.on("open", () => broadcastRoster());
    conn.on("data", (msg) => handleDataMessage(msg, id));
    conn.on("close", () => dropPeer(id));
  });
}

async function joinRoom({ name, code, deviceId }) {
  await teardown();
  state.myName = (name || "friend").trim().slice(0, 20);
  const clean = (code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!clean) { sendError("Enter the room code from the host."); return; }

  await ensureLocalStream(deviceId); // never throws — falls back to a name card
  if (state.noCamera) sendStatus("No camera — friends will see your name card. Tip: join from your phone too.");

  state.roomCode = clean;
  state.isHost = false;
  state.peer = newPeer();

  state.peer.on("open", () => {
    const conn = state.peer.connect(ROOM_PREFIX + clean, {
      metadata: { name: state.myName },
      reliable: true,
    });
    state.hostConn = conn;
    conn.on("open", () => {
      window.squad.send("status:room", { code: clean, role: "guest" });
      sendStatus("Joined. Waiting for streams…");
    });
    conn.on("data", (msg) => handleDataMessage(msg, conn.peer));
    conn.on("close", () => {
      sendError("Host left — the room is closed.");
      teardown();
    });
    pushPeerList();
  });
}

async function teardown() {
  for (const id of [...state.peers.keys()]) dropPeer(id);
  try { state.hostConn?.close(); } catch (_) {}
  state.hostConn = null;
  try { state.peer?.destroy(); } catch (_) {}
  state.peer = null;
  if (state.localStream) {
    state.localStream.getTracks().forEach((t) => {
      if (t._repaintTimer) clearInterval(t._repaintTimer);
      t.stop();
    });
    state.localStream = null;
  }
  state.noCamera = false;
  removeTile("self");
  const selfTile = tilesEl.querySelector('[data-peer="self"]');
  if (selfTile) selfTile.remove();
  state.meters.clear();
  state.roomCode = null;
  state.isHost = false;
  window.squad.send("status:room", null);
  pushPeerList();
}

// --------------------------------------------------------------- IPC wiring

window.squad.on("room:create", (payload) => createRoom(payload || {}));
window.squad.on("room:join", (payload) => joinRoom(payload || {}));
window.squad.on("room:leave", () => { teardown(); sendStatus("Left the room."); });
window.squad.on("media:set-device", ({ deviceId } = {}) => switchDevice(deviceId));
window.squad.on("media:toggle-mute", () => setMuted(!state.muted));
window.squad.on("overlay:click-through", (enabled) => {
  document.body.classList.toggle("click-through", !!enabled);
});

pushPeerList();
