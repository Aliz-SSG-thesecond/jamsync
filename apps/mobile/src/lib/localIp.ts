import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { getIpAddressAsync } from 'expo-network';

import { logDiagnostic } from './diagnostics';

export interface LocalAddress {
  interfaceName: string;
  address: string;
}

interface JamSyncNetworkNativeModule {
  getLocalAddressesAsync(): Promise<LocalAddress[]>;
  bindToWifiAsync?(hostAddresses?: string[]): Promise<boolean>;
  unbindNetworkAsync?(): Promise<void>;
}

const EXCLUDED_INTERFACE = /^(lo|rmnet|ccmni|tun)/i;
const HOTSPOT_INTERFACE = /^(ap\d*|swlan\d*|softap\d*|wlan[1-9]\d*|wifi[1-9]\d*)$/i;
const WIFI_INTERFACE = /^(wlan\d*|wifi\d*|eth\d*|en\d*)$/i;

export function isUsableIpv4(value: string | null | undefined): value is string {
  if (!value) return false;
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  if (parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  return !value.startsWith('127.') && !value.startsWith('169.254.');
}

export function isHotspotInterfaceName(name: string): boolean {
  return HOTSPOT_INTERFACE.test(name);
}

/** First three octets of a usable IPv4 address, or null. */
export function ipv4Prefix24(value: string | null | undefined): string | null {
  if (!isUsableIpv4(value)) return null;
  return value.split('.').slice(0, 3).join('.');
}

function interfaceRank(name: string): number {
  if (HOTSPOT_INTERFACE.test(name)) return 0;
  if (WIFI_INTERFACE.test(name)) return 1;
  return 2;
}

/** Rank usable LAN IPv4 candidates: hotspot interfaces first, then Wi-Fi. */
export function pickHostAddress(candidates: LocalAddress[]): string | null {
  const usable = candidates
    .filter((item) => item.interfaceName && !EXCLUDED_INTERFACE.test(item.interfaceName))
    .filter((item) => isUsableIpv4(item.address))
    .map((item, index) => ({ ...item, index, rank: interfaceRank(item.interfaceName) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);
  return usable[0]?.address ?? null;
}

async function collectLocalAddresses(): Promise<LocalAddress[]> {
  const candidates: LocalAddress[] = [];
  if (Platform.OS === 'android') {
    try {
      const native = requireOptionalNativeModule<JamSyncNetworkNativeModule>('JamSyncNetwork');
      if (native?.getLocalAddressesAsync) {
        candidates.push(...(await native.getLocalAddressesAsync()));
      }
    } catch {
      // Fall back to expo-network below.
    }
  }
  try {
    const address = await getIpAddressAsync();
    if (isUsableIpv4(address)) candidates.push({ interfaceName: '', address });
  } catch {
    // No fallback address available.
  }
  return candidates;
}

function rankedAddresses(candidates: LocalAddress[]): string[] {
  const ordered = candidates
    .filter((item) => isUsableIpv4(item.address))
    .filter((item) => !item.interfaceName || !EXCLUDED_INTERFACE.test(item.interfaceName))
    .map((item, index) => ({
      address: item.address,
      index,
      rank: item.interfaceName ? interfaceRank(item.interfaceName) : 2,
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);
  return [...new Set(ordered.map((item) => item.address))];
}

/** All usable LAN IPv4 addresses on this phone, hotspot interface first. */
export async function getLocalIpv4AddressesAsync(): Promise<string[]> {
  return rankedAddresses(await collectLocalAddresses());
}

/**
 * Best-effort local IPv4 address for hosting. Android walks every active
 * interface so hotspot hosting works; iOS keeps expo-network's implementation.
 */
export async function getHostIpAddressAsync(): Promise<string | null> {
  const addresses = await getLocalIpv4AddressesAsync();
  if (addresses[0]) return addresses[0];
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
    const hotspotPrefixes = new Set(
      local
        .filter((item) => isHotspotInterfaceName(item.interfaceName))
        .map((item) => ipv4Prefix24(item.address))
        .filter((prefix): prefix is string => prefix !== null),
    );
    const hostIsOnOwnHotspot = hostAddresses.some((address) => {
      const prefix = ipv4Prefix24(address);
      return prefix !== null && hotspotPrefixes.has(prefix);
    });
    if (hostIsOnOwnHotspot) {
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
