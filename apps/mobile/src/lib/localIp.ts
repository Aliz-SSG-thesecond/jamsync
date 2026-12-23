import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { getIpAddressAsync } from 'expo-network';

export interface LocalAddress {
  interfaceName: string;
  address: string;
}

interface JamSyncNetworkNativeModule {
  getLocalAddressesAsync(): Promise<LocalAddress[]>;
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

/**
 * Best-effort local IPv4 address for hosting. Android walks every active
 * interface so hotspot hosting works; iOS keeps expo-network's implementation.
 */
export async function getHostIpAddressAsync(): Promise<string | null> {
  if (Platform.OS === 'android') {
    try {
      const native = requireOptionalNativeModule<JamSyncNetworkNativeModule>('JamSyncNetwork');
      if (native?.getLocalAddressesAsync) {
        const candidates = await native.getLocalAddressesAsync();
        const picked = pickHostAddress(candidates);
        if (picked) return picked;
      }
    } catch {
      // Fall back to expo-network below.
    }
  }
  try {
    const address = await getIpAddressAsync();
    return isUsableIpv4(address) ? address : null;
  } catch {
    return null;
  }
}
