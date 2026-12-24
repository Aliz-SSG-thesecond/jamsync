import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { getIpAddressAsync } from 'expo-network';

import {
  ipv4Prefix24,
  isHostOnOwnHotspot,
  isHotspotInterfaceName,
  isUsableIpv4,
  pickHostAddress,
  uniqueAddresses,
  type AddressRole,
  type LocalAddress,
} from './addressSelection';
import { logDiagnostic } from './diagnostics';

export { ipv4Prefix24, isHotspotInterfaceName, isUsableIpv4, pickHostAddress };
export type { AddressRole, LocalAddress };

interface JamSyncNetworkNativeModule {
  getLocalAddressesAsync(): Promise<LocalAddress[]>;
  bindToWifiAsync?(hostAddresses?: string[]): Promise<boolean>;
  unbindNetworkAsync?(): Promise<void>;
}

async function collectLocalAddresses(): Promise<LocalAddress[]> {
  if (Platform.OS === 'android') {
    try {
      const native = requireOptionalNativeModule<JamSyncNetworkNativeModule>('JamSyncNetwork');
      if (native?.getLocalAddressesAsync) {
        const addresses = await native.getLocalAddressesAsync();
        if (Array.isArray(addresses)) {
          // Trust the native interface list, including an empty result. On
          // Android expo-network reports the active network's address, which
          // while sharing a hotspot is mobile data (a carrier/CGNAT IP), not
          // the hotspot or Wi-Fi LAN address.
          return addresses;
        }
      }
    } catch {
      // Fall back to expo-network below when the native module is unavailable.
    }
  }
  try {
    const address = await getIpAddressAsync();
    if (isUsableIpv4(address)) return [{ interfaceName: '', address, role: 'other' }];
  } catch {
    // No fallback address available.
  }
  return [];
}

/** All usable LAN IPv4 addresses on this phone, hotspot interface first. */
export async function getLocalIpv4AddressesAsync(): Promise<string[]> {
  return uniqueAddresses(await collectLocalAddresses());
}

/**
 * Best-effort local IPv4 address for hosting. Android walks every active
 * interface so hotspot hosting works; iOS keeps expo-network's implementation.
 * Returns null when there is no LAN/hotspot address (for example cellular only).
 */
export async function getHostIpAddressAsync(): Promise<string | null> {
  return pickHostAddress(await collectLocalAddresses());
}

/**
 * Android only: bind this process's HTTP/WS traffic to the Wi-Fi network used
 * to reach the host, so a phone with mobile data on does not send guest
 * traffic over cellular. When the host address matches this phone's own
 * hotspot subnet, keep normal routing instead (the host is a client of our
 * hotspot). Returns true when a Wi-Fi binding is active.
 */
export async function bindGuestTrafficToWifiAsync(
  hostAddresses: string[] = [],
): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const native = requireOptionalNativeModule<JamSyncNetworkNativeModule>('JamSyncNetwork');
  if (!native?.bindToWifiAsync) {
    logDiagnostic('network', 'Native Wi-Fi binding unavailable; using system default network');
    return false;
  }
  try {
    const local = (await native.getLocalAddressesAsync?.()) ?? [];
    if (isHostOnOwnHotspot(local, hostAddresses)) {
      await native.unbindNetworkAsync?.();
      logDiagnostic('network', "Host is on this phone's hotspot; keeping system routing");
      return false;
    }
    const bound = await native.bindToWifiAsync(hostAddresses);
    logDiagnostic(
      'network',
      bound
        ? 'Bound guest traffic to Wi-Fi'
        : 'No Wi-Fi network matched the host; using system default network',
      hostAddresses.join(',') || undefined,
    );
    return bound;
  } catch (e) {
    logDiagnostic('network', 'Wi-Fi binding failed; using system default network', e);
    return false;
  }
}

/** Release any guest-session Wi-Fi binding and return to the system default. */
export async function releaseGuestTrafficBindingAsync(): Promise<void> {
  if (Platform.OS !== 'android') return;
  try {
    const native = requireOptionalNativeModule<JamSyncNetworkNativeModule>('JamSyncNetwork');
    await native?.unbindNetworkAsync?.();
  } catch {
    // Ignore teardown races.
  }
}
