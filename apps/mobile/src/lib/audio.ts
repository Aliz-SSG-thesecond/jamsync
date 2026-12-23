import { setAudioModeAsync, type AudioPlayer } from 'expo-audio';

import type { Track } from '@jamsync/core';

let configured = false;

/** Configure the native audio session for background playback. */
export async function configureAudio(): Promise<void> {
  if (configured) return;
  configured = true;
  try {
    await setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: 'doNotMix',
      allowsRecording: false,
      shouldRouteThroughEarpiece: false,
    });
  } catch {
    configured = false;
  }
}

/** Put the current track on the lock screen and enable media buttons. */
export function attachLockScreen(player: AudioPlayer, track: Track): void {
  try {
    player.setActiveForLockScreen(
      true,
      {
        title: track.title,
        artist: track.artist || 'Unknown artist',
        albumTitle: track.album || 'JamSync',
      },
      {
        showSeekForward: true,
        showSeekBackward: true,
        showNextTrack: false,
        showPreviousTrack: false,
        seekForwardIntervalSeconds: 15,
        seekBackwardIntervalSeconds: 15,
      },
    );
  } catch {
    // Lock-screen controls are a nice-to-have; playback still works.
  }
}

export function detachLockScreen(player: AudioPlayer): void {
  try {
    player.clearLockScreenControls();
  } catch {
    // Ignore.
  }
}
