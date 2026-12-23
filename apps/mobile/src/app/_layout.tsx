import React, { useEffect } from 'react';
import { Linking, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { Stack, useRouter, type Href } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useFonts } from 'expo-font';
import {
  DMMono_400Regular,
  DMMono_500Medium,
} from '@expo-google-fonts/dm-mono';
import {
  Manrope_400Regular,
  Manrope_500Medium,
  Manrope_600SemiBold,
  Manrope_700Bold,
  Manrope_800ExtraBold,
} from '@expo-google-fonts/manrope';

import { parseJoinPayload } from '@jamsync/core';

import { colors } from '@/theme';
import { AppProvider } from '@/state/AppProvider';

void SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  const [loaded, error] = useFonts({
    Manrope_400Regular,
    Manrope_500Medium,
    Manrope_600SemiBold,
    Manrope_700Bold,
    Manrope_800ExtraBold,
    DMMono_400Regular,
    DMMono_500Medium,
  });

  useEffect(() => {
    if (loaded || error) {
      void SplashScreen.hideAsync();
    }
  }, [loaded, error]);

  if (!loaded && !error) return <View style={{ flex: 1, backgroundColor: colors.bg }} />;

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.bg }}>
      <SafeAreaProvider>
        <AppProvider>
          <JoinLinkListener />
          <Stack
            screenOptions={{
              headerShown: false,
              contentStyle: { backgroundColor: colors.bg },
              animation: 'slide_from_right',
            }}
          >
            <Stack.Screen name="index" />
            <Stack.Screen name="library" options={{ animation: 'slide_from_bottom' }} />
            <Stack.Screen name="host-setup" />
            <Stack.Screen name="host-session" options={{ gestureEnabled: false }} />
            <Stack.Screen name="join" />
            <Stack.Screen name="guest-session" options={{ gestureEnabled: false }} />
            <Stack.Screen name="settings" options={{ presentation: 'modal', animation: 'slide_from_bottom' }} />
            <Stack.Screen name="scan" options={{ presentation: 'fullScreenModal', animation: 'fade' }} />
            <Stack.Screen name="track-edit" options={{ presentation: 'modal', animation: 'slide_from_bottom' }} />
          </Stack>
        </AppProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

/** Opens a shared jamsync:// invite link directly into the guest session. */
function JoinLinkListener() {
  const router = useRouter();

  useEffect(() => {
    const handle = (url: string | null | undefined) => {
      if (!url) return;
      const payload = parseJoinPayload(url);
      if (!payload) return;
      router.push({
        pathname: '/guest-session',
        params: {
          host: payload.host,
          port: String(payload.port),
          sessionId: payload.sessionId,
          ...(payload.token ? { token: payload.token } : {}),
          ...(payload.name ? { hostName: payload.name } : {}),
        },
      } as Href);
    };
    void Linking.getInitialURL().then(handle).catch(() => undefined);
    const sub = Linking.addEventListener('url', (event) => handle(event.url));
    return () => sub.remove();
  }, [router]);

  return null;
}
