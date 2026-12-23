# Gym and public Wi-Fi networks

JamSync assumes the two phones can send packets to each other directly on the local network. Many public networks break that assumption. Here is what actually goes wrong and what still works.

## The three failure modes

| Symptom | Cause | Fix |
| --- | --- | --- |
| Nearby sessions never appear | **Client isolation** (AP isolation): the router blocks device-to-device traffic | Use a hotspot instead, or QR/manual entry *if* isolation is partial. If all LAN traffic is blocked, no app can work — switch networks. |
| Discovery finds nothing, but QR/manual works | **Multicast blocked**: mDNS (Bonjour) is filtered, unicast is allowed | Scan the QR code or type `ip:port`. |
| QR connects, then stalls | **Captive portal** or isolation applied after association | Disconnect and reconnect; if it persists, use a hotspot. |

JamSync detects "nothing found after a few seconds" and switches the UI from the discovery spinner to QR + manual entry instead of waiting forever.

## Hotspot is the reliable fallback

One phone creates a hotspot, the other joins it, and the two phones are on a private LAN with no isolation.

- **Android:** Settings → Hotspot & tethering → Portable hotspot (or the quick-settings tile).
- **iOS:** Settings → Personal Hotspot. iOS cannot be asked to start a hotspot from an app, so the user must enable it manually.
- **Turn mobile data off on the hotspot phone** if you do not want the guest to reach the internet through it.

> **Gotcha:** if the phone that provides the hotspot does not appear to nearby discovery, make the **other** phone the host and let the hotspot phone join — or use the QR code / shown `ip:port`, which work either way on Android.

## Battery and data

- The host uploads the track once per guest over Wi-Fi. No mobile data is used.
- Both phones keep the Wi-Fi radio busy for the duration of the session. Expect roughly 1–2% battery per hour extra on top of audio playback.
- The actual audio path is not streaming: the guest downloads the file once and then plays locally.
