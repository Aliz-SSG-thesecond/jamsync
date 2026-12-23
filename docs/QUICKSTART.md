# Quickstart

Goal: two phones, one song, same beat, in about a minute. No accounts, no internet.

## What you need

- Two physical phones (iOS or Android) on the **same Wi-Fi network** — or one phone sharing a hotspot.
- A development build of JamSync installed on both. Expo Go will **not** work: JamSync uses native modules (TCP sockets, mDNS, audio session, SQLite) that Expo Go does not include.

## Build the app once

```bash
npm install
cd apps/mobile
npx expo prebuild
npx expo run:ios --device      # Mac + Xcode
# or
npx expo run:android --device  # Android Studio + SDK
```

After the first native build, JS-only changes reload with:

```bash
npm run start                  # expo start --dev-client
```

## Host a session (phone A)

1. Open **Library** and tap **Import audio**. Pick a song from the device.
2. Tap the song, then **Go live**.
3. The host screen shows the session name, the LAN address (`ip:port`), and a QR code.
4. Tap **Play**.

## Join a session (phone B)

1. Tap **Join a friend**.
2. The host appears under nearby sessions within a second or two (mDNS).
   - If it does not: tap the QR icon and scan the host's QR code, or type the `ip:port` shown on phone A.
3. Phone B downloads the track over Wi-Fi, aligns its clock, and waits for the host.
4. When the host presses play, both phones start together.

## Good to know

- **`@jamsync/core` tests:** `npm test` runs 42+ Vitest tests, including the 5-guest latency/jitter simulation.
- **Sessions are ephemeral.** Ending or leaving the host screen stops the server and tells every guest.
- **Audio is LAN-only and unencrypted** by design. Use it on networks you trust.
- **Gym Wi-Fi blocking device-to-device traffic?** See [GYM-NETWORKS.md](./GYM-NETWORKS.md).
- **Locking the screen mid-song?** See [BACKGROUND-AUDIO.md](./BACKGROUND-AUDIO.md).
