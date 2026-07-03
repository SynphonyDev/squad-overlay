# squad-overlay

An always-on-top strip of your friends' webcam faces, floating beside Valorant (or any game in **borderless windowed** mode). Video only — voice stays on Discord. Tiles flash green when someone yells.

**Anti-cheat note:** this is a plain OS-level window. It never injects into, reads, or touches any game process, which is exactly why it coexists with Vanguard. Keep it that way.

## Setup (each friend does this once)

1. Install Node.js LTS from https://nodejs.org (defaults are fine).
2. Unzip this folder anywhere, then in a terminal inside the folder:

```
npm install
npm start
```

That's it. `npm install` only downloads Electron; the WebRTC library is bundled.

## Using it

1. Everyone runs the app. Two windows open: a **control window** and the transparent **overlay strip** on the right edge of your screen.
2. One person clicks **Create room** and shares the 5-letter code (Discord chat works).
3. Everyone else types the code and clicks **Join room**.
4. Set Valorant to **Borderless** (Settings → Video → Display Mode). Faces float on top.

Controls:

- **Ctrl+Shift+O** — hide/show the overlay (mid-clutch panic button)
- **Ctrl+Shift+M** — click-through toggle. ON = your mouse ignores the tiles entirely. OFF = you can drag the strip around by its top pill.
- **Camera off** — freezes your outgoing video (labels you "cam off" on everyone's overlay)

Your mic is captured **only** to drive the green "speaking" flash — audio is never played to anyone. Mute yourself in Discord as usual; the flash still works.

## Troubleshooting

- **Overlay is a solid black box** → GPU/driver quirk with transparent windows. Run `npm run start:soft` instead, or uncomment `app.disableHardwareAcceleration()` at the top of `src/main.js`.
- **Overlay disappears when the game is focused** → you're in *exclusive* Fullscreen. Switch to Borderless.
- **A friend joins but their video never appears** → strict NAT (dorm/corporate/CGNAT network). Add a TURN server in `RTC_CONFIG` at the top of `src/overlay.js` — free tiers: Open Relay by Metered, Cloudflare TURN.
- **"No room found with that code"** → host isn't in the room anymore, or a typo. Codes never use 0/O/1/I/L.
- **Host quits → room closes for everyone.** Known v1 limitation; just make someone else create a new room.
- **Camera permission denied** → Windows Settings → Privacy & security → Camera → allow desktop apps.

## How it works (30 seconds)

Electron draws a frameless transparent always-on-top window. PeerJS (free public cloud) handles signaling: the host's peer ID *is* the room code, joiners open a data channel to the host, the host rebroadcasts the roster, and every pair of peers opens a direct WebRTC video call (smaller ID initiates, which avoids call glare). Capture is 320×240 @ ~20fps to stay light. A Web Audio analyser reads each stream's mic level and flashes the tile border — nothing is ever connected to speakers.

## Later, if you want

- Package it into a single .exe with `electron-builder` so friends skip Node entirely
- A relay/SFU (e.g. LiveKit free tier) if you regularly play with 6+ people — mesh upload cost grows with each peer
- Host migration so the room survives the host quitting
