# Background audio and screen-locked playback

The whole point of JamSync is that the phones go in a pocket, the screens lock, and the music keeps going. Here is what is configured and what to expect.

## What is configured

| Platform | Setting | Where |
| --- | --- | --- |
| iOS | `UIBackgroundModes: ["audio"]` | `apps/mobile/app.json` → `expo.ios.infoPlist` |
| iOS | `NSLocalNetworkUsageDescription`, `NSBonjourServices: ["_jamsync._tcp"]` | same |
| Android | `enableBackgroundPlayback: true` on the `expo-audio` plugin | `apps/mobile/app.json` → `plugins` |
| Android | Foreground media service (from the `expo-audio` config plugin) | same |
| Android | `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `CHANGE_WIFI_MULTICAST_STATE` | `expo.android.permissions` |

`expo-audio` exposes lock-screen now-playing metadata and transport controls while a track is loaded.

## What survives a locked screen

**Guest (listener):**

- Audio playback continues — that is the native player, not a JavaScript loop.
- The WebSocket control channel may be suspended by the OS while the app is backgrounded. That is acceptable: playback continues independently and only a small drift accumulates.
- If the socket drops while the guest is out of Wi-Fi range or the app is suspended, the guest keeps retrying on a capped backoff instead of giving up. It also reconnects immediately when the app returns to the foreground or the network comes back, as long as the host session is still alive.
- On returning to the foreground, the guest forces a fresh clock burst and a hard seek (`forceResync('foreground')`). If the app was suspended, it resyncs before the first audible beat.
- Expected drift while suspended: consumer clock crystals differ by ~20 ppm ≈ 1.2 ms/minute, so a 45-minute set is on the order of 50 ms — inaudible, and corrected on resume anyway.

**Host:**

- The host player keeps playing in the background.
- If the host app is suspended long enough that the server is killed, guests see the connection drop and the session ends. This is an OS limit; keep the host phone's screen on if you can (a host is usually plugged into a speaker anyway).

## What does not survive

- **Force-quitting** the app ends the session (host) or disconnects (guest).
- **Do Not Disturb / Focus** does not affect playback, but may silence reaction sounds.
- On some Android OEMs (Xiaomi, Samsung, Huawei), aggressive battery optimisation can kill a backgrounded app. Exempt JamSync from battery optimisation in system settings if the host phone drops the session when the screen is off.
- iOS Low Power Mode may throttle network activity; playback is unaffected.

## How to verify on a device

1. Start a session with both phones unlocked and in sync.
2. Lock both screens. Wait 10 minutes.
3. Unlock the guest. The sync status should briefly show `resyncing`, then `locked`; audible drift should be gone within a second.
4. Lock only the guest, leave the host on. Change tracks from the host. Unlock the guest and confirm it follows.
