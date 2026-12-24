/**
 * Pure LAN address selection helpers. Kept free of React Native / native
 * imports so the host-address and guest-binding rules can be unit tested.
 */

export type AddressRole = 'hotspot' | 'wifi' | 'other';

export interface LocalAddress {
  interfaceName: string;
  address: string;
  /**
   * Interface role reported by the native Android module. When absent (iOS,
   * or older builds), the helpers fall back to interface-name heuristics.
   */
  role?: AddressRole;
}

const EXCLUDED_INTERFACE =
  /^(lo|rmnet|ccmni|tun|pdp|v4-|p2p|dummy|ifb|sit|ip6tnl|gre|ppp)/i;
const HOTSPOT_INTERFACE = /^(ap\d*|swlan\d*|softap\d*|wlan[1-9]\d*|wifi[1-9]\d*)$/i;
const WIFI_INTERFACE = /^(wlan\d*|wifi\d*|eth\d*|en\d*)$/i;

export function isUsableIpv4(value: string | null | undefined): value is string {
  if (!value) return false;
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  if (parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  return !value.startsWith('127.') && !value.startsWith('169.254.');
}

/**
 * Native Android builds report the real role, so a wlan0 acting as an access
 * point is a hotspot while a wlan0 station is Wi-Fi. The regex fallback keeps
 * older builds and iOS working.
 */
export function effectiveAddressRole(item: LocalAddress): AddressRole {
  if (item.role) return item.role;
  if (HOTSPOT_INTERFACE.test(item.interfaceName)) return 'hotspot';
  if (WIFI_INTERFACE.test(item.interfaceName)) return 'wifi';
  return 'other';
}

export function isHotspotInterfaceName(name: string, role?: AddressRole): boolean {
  if (role) return role === 'hotspot';
  return HOTSPOT_INTERFACE.test(name);
}

/** First three octets of a usable IPv4 address, or null. */
export function ipv4Prefix24(value: string | null | undefined): string | null {
  if (!isUsableIpv4(value)) return null;
  return value.split('.').slice(0, 3).join('.');
}

function roleRank(role: AddressRole): number {
  if (role === 'hotspot') return 0;
  if (role === 'wifi') return 1;
  return 2;
}

/** Usable LAN IPv4 candidates: hotspot first, then Wi-Fi station, then other. */
export function rankLocalAddresses(candidates: readonly LocalAddress[]): LocalAddress[] {
  const usable = candidates
    .filter((item) => isUsableIpv4(item.address))
    .filter((item) => !item.interfaceName || !EXCLUDED_INTERFACE.test(item.interfaceName))
    .map((item, index) => ({
      item,
      index,
      rank: roleRank(effectiveAddressRole(item)),
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);
  const seen = new Set<string>();
  const ranked: LocalAddress[] = [];
  for (const entry of usable) {
    if (seen.has(entry.item.address)) continue;
    seen.add(entry.item.address);
    ranked.push(entry.item);
  }
  return ranked;
}

/** Rank usable LAN IPv4 candidates: hotspot interfaces first, then Wi-Fi. */
export function pickHostAddress(candidates: readonly LocalAddress[]): string | null {
  return rankLocalAddresses(candidates)[0]?.address ?? null;
}

/** All usable LAN IPv4 addresses in preference order, de-duplicated. */
export function uniqueAddresses(candidates: readonly LocalAddress[]): string[] {
  return rankLocalAddresses(candidates).map((item) => item.address);
}

/**
 * True when the host's address sits on this phone's own hotspot subnet. The
 * guest is then the hotspot owner and must not bind its traffic to station
 * Wi-Fi (nor rely on a station Wi-Fi route at all).
 */
export function isHostOnOwnHotspot(
  local: readonly LocalAddress[],
  hostAddresses: readonly string[],
): boolean {
  const hotspotPrefixes = new Set(
    local
      .filter((item) => effectiveAddressRole(item) === 'hotspot')
      .map((item) => ipv4Prefix24(item.address))
      .filter((prefix): prefix is string => prefix !== null),
  );
  if (hotspotPrefixes.size === 0) return false;
  return hostAddresses.some((address) => {
    const prefix = ipv4Prefix24(address);
    return prefix !== null && hotspotPrefixes.has(prefix);
  });
}
