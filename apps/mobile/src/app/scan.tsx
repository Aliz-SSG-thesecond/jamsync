import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import * as Haptics from 'expo-haptics';
import { useRouter, type Href } from 'expo-router';

import { parseJoinPayload } from '@jamsync/core';

import { Button } from '@/components/Button';
import { Screen } from '@/components/Screen';
import { colors, fonts, space, type } from '@/theme';

export default function ScanScreen() {
  const router = useRouter();
  const { width, height } = useWindowDimensions();
  const [permission, requestPermission] = useCameraPermissions();
  const [torch, setTorch] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lockedRef = useRef(false);
  const askedRef = useRef(false);

  useEffect(() => {
    if (permission && !permission.granted && !permission.canAskAgain) return;
    if (permission && !permission.granted && !askedRef.current) {
      askedRef.current = true;
      void requestPermission();
    }
  }, [permission, requestPermission]);

  const close = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/join' as Href);
  };

  const onScan = useCallback(
    (result: BarcodeScanningResult) => {
      if (lockedRef.current) return;
      const payload = parseJoinPayload(result.data);
      if (!payload) {
        setError('That code is not a JamSync invite. Point at the host’s QR code.');
        return;
      }
      lockedRef.current = true;
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
      router.replace({
        pathname: '/guest-session',
        params: {
          host: payload.host,
          port: String(payload.port),
          sessionId: payload.sessionId,
          ...(payload.token ? { token: payload.token } : {}),
          ...(payload.name ? { hostName: payload.name } : {}),
        },
      } as Href);
    },
    [router],
  );

  const frame = Math.min(width - 72, 270);
  const topSpace = (height - frame) / 2;

  if (!permission) {
    return (
      <Screen glow="none" style={styles.center}>
        <Text style={type.body}>Checking camera access…</Text>
      </Screen>
    );
  }

  if (!permission.granted) {
    return (
      <Screen glow="lime">
        <View style={styles.permissionTop}>
          <Pressable onPress={close} style={styles.closeButton} accessibilityLabel="Close scanner">
            <Ionicons name="close" size={22} color={colors.text} />
          </Pressable>
        </View>
        <View style={styles.permissionBody}>
          <View style={styles.permissionIcon}>
            <Ionicons name="qr-code-outline" size={34} color={colors.lime} />
          </View>
          <Text style={type.h1}>Scan the host&apos;s code</Text>
          <Text style={styles.permissionText}>
            JamSync needs the camera only while this screen is open, and only to read the join
            code. Nothing is recorded or uploaded.
          </Text>
          {permission.canAskAgain ? (
            <Button
              label="Allow camera"
              icon="camera-outline"
              size="lg"
              onPress={() => void requestPermission()}
              fullWidth
            />
          ) : (
            <Text style={styles.permissionText}>
              Camera access is off for JamSync. Enable it in your phone&apos;s Settings, or join by
              address instead.
            </Text>
          )}
          <Button label="Enter address instead" variant="secondary" onPress={close} fullWidth />
        </View>
      </Screen>
    );
  }

  return (
    <View style={styles.root}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        enableTorch={torch}
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={onScan}
      />

      <View style={[styles.scrim, { height: Math.max(0, topSpace - 36) }]}>
        <View style={styles.head}>
          <Pressable onPress={close} style={styles.closeButton} accessibilityLabel="Close scanner">
            <Ionicons name="close" size={22} color={colors.text} />
          </Pressable>
          <Text style={styles.headTitle}>Scan a JamSync code</Text>
          <Pressable
            onPress={() => setTorch((value) => !value)}
            style={[styles.closeButton, torch && { backgroundColor: colors.lime }]}
            accessibilityLabel="Toggle flashlight"
          >
            <Ionicons name="flashlight" size={19} color={torch ? colors.ink : colors.text} />
          </Pressable>
        </View>
      </View>

      <View style={styles.middle} pointerEvents="box-none">
        <View style={[styles.scrimSide, { flex: 1 }]} />
        <View style={[styles.frame, { width: frame, height: frame }]}>
          <Corner style={styles.tl} />
          <Corner style={styles.tr} />
          <Corner style={styles.bl} />
          <Corner style={styles.br} />
          <View style={styles.scanLine} />
        </View>
        <View style={[styles.scrimSide, { flex: 1 }]} />
      </View>

      <View style={styles.bottom}>
        <Text style={styles.bottomTitle}>
          {error ?? 'Point at the QR code on the host’s Live session screen'}
        </Text>
        {error ? (
          <Button
            label="Try again"
            variant="secondary"
            size="sm"
            onPress={() => {
              setError(null);
              lockedRef.current = false;
            }}
          />
        ) : null}
        <Text style={styles.bottomHint}>Codes are checked before anything is opened.</Text>
      </View>
    </View>
  );
}

function Corner({ style }: { style: object }) {
  return <View style={[styles.corner, style]} />;
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#000',
  },
  center: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  scrim: {
    backgroundColor: 'rgba(4,5,6,0.74)',
    paddingTop: 54,
    paddingHorizontal: space.lg,
  },
  scrimSide: {
    backgroundColor: 'rgba(4,5,6,0.74)',
  },
  middle: {
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  frame: {
    borderRadius: 30,
    backgroundColor: 'transparent',
    overflow: 'hidden',
  },
  corner: {
    position: 'absolute',
    width: 38,
    height: 38,
    borderColor: colors.lime,
  },
  tl: {
    top: 0,
    left: 0,
    borderTopWidth: 4,
    borderLeftWidth: 4,
    borderTopLeftRadius: 28,
  },
  tr: {
    top: 0,
    right: 0,
    borderTopWidth: 4,
    borderRightWidth: 4,
    borderTopRightRadius: 28,
  },
  bl: {
    bottom: 0,
    left: 0,
    borderBottomWidth: 4,
    borderLeftWidth: 4,
    borderBottomLeftRadius: 28,
  },
  br: {
    bottom: 0,
    right: 0,
    borderBottomWidth: 4,
    borderRightWidth: 4,
    borderBottomRightRadius: 28,
  },
  scanLine: {
    position: 'absolute',
    left: 20,
    right: 20,
    top: '50%',
    height: 2,
    backgroundColor: 'rgba(214,255,63,0.55)',
    borderRadius: 2,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
  },
  headTitle: {
    fontFamily: fonts.bold,
    fontSize: 16,
    color: colors.text,
  },
  closeButton: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.12)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.16)',
  },
  bottom: {
    flex: 1,
    backgroundColor: 'rgba(4,5,6,0.86)',
    alignItems: 'center',
    paddingTop: space.xl,
    paddingHorizontal: space.xxl,
    gap: space.md,
  },
  bottomTitle: {
    fontFamily: fonts.semibold,
    fontSize: 15,
    lineHeight: 21,
    color: colors.text,
    textAlign: 'center',
  },
  bottomHint: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.faint,
    textAlign: 'center',
  },
  permissionTop: {
    paddingHorizontal: space.xl,
    paddingTop: space.sm,
  },
  permissionBody: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: space.xxl,
    gap: space.lg,
  },
  permissionIcon: {
    width: 68,
    height: 68,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(214,255,63,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(214,255,63,0.25)',
  },
  permissionText: {
    ...type.body,
    color: colors.muted,
    lineHeight: 22,
  },
});
