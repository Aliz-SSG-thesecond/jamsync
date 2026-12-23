import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { getIpAddressAsync } from 'expo-network';

export interface LocalAddress {
  interfaceName: string;
  address: string;
}

interface JamSyncNetworkNativeModule {
  getLocalAddressesAsync(): Promise<LocalAddress[]>;
  bindToWifiAsync?(): Promise<boolean>;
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
 * traffic over cellular. Never binds when this phone is sharing a hotspot.
 * Returns true when a Wi-Fi binding is active.
 */
export async function bindGuestTrafficToWifiAsync(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  try {
    const native = requireOptionalNativeModule<JamSyncNetworkNativeModule>('JamSyncNetwork');
    if (!native?.bindToWifiAsync) return false;
    const candidates = (await native.getLocalAddressesAsync?.()) ?? [];
    if (candidates.some((item) => isHotspotInterfaceName(item.interfaceName))) {
      await native.unbindNetworkAsync?.();
      return false;
    }
    return await native.bindToWifiAsync();
  } catch {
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
