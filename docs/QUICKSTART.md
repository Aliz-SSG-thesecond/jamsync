# Quickstart

Goal: two phones, one song, same beat, in about a minute. No accounts, no internet.

## What you need

- Two physical phones (iOS or Android) on the **same Wi-Fi network** — or one phone sharing a hotspot.
- A development build of JamSync installed on both. Expo Go will **not** work: JamSync uses native modules (TCP sockets, mDNS, audio session, SQLite) that Expo Go does not include.

## Install the development build once (then fast JS loop)

```bash
npm install
cd apps/mobile
npx expo prebuild
npx expo run:ios --device      # Mac + Xcode
# or
npx expo run:android --device  # Android Studio + SDK
```

That first native run installs the JamSync development build on the phone. From then on, JS-only changes use the fast loop without rebuilding or reinstalling:

```bash
cd apps/mobile
npm start                      # expo start --dev-client; open the installed app and reload on save
```

Only rerun `npx expo run:android --device` / `npx expo run:ios --device` when native dependencies, `app.json`, or native code change.

## Quick Android test APK

To install a local test APK quickly on a modern arm64 phone, build only the arm64 ABI:

```bash
cd apps/mobile
npx expo prebuild --platform android --clean --no-install
cd android
./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
# or: ./gradlew assembleDebug -PreactNativeArchitectures=arm64-v8a
```

Use this flag only for quick local testing; leave it off (or use EAS / the release workflow) when building a universal APK that must install on every phone.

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

- **`@jamsync/core` tests:** `npm test` runs 51 Vitest tests, including the 5-guest latency/jitter simulation.
- **Sessions are ephemeral.** Ending or leaving the host screen stops the server and tells every guest.
- **Audio is LAN-only and unencrypted** by design. Use it on networks you trust.
- **Gym Wi-Fi blocking device-to-device traffic?** See [GYM-NETWORKS.md](./GYM-NETWORKS.md).
- **Locking the screen mid-song?** See [BACKGROUND-AUDIO.md](./BACKGROUND-AUDIO.md).
