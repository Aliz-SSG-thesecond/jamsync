import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter, type Href } from 'expo-router';

import { Button, IconButton } from '@/components/Button';
import { Radar } from '@/components/Radar';
import { Screen } from '@/components/Screen';
import { TopBar } from '@/components/TopBar';
import { useKeyboardScroll } from '@/components/useKeyboardScroll';
import { Card, Pill, TextField } from '@/components/ui';
import { discoverSessions, type DiscoveredHost } from '@/lib/discovery';
import { colors, fonts, radius, space, type } from '@/theme';

export interface GuestRouteParams {
  host: string;
  port: string;
  sessionId?: string;
  token?: string;
  hostName?: string;
  /** Comma-separated fallback IPv4 addresses resolved by mDNS. */
  addresses?: string;
}

export default function JoinScreen() {
  const router = useRouter();
  const [hosts, setHosts] = useState<DiscoveredHost[]>([]);
  const [scanning, setScanning] = useState(true);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualAddress, setManualAddress] = useState('');
  const [manualError, setManualError] = useState<string | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [tipIndex, setTipIndex] = useState(0);
  const mounted = useRef(true);
  const { scrollRef, onScroll } = useKeyboardScroll<ScrollViewInstance>();

  useEffect(() => {
    mounted.current = true;
    const handle = discoverSessions(
      (found) => {
        if (!mounted.current) return;
        setHosts(found);
        setScanning(false);
      },
      (message) => {
        if (!mounted.current) return;
        setDiscoveryError(message);
        setScanning(false);
      },
    );
    const timeout = setTimeout(() => {
      if (mounted.current) setScanning(false);
    }, 9000);
    return () => {
      mounted.current = false;
      clearTimeout(timeout);
      handle.stop();
    };
  }, []);

  const tips = useMemo(
    () => [
      'Both phones need to be on the same Wi-Fi network.',
      'No Wi-Fi? Share a hotspot from one phone and join it on the other. Either phone can host.',
      'If the room never appears, scan the host’s QR code instead.',
    ],
    [],
  );

  const connectTo = (host: string, port: number, extra?: Partial<GuestRouteParams>, label?: string) => {
    setManualError(null);
    Keyboard.dismiss();
    setChecking(label ?? `${host}:${port}`);
    router.push({
      pathname: '/guest-session',
      params: {
        host,
        port: String(port),
        ...(extra?.sessionId ? { sessionId: extra.sessionId } : {}),
        ...(extra?.token ? { token: extra.token } : {}),
        ...(extra?.hostName ? { hostName: extra.hostName } : {}),
        ...(extra?.addresses ? { addresses: extra.addresses } : {}),
      },
    } as Href);
  };

  const connectManual = () => {
    const raw = manualAddress
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/^jamsync:\/\//i, '')
      .replace(/\/.*$/, '');
    if (!raw) {
      setManualError('Enter the address shown on the host phone.');
      return;
    }
    // IPv4:port is what the host displays. Hostnames are accepted too.
    const match = /^([^:\s]+)(?::(\d{1,5}))?$/.exec(raw);
    if (!match) {
      setManualError('Use an address like 192.168.1.24:8765');
      return;
    }
    const host = match[1] as string;
    const port = Number(match[2] ?? '8765');
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      setManualError('That port does not look right.');
      return;
    }
    connectTo(host, port, undefined, 'manual');
  };

  const hasHosts = hosts.length > 0;
  const activeTip = tips[tipIndex % tips.length];

  return (
    <Screen glow="coral" keyboard>
      <TopBar
        title="Join a session"
        right={
          <IconButton
            name="qr-code-outline"
            accessibilityLabel="Scan QR code"
            tone="lime"
            onPress={() => router.push('/scan' as Href)}
          />
        }
      />
      <ScrollView
        ref={scrollRef}
        onScroll={onScroll}
        scrollEventThrottle={16}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {hasHosts ? (
          <>
            <View style={styles.foundHead}>
              <View style={{ flex: 1 }}>
                <Text style={type.label}>On your Wi-Fi</Text>
                <Text style={type.h1}>Rooms nearby</Text>
              </View>
              <Pill label={scanning ? 'Scanning…' : 'Live'} tone="lime" dot />
            </View>

            <View style={styles.hostList}>
              {hosts.map((host, index) => (
                <Pressable
                  key={host.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Join ${host.hostName}'s session`}
                  onPress={() =>
                    connectTo(
                      host.host,
                      host.port,
                      {
                        sessionId: host.sessionId,
                        token: host.token,
                        hostName: host.hostName,
                        addresses: host.addresses.join(','),
                      },
                      host.serviceName,
                    )
                  }
                  style={({ pressed }) => [styles.hostCard, pressed && { transform: [{ scale: 0.985 }], opacity: 0.9 }]}
                >
                  <View style={styles.hostCardTop}>
                    <View style={styles.hostPulse}>
                      <Radar size={44} color={index % 2 === 0 ? colors.lime : colors.coral} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.hostName} numberOfLines={1}>
                        {host.hostName}
                      </Text>
                      <Text style={styles.hostTrack} numberOfLines={1}>
                        {host.trackTitle ? `Playing ${host.trackTitle}` : 'Listening session'}
                      </Text>
                    </View>
                    <View style={styles.joinArrow}>
                      {checking === host.serviceName ? (
                        <ActivityIndicator size="small" color={colors.ink} />
                      ) : (
                        <Ionicons name="arrow-forward" size={19} color={colors.ink} />
                      )}
                    </View>
                  </View>
                  <View style={styles.hostMeta}>
                    <Pill label={`${host.host}:${host.port}`} icon="wifi-outline" tone="neutral" />
                    <Pill label="Tap to join" tone="lime" />
                  </View>
                </Pressable>
              ))}
            </View>

            <View style={styles.otherOptions}>
              <Button
                label="Scan a QR code instead"
                variant="secondary"
                icon="qr-code-outline"
                onPress={() => router.push('/scan' as Href)}
                fullWidth
              />
            </View>
          </>
        ) : (
          <>
            <View style={styles.radarWrap}>
              <Radar size={188} color={scanning ? colors.lime : colors.faint} active={scanning} />
              <View style={styles.radarLabel}>
                <Text style={styles.radarKicker}>{scanning ? 'SCANNING' : 'NO ROOMS YET'}</Text>
                <Text style={styles.radarTitle}>
                  {scanning ? 'Looking around…' : 'Nobody nearby yet'}
                </Text>
              </View>
            </View>

            <Text style={styles.lead}>
              {scanning
                ? 'Keep both phones on the same Wi-Fi. Rooms usually appear in a second or two.'
                : 'Ask the host to open their session, or use their QR code to join directly.'}
            </Text>

            <View style={styles.actions}>
              <Button
                label="Scan QR code"
                icon="qr-code-outline"
                size="lg"
                fullWidth
                onPress={() => router.push('/scan' as Href)}
              />
              <Button
                label={manualOpen ? 'Hide address entry' : 'Enter address manually'}
                variant="secondary"
                icon="keypad-outline"
                fullWidth
                onPress={() => {
                  setManualOpen((open) => !open);
                  setManualError(null);
                }}
              />
            </View>

            {manualOpen ? (
              <Card tone="surface" style={{ gap: space.md }}>
                <Text style={type.h3}>Join by address</Text>
                <TextField
                  value={manualAddress}
                  onChangeText={(value) => {
                    setManualAddress(value);
                    setManualError(null);
                  }}
                  placeholder="192.168.1.24:8765"
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="numbers-and-punctuation"
                  returnKeyType="go"
                  onSubmitEditing={connectManual}
                  error={manualError ?? undefined}
                  hint="Find this on the host's Live session screen under the QR code."
                />
                <Button
                  label="Connect"
                  icon="arrow-forward"
                  loading={checking === 'manual'}
                  onPress={connectManual}
                />
              </Card>
            ) : null}

            <Pressable
              onPress={() => setTipIndex((index) => index + 1)}
              style={styles.tipCard}
              accessibilityRole="button"
              accessibilityLabel="Next networking tip"
            >
              <View style={styles.tipIcon}>
                <Ionicons name="bulb-outline" size={18} color={colors.amber} />
              </View>
              <View style={{ flex: 1, gap: 3 }}>
                <Text style={styles.tipLabel}>WHY CAN&apos;T I SEE THE ROOM?</Text>
                <Text style={styles.tipText}>{activeTip}</Text>
              </View>
              <View style={styles.tipCount}>
                <Text style={styles.tipCountText}>
                  {(tipIndex % tips.length) + 1}/{tips.length}
                </Text>
              </View>
            </Pressable>
          </>
        )}

        {discoveryError && !hasHosts ? (
          <Text style={styles.discoveryError}>
            Nearby discovery is unavailable on this network. QR and manual address still work.
          </Text>
        ) : null}

        {hasHosts ? (
          <View style={styles.hintBox}>
            <Ionicons name="information-circle-outline" size={16} color={colors.muted} />
            <Text style={styles.hintText}>
              The host must keep their session open. If they lock their phone, the room stays live;
              if they end it, everyone is disconnected.
            </Text>
          </View>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: space.xl,
    paddingBottom: space.giant,
    gap: space.xl,
  },
  foundHead: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    paddingTop: space.sm,
    gap: 12,
  },
  hostList: {
    gap: space.md,
  },
  hostCard: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    padding: space.lg,
    gap: space.md,
  },
  hostCardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
  },
  hostPulse: {
    width: 52,
    height: 52,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hostName: {
    fontFamily: fonts.bold,
    fontSize: 18,
    letterSpacing: -0.3,
    color: colors.text,
  },
  hostTrack: {
    fontFamily: fonts.medium,
    fontSize: 13,
    color: colors.muted,
    marginTop: 2,
  },
  joinArrow: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: colors.lime,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hostMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  otherOptions: {
    gap: space.md,
    marginTop: space.xs,
  },
  radarWrap: {
    alignItems: 'center',
    paddingTop: space.xl,
    gap: space.lg,
  },
  radarLabel: {
    alignItems: 'center',
    gap: 4,
  },
  radarKicker: {
    ...type.label,
    color: colors.lime,
    fontSize: 11,
  },
  radarTitle: {
    ...type.h2,
    fontSize: 26,
  },
  lead: {
    ...type.body,
    color: colors.muted,
    textAlign: 'center',
    paddingHorizontal: space.md,
    lineHeight: 22,
  },
  actions: {
    gap: space.md,
  },
  tipCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: colors.bgSoft,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    padding: space.lg,
  },
  tipIcon: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: 'rgba(255,209,102,0.1)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  tipLabel: {
    fontFamily: fonts.bold,
    fontSize: 11,
    letterSpacing: 1,
    color: colors.amber,
  },
  tipText: {
    fontFamily: fonts.medium,
    fontSize: 13,
    lineHeight: 19,
    color: colors.textSoft,
  },
  tipCount: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: colors.surfaceRaised,
  },
  tipCountText: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.muted,
  },
  discoveryError: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.faint,
    textAlign: 'center',
  },
  hintBox: {
    flexDirection: 'row',
    gap: space.sm,
    paddingHorizontal: space.sm,
  },
  hintText: {
    flex: 1,
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.faint,
  },
});
