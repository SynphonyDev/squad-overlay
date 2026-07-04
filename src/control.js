// squad-overlay — control renderer. Thin remote control for the overlay window.

const $ = (id) => document.getElementById(id);
const nameEl = $("name");
const cameraEl = $("camera");
const joinCodeEl = $("joinCode");
const statusEl = $("status");
const roomBadge = $("roomBadge");
const roomCodeEl = $("roomCode");
const roomRoleEl = $("roomRole");
const peersEl = $("peers");
const muteBtn = $("muteBtn");
const leaveBtn = $("leaveBtn");

let camOff = false;

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

async function loadCameras() {
  try {
    // A quick permission nudge so device labels are populated.
    const probe = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    probe.getTracks().forEach((t) => t.stop());
  } catch (_) {
    // Overlay will surface the real error when a room starts.
  }
  const devices = await navigator.mediaDevices.enumerateDevices();
  const cams = devices.filter((d) => d.kind === "videoinput");
  cameraEl.innerHTML = "";
  cams.forEach((cam, i) => {
    const opt = document.createElement("option");
    opt.value = cam.deviceId;
    opt.textContent = cam.label || `Camera ${i + 1}`;
    cameraEl.appendChild(opt);
  });
  if (!cams.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No camera found";
    cameraEl.appendChild(opt);
  }
}
loadCameras();
navigator.mediaDevices.addEventListener?.("devicechange", loadCameras);

$("createBtn").addEventListener("click", () => {
  window.squad.send("room:create", {
    name: nameEl.value || "host",
    deviceId: cameraEl.value || undefined,
  });
  setStatus("Starting camera and opening the room…");
});

$("joinBtn").addEventListener("click", () => {
  window.squad.send("room:join", {
    name: nameEl.value || "friend",
    code: joinCodeEl.value,
    deviceId: cameraEl.value || undefined,
  });
  setStatus("Connecting to the room…");
});

joinCodeEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("joinBtn").click();
});

leaveBtn.addEventListener("click", () => window.squad.send("room:leave"));

muteBtn.addEventListener("click", () => {
  window.squad.send("media:toggle-mute");
  camOff = !camOff;
  muteBtn.textContent = camOff ? "Camera on" : "Camera off";
});

cameraEl.addEventListener("change", () => {
  window.squad.send("media:set-device", { deviceId: cameraEl.value });
});

$("copyCode").addEventListener("click", () => {
  const code = roomCodeEl.textContent.trim();
  if (code && code !== "—") {
    navigator.clipboard.writeText(code);
    setStatus("Code copied — send it to the squad.");
  }
});

// Web join page — lets phones (or any browser) hop into the room.
const PHONE_URL = "https://synphonydev.github.io/squad-overlay/";

$("copyLink").addEventListener("click", () => {
  const code = roomCodeEl.textContent.trim();
  if (code && code !== "—") {
    navigator.clipboard.writeText(PHONE_URL + "?code=" + code);
    setStatus("Phone link copied — anyone who opens it joins this room from their browser.");
  }
});

// ---- updates from the overlay ---------------------------------------------

window.squad.on("status:update", (text) => setStatus(text, false));
window.squad.on("status:error", (text) => setStatus(text, true));

window.squad.on("status:room", (room) => {
  const active = !!(room && room.code);
  roomBadge.classList.toggle("active", active);
  roomCodeEl.textContent = active ? room.code : "—";
  roomRoleEl.textContent = active
    ? room.role === "host" ? "you're hosting — if you leave, the room closes" : "joined as guest"
    : "";
  muteBtn.disabled = !active;
  leaveBtn.disabled = !active;
  if (!active) { camOff = false; muteBtn.textContent = "Camera off"; }
});

window.squad.on("status:peers", (list) => {
  peersEl.innerHTML = "";
  if (!list || !list.length) {
    peersEl.innerHTML = '<li style="color:var(--dim)">Nobody yet</li>';
    return;
  }
  for (const p of list) {
    const li = document.createElement("li");
    li.textContent = p.name;
    peersEl.appendChild(li);
  }
});

window.squad.on("overlay:click-through", (enabled) => {
  setStatus(enabled
    ? "Click-through ON — your mouse ignores the overlay. Ctrl+Shift+M to turn off."
    : "Click-through OFF — you can drag the overlay strip.");
});
