import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useRouter, type Href } from 'expo-router';

import { BrandMark } from '@/components/BrandMark';
import { Radar } from '@/components/Radar';
import { Screen } from '@/components/Screen';
import { Pill } from '@/components/ui';
import { useApp } from '@/state/AppProvider';
import { colors, fonts, radius, shadow, space, type } from '@/theme';

export default function HomeScreen() {
  const router = useRouter();
  const { displayName, tracks, recent } = useApp();
  const go = (href: string) => router.push(href as Href);

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        bounces
      >
        <View style={styles.header}>
          <View style={styles.wordmark}>
            <BrandMark size={36} />
            <Text style={styles.word}>JamSync</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open settings"
            onPress={() => go('/settings')}
            style={({ pressed }) => [styles.avatarButton, pressed && { opacity: 0.7 }]}
          >
            <Text style={styles.avatarLetter}>
              {(displayName.trim()[0] ?? 'J').toUpperCase()}
            </Text>
          </Pressable>
        </View>

        <View style={styles.hero}>
          <Pill label="Local only · No account" dot tone="lime" />
          <Text style={styles.heroTitle}>
            Same track.{'\n'}
            <Text style={{ color: colors.lime }}>Same beat.</Text>
          </Text>
          <Text style={styles.heroBody}>
            One phone hosts. Friends join over Wi-Fi and hear the same song at the same
            moment — no internet, no login, no cloud.
          </Text>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Host a listening session"
          onPress={() => go('/host-setup')}
          style={({ pressed }) => [styles.hostCardWrap, pressed && styles.cardPressed]}
        >
          <LinearGradient
            colors={['#DEFF62', '#C5F52C', '#A9DC1D']}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={styles.hostCard}
          >
            <View style={styles.hostTop}>
              <View style={styles.hostTag}>
                <Ionicons name="radio-outline" size={13} color={colors.ink} />
                <Text style={styles.hostTagText}>HOST</Text>
              </View>
              <View style={styles.hostArrow}>
                <Ionicons name="arrow-forward" size={22} color={colors.lime} />
              </View>
            </View>
            <Text style={styles.hostTitle}>Start a{'\n'}listening session</Text>
            <Text style={styles.hostSub}>
              Play from your library. Friends join on the same Wi-Fi.
            </Text>
            <View pointerEvents="none" style={styles.hostDecor}>
              <View style={styles.decorDisc} />
              <View style={styles.decorGroove} />
              <View style={styles.decorGrooveInner} />
              <View style={styles.decorLabel} />
              <View style={styles.decorSheen} />
            </View>
          </LinearGradient>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Join a friend's session"
          onPress={() => go('/join')}
          style={({ pressed }) => [styles.joinCard, pressed && styles.cardPressed]}
        >
          <Radar size={74} color={colors.coral} />
          <View style={styles.joinCopy}>
            <Text style={styles.joinTitle}>Join a friend</Text>
            <Text style={styles.joinSub}>Scan their code or pick them from nearby.</Text>
          </View>
          <View style={styles.chevron}>
            <Ionicons name="chevron-forward" size={20} color={colors.text} />
          </View>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open your music library"
          onPress={() => go('/library')}
          style={({ pressed }) => [styles.libraryRow, pressed && { opacity: 0.75 }]}
        >
          <View style={styles.libraryIcon}>
            <Ionicons name="musical-notes" size={18} color={colors.lime} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.libraryTitle}>
              {tracks.length === 0
                ? 'Your library is empty'
                : `${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'} ready to play`}
            </Text>
            <Text style={styles.librarySub}>
              {tracks.length === 0 ? 'Import a song from your phone' : 'Manage your local music'}
            </Text>
          </View>
          <Ionicons name="arrow-forward" size={18} color={colors.muted} />
        </Pressable>

        {recent.length > 0 ? (
          <View style={styles.recent}>
            <Text style={[type.label, { marginBottom: space.sm }]}>Recently joined · tap to rejoin</Text>
            {recent.slice(0, 2).map((entry) => (
              <Pressable
                key={entry.id}
                accessibilityRole="button"
                accessibilityLabel={`Rejoin ${entry.hostName}'s session`}
                onPress={() =>
                  router.push({
                    pathname: '/guest-session',
                    params: {
                      host: entry.host,
                      port: String(entry.port),
                      hostName: entry.hostName,
                    },
                  } as Href)
                }
                style={({ pressed }) => [styles.recentRow, pressed && { opacity: 0.7 }]}
              >
                <View style={styles.recentDot} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.recentName} numberOfLines={1}>
                    {entry.hostName}
                  </Text>
                  <Text style={styles.recentMeta} numberOfLines={1}>
                    {entry.trackTitle ?? 'Listening session'} · {timeAgo(entry.joinedAt)}
                  </Text>
                </View>
                <Ionicons name="refresh-outline" size={16} color={colors.faint} />
              </Pressable>
            ))}
          </View>
        ) : null}

        <View style={styles.how}>
          <Text style={styles.howKicker}>How it works</Text>
          <Step
            number="01"
            title="Pick a track"
            body="Host from music already on your phone. We hash it and keep it local."
          />
          <Step
            number="02"
            title="Share the room"
            body="Friends appear automatically on the same Wi-Fi, or scan your QR code."
          />
          <Step
            number="03"
            title="Press play together"
            body="Guests download the file over Wi-Fi and play it natively. Sync handles the rest."
          />
        </View>

        <View style={styles.footer}>
          <Ionicons name="lock-closed-outline" size={13} color={colors.faint} />
          <Text style={styles.footerText}>
            No cloud. No accounts. Your music stays on your phones.
          </Text>
        </View>
      </ScrollView>
    </Screen>
  );
}

function Step({ number, title, body }: { number: string; title: string; body: string }) {
  return (
    <View style={styles.step}>
      <Text style={styles.stepNumber}>{number}</Text>
      <View style={{ flex: 1 }}>
        <Text style={styles.stepTitle}>{title}</Text>
        <Text style={styles.stepBody}>{body}</Text>
      </View>
    </View>
  );
}

function timeAgo(timestamp: number): string {
  const diff = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: space.xl,
    paddingTop: space.sm,
    paddingBottom: space.huge,
  },
  header: {
    height: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  wordmark: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  word: {
    fontFamily: fonts.black,
    fontSize: 20,
    letterSpacing: -0.7,
    color: colors.text,
  },
  avatarButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.surfaceRaised,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarLetter: {
    fontFamily: fonts.black,
    fontSize: 15,
    color: colors.lime,
  },
  hero: {
    paddingTop: space.xxl,
    paddingBottom: space.xxl,
    gap: space.md,
  },
  heroTitle: {
    ...type.display,
    fontSize: 54,
    lineHeight: 54,
    letterSpacing: -2.8,
  },
  heroBody: {
    ...type.body,
    color: colors.muted,
    fontSize: 15,
    lineHeight: 23,
    maxWidth: 340,
  },
  hostCardWrap: {
    borderRadius: 30,
    ...shadow.floating,
  },
  hostCard: {
    minHeight: 228,
    borderRadius: 30,
    padding: space.xxl,
    overflow: 'hidden',
  },
  cardPressed: {
    transform: [{ scale: 0.985 }],
    opacity: 0.94,
  },
  hostTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  hostTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: 'rgba(10,12,5,0.45)',
    borderRadius: radius.pill,
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  hostTagText: {
    fontFamily: fonts.bold,
    fontSize: 11,
    letterSpacing: 1,
    color: colors.ink,
  },
  hostArrow: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: colors.ink,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hostTitle: {
    fontFamily: fonts.black,
    fontSize: 32,
    lineHeight: 34,
    letterSpacing: -1.3,
    color: colors.ink,
    marginTop: space.lg,
    maxWidth: 220,
  },
  hostSub: {
    fontFamily: fonts.semibold,
    fontSize: 13,
    lineHeight: 18,
    color: 'rgba(10,12,5,0.68)',
    marginTop: space.sm,
    maxWidth: 190,
  },
  hostDecor: {
    position: 'absolute',
    right: -52,
    bottom: -56,
    width: 200,
    height: 200,
  },
  decorDisc: {
    position: 'absolute',
    width: 200,
    height: 200,
    borderRadius: 100,
    backgroundColor: colors.ink,
    opacity: 0.94,
  },
  decorGroove: {
    position: 'absolute',
    width: 152,
    height: 152,
    borderRadius: 76,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.13)',
    left: 24,
    top: 24,
  },
  decorGrooveInner: {
    position: 'absolute',
    width: 112,
    height: 112,
    borderRadius: 56,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
    left: 44,
    top: 44,
  },
  decorLabel: {
    position: 'absolute',
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: colors.lime,
    left: 71,
    top: 71,
    borderWidth: 1,
    borderColor: 'rgba(10,12,5,0.3)',
  },
  decorSheen: {
    position: 'absolute',
    width: 130,
    height: 300,
    backgroundColor: 'rgba(255,255,255,0.07)',
    left: 40,
    top: -120,
    transform: [{ rotate: '28deg' }],
    borderRadius: 100,
  },
  joinCard: {
    marginTop: space.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 26,
    paddingVertical: space.lg,
    paddingLeft: space.md,
    paddingRight: space.lg,
  },
  joinCopy: {
    flex: 1,
    gap: 3,
  },
  joinTitle: {
    ...type.h2,
    fontSize: 21,
  },
  joinSub: {
    fontFamily: fonts.medium,
    fontSize: 13,
    lineHeight: 18,
    color: colors.muted,
  },
  chevron: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.surfaceRaised,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.border,
  },
  libraryRow: {
    marginTop: space.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: colors.bgSoft,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    paddingHorizontal: space.lg,
    paddingVertical: 14,
  },
  libraryIcon: {
    width: 40,
    height: 40,
    borderRadius: 13,
    backgroundColor: 'rgba(214,255,63,0.1)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  libraryTitle: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
  },
  librarySub: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.muted,
    marginTop: 1,
  },
  recent: {
    marginTop: space.xxl,
  },
  recentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  recentDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.faint,
  },
  recentName: {
    fontFamily: fonts.semibold,
    fontSize: 14,
    color: colors.textSoft,
  },
  recentMeta: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.faint,
    marginTop: 1,
  },
  how: {
    marginTop: space.xxxl,
  },
  howKicker: {
    ...type.label,
    color: colors.faint,
    marginBottom: space.md,
  },
  step: {
    flexDirection: 'row',
    gap: space.lg,
    paddingVertical: space.lg,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  stepNumber: {
    fontFamily: fonts.monoMedium,
    fontSize: 12,
    color: colors.lime,
    width: 24,
    paddingTop: 3,
  },
  stepTitle: {
    fontFamily: fonts.bold,
    fontSize: 16,
    color: colors.text,
    marginBottom: 3,
  },
  stepBody: {
    fontFamily: fonts.medium,
    fontSize: 13,
    lineHeight: 19,
    color: colors.muted,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    marginTop: space.xxl,
  },
  footerText: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.faint,
  },
});
