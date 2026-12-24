import { describe, expect, it } from 'vitest';

import {
  ipv4Prefix24,
  isHostOnOwnHotspot,
  isHotspotInterfaceName,
  pickHostAddress,
  uniqueAddresses,
  type LocalAddress,
} from '../src/lib/addressSelection';

describe('pickHostAddress', () => {
  it('prefers a native hotspot role over Wi-Fi and other interfaces', () => {
    const addresses: LocalAddress[] = [
      { interfaceName: 'wlan0', address: '192.168.1.5', role: 'wifi' },
      { interfaceName: 'swlan0', address: '192.168.43.1', role: 'hotspot' },
      { interfaceName: 'eth0', address: '10.0.0.9', role: 'other' },
    ];
    expect(pickHostAddress(addresses)).toBe('192.168.43.1');
    expect(uniqueAddresses(addresses)).toEqual([
      '192.168.43.1',
      '192.168.1.5',
      '10.0.0.9',
    ]);
  });

  it('treats wlan0 reported as an access point as a hotspot', () => {
    const addresses: LocalAddress[] = [
      { interfaceName: 'wlan0', address: '192.168.43.1', role: 'hotspot' },
    ];
    expect(pickHostAddress(addresses)).toBe('192.168.43.1');
  });

  it('prefers hotspot over a cellular name that leaked into candidates', () => {
    const addresses: LocalAddress[] = [
      { interfaceName: 'v4-rmnet_data0', address: '10.188.245.112', role: 'other' },
      { interfaceName: 'pdp0', address: '10.8.0.4', role: 'other' },
      { interfaceName: 'wlan0', address: '192.168.43.1', role: 'hotspot' },
    ];
    expect(uniqueAddresses(addresses)).toEqual(['192.168.43.1']);
  });

  it('prefers Wi-Fi over non-Wi-Fi LAN interfaces', () => {
    const addresses: LocalAddress[] = [
      { interfaceName: 'eth0', address: '10.0.0.9', role: 'other' },
      { interfaceName: 'wlan0', address: '192.168.1.5', role: 'wifi' },
    ];
    expect(pickHostAddress(addresses)).toBe('192.168.1.5');
  });

  it('falls back to interface-name heuristics when role is absent', () => {
    const addresses: LocalAddress[] = [
      { interfaceName: 'wlan0', address: '192.168.1.5' },
      { interfaceName: 'ap0', address: '192.168.43.1' },
    ];
    expect(pickHostAddress(addresses)).toBe('192.168.43.1');
  });

  it('returns null when only cellular/excluded interfaces exist', () => {
    const addresses: LocalAddress[] = [
      { interfaceName: 'rmnet_data0', address: '10.188.245.112', role: 'other' },
      { interfaceName: 'ccmni0', address: '10.0.0.2', role: 'other' },
      { interfaceName: 'dummy0', address: '192.168.0.2', role: 'other' },
    ];
    expect(pickHostAddress(addresses)).toBeNull();
  });

  it('ignores unusable IPv4 addresses', () => {
    const addresses: LocalAddress[] = [
      { interfaceName: 'wlan0', address: '169.254.1.2', role: 'hotspot' },
      { interfaceName: 'wlan1', address: '127.0.0.1', role: 'hotspot' },
      { interfaceName: 'wlan2', address: 'fe80::1', role: 'wifi' },
      { interfaceName: 'wlan3', address: '192.168.43.1', role: 'wifi' },
    ];
    expect(pickHostAddress(addresses)).toBe('192.168.43.1');
  });
});

describe('hotspot detection', () => {
  it('uses the native role when present', () => {
    expect(isHotspotInterfaceName('wlan0', 'hotspot')).toBe(true);
    expect(isHotspotInterfaceName('wlan0', 'wifi')).toBe(false);
    expect(isHotspotInterfaceName('ap0', 'wifi')).toBe(false);
  });

  it('uses interface names when no role is provided', () => {
    expect(isHotspotInterfaceName('ap0')).toBe(true);
    expect(isHotspotInterfaceName('swlan0')).toBe(true);
    expect(isHotspotInterfaceName('softap0')).toBe(true);
    expect(isHotspotInterfaceName('wlan1')).toBe(true);
    expect(isHotspotInterfaceName('wlan0')).toBe(false);
  });

  it('extracts the /24 prefix', () => {
    expect(ipv4Prefix24('192.168.43.1')).toBe('192.168.43');
    expect(ipv4Prefix24('not-an-ip')).toBeNull();
  });
});

describe('isHostOnOwnHotspot', () => {
  const guestHotspotOwner: LocalAddress[] = [
    { interfaceName: 'wlan0', address: '192.168.43.1', role: 'hotspot' },
  ];

  it('detects a host connected to this phone hotspot', () => {
    expect(isHostOnOwnHotspot(guestHotspotOwner, ['192.168.43.27'])).toBe(true);
    expect(isHostOnOwnHotspot(guestHotspotOwner, ['10.188.245.112'])).toBe(false);
  });

  it('does not treat a Wi-Fi station interface as our hotspot', () => {
    const station: LocalAddress[] = [
      { interfaceName: 'wlan0', address: '192.168.1.5', role: 'wifi' },
    ];
    expect(isHostOnOwnHotspot(station, ['192.168.1.8'])).toBe(false);
  });

  it('detects a wlan0 access point via the native role', () => {
    const wlan0Hotspot: LocalAddress[] = [
      { interfaceName: 'wlan0', address: '192.168.43.1', role: 'hotspot' },
      { interfaceName: 'wlan1', address: '192.168.1.5', role: 'wifi' },
    ];
    expect(isHostOnOwnHotspot(wlan0Hotspot, ['192.168.43.27'])).toBe(true);
  });
});
