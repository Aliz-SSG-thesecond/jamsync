import Zeroconf, { type Service } from 'react-native-zeroconf';

export const JAMSYNC_SERVICE_TYPE = 'jamsync';
export const JAMSYNC_SERVICE_PROTOCOL = 'tcp';
export const JAMSYNC_SERVICE_DOMAIN = 'local.';

export interface DiscoveredHost {
  id: string;
  serviceName: string;
  hostName: string;
  host: string;
  port: number;
  sessionId: string;
  token?: string;
  trackTitle?: string;
  lastSeenAt: number;
}

interface PublishInput {
  sessionId: string;
  hostName: string;
  token?: string;
  trackTitle?: string;
  port: number;
}

/**
 * Advertise this phone as a JamSync host via mDNS/Bonjour.
 * Returns a stop function. Failures are non-fatal: the QR code always works.
 */
export async function publishSession(input: PublishInput): Promise<() => void> {
  const zeroconf = new Zeroconf();
  const serviceName = `JamSync ${input.sessionId.slice(0, 6).toUpperCase()}`;
  const txt: Record<string, string> = {
    v: '1',
    sid: input.sessionId,
    name: input.hostName,
    token: input.token ?? '',
    track: input.trackTitle ?? '',
  };
  try {
    await zeroconf.publishService({
      type: JAMSYNC_SERVICE_TYPE,
      protocol: JAMSYNC_SERVICE_PROTOCOL,
      domain: JAMSYNC_SERVICE_DOMAIN,
      name: serviceName,
      port: input.port,
      txt,
    });
  } catch {
    // Multicast is often blocked on guest Wi-Fi. Keep the server up; QR joins.
  }
  return () => {
    try {
      zeroconf.unpublishService(serviceName);
    } catch {
      // Ignore unpublish races.
    }
    try {
      zeroconf.stop();
    } catch {
      // Ignore stop races.
    }
    try {
      zeroconf.removeDeviceListeners();
    } catch {
      // Ignore.
    }
  };
}

function isIpv4(value: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(value);
}

function serviceToHost(service: Service): DiscoveredHost | null {
  const sid = service.txt?.sid;
  if (!sid) return null;
  const address =
    service.ipv4.find(isIpv4) ??
    service.addresses.find(isIpv4) ??
    (isIpv4(service.host) ? service.host : null);
  if (!address || !service.port) return null;
  return {
    id: sid,
    serviceName: service.name,
    hostName: service.txt?.name || service.name,
    host: address,
    port: service.port,
    sessionId: sid,
    token: service.txt?.token || undefined,
    trackTitle: service.txt?.track || undefined,
    lastSeenAt: Date.now(),
  };
}

export interface DiscoveryHandle {
  stop: () => void;
}

/**
 * Listen for nearby JamSync hosts. The callback fires whenever the list
 * changes (host found, resolved, or removed).
 */
export function discoverSessions(
  onChange: (hosts: DiscoveredHost[]) => void,
  onError?: (message: string) => void,
): DiscoveryHandle {
  const zeroconf = new Zeroconf();
  const hosts = new Map<string, DiscoveredHost>();

  const emit = () => {
    onChange(
      [...hosts.values()].sort((a, b) => a.hostName.localeCompare(b.hostName)),
    );
  };

  zeroconf.on('resolved', (service) => {
    const host = serviceToHost(service);
    if (!host) return;
    const previous = hosts.get(host.id);
    hosts.set(host.id, { ...previous, ...host });
    emit();
  });

  zeroconf.on('remove', (name) => {
    let changed = false;
    for (const [id, host] of hosts) {
      if (host.serviceName === name) {
        hosts.delete(id);
        changed = true;
      }
    }
    if (changed) emit();
  });

  zeroconf.on('error', (error) => {
    onError?.(error?.message ?? 'Discovery failed');
  });

  try {
    zeroconf.scan({
      type: JAMSYNC_SERVICE_TYPE,
      protocol: JAMSYNC_SERVICE_PROTOCOL,
      domain: JAMSYNC_SERVICE_DOMAIN,
      resolveTimeout: 4,
    });
  } catch (error) {
    onError?.(error instanceof Error ? error.message : 'Discovery unavailable');
  }

  return {
    stop: () => {
      try {
        zeroconf.stop();
      } catch {
        // Ignore.
      }
      try {
        zeroconf.removeDeviceListeners();
      } catch {
        // Ignore.
      }
    },
  };
}
