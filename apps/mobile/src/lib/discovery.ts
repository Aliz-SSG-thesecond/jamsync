import Zeroconf, { type Service } from 'react-native-zeroconf';

import { sessionDescriptorSchema } from '@jamsync/core';

import { isUsableIpv4, getLocalIpv4AddressesAsync } from './localIp';
import { JAMSYNC_BASE_PORT, JAMSYNC_PORTS } from './server/ports';

export const JAMSYNC_SERVICE_TYPE = 'jamsync';
export const JAMSYNC_SERVICE_PROTOCOL = 'tcp';
export const JAMSYNC_SERVICE_DOMAIN = 'local.';

const SUBNET_PROBE_DELAY_MS = 5_000;
const SUBNET_PROBE_TIMEOUT_MS = 350;
const SUBNET_PROBE_CONCURRENCY = 24;
const SESSION_FETCH_TIMEOUT_MS = 1_500;

export interface DiscoveredHost {
  id: string;
  serviceName: string;
  hostName: string;
  /** Best first guess for connecting. */
  host: string;
  /** Every IPv4 address the resolver returned, in preference order. */
  addresses: string[];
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

interface PublishedSession {
  /** Unpublishes using the name the OS actually registered. */
  stop: () => Promise<void>;
}

async function publishOnce(input: PublishInput): Promise<PublishedSession> {
  const zeroconf = new Zeroconf();
  const requestedName = `JamSync ${input.sessionId.slice(0, 6).toUpperCase()}`;
  let registeredName = requestedName;
  const txt: Record<string, string> = {
    v: '1',
    sid: input.sessionId,
    name: input.hostName,
    token: input.token ?? '',
    track: input.trackTitle ?? '',
  };
  try {
    const published = await zeroconf.publishService({
      type: JAMSYNC_SERVICE_TYPE,
      protocol: JAMSYNC_SERVICE_PROTOCOL,
      domain: JAMSYNC_SERVICE_DOMAIN,
      name: requestedName,
      port: input.port,
      txt,
    });
    // The OS may rename a colliding service (for example "Name (2)").
    // Unpublishing the requested name would leave the real record stale.
    const actualName = (published as { name?: unknown } | null | undefined)?.name;
    if (typeof actualName === 'string' && actualName.length > 0) {
      registeredName = actualName;
    }
  } catch {
    // Multicast is often blocked on guest Wi-Fi. Keep the server up; QR joins.
  }

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try {
      await zeroconf.unpublishService(registeredName);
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
  return { stop };
}

/**
 * Advertise this phone as a JamSync host via mDNS/Bonjour.
 * Returns a stop function. Failures are non-fatal: the QR code always works.
 */
export async function publishSession(input: PublishInput): Promise<() => Promise<void>> {
  return (await publishOnce(input)).stop;
}

export interface SessionAdvertiser {
  /** Replace the current advertisement. Serialized publish/unpublish calls. */
  advertise: (input: PublishInput) => Promise<void>;
  /** Unpublish the latest service and clean up. */
  stop: () => Promise<void>;
}

/**
 * Serializes mDNS publish/unpublish. Rapid track changes and session teardown
 * must not race each other, or an old service name can remain advertised.
 */
export function createSessionAdvertiser(): SessionAdvertiser {
  let chain: Promise<void> = Promise.resolve();
  let currentStop: (() => Promise<void>) | null = null;

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const result = chain.then(task, task);
    chain = result.catch(() => undefined);
    return result;
  };

  const unpublishCurrent = async () => {
    const stop = currentStop;
    currentStop = null;
    if (stop) await stop();
  };

  return {
    advertise: (input) =>
      enqueue(async () => {
        await unpublishCurrent();
        const published = await publishOnce(input);
        currentStop = published.stop;
      }),
    stop: () =>
      enqueue(async () => {
        await unpublishCurrent();
      }),
  };
}

function isPrivateIpv4(value: string): boolean {
  if (value.startsWith('10.') || value.startsWith('192.168.')) return true;
  const match = /^172\.(\d{1,3})\./.exec(value);
  if (!match) return false;
  const second = Number(match[1]);
  return second >= 16 && second <= 31;
}

/**
 * Android's embedded mDNS resolver reports one resolved event per A record and
 * can include addresses from every active interface (Wi-Fi, hotspot and even
 * cellular). Keep every usable candidate so joining can try them all instead
 * of trusting whichever address arrived first.
 */
function ipv4Candidates(service: Service): string[] {
  const raw: string[] = [...(service.ipv4 ?? []), ...(service.addresses ?? [])];
  if (service.host) raw.push(service.host);
  const unique: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    const candidate = value.trim();
    if (!isUsableIpv4(candidate) || unique.includes(candidate)) continue;
    unique.push(candidate);
  }
  return [
    ...unique.filter(isPrivateIpv4),
    ...unique.filter((address) => !isPrivateIpv4(address)),
  ];
}

function mergeAddresses(primary: readonly string[], previous: readonly string[]): string[] {
  const merged: string[] = [];
  for (const address of [...primary, ...previous]) {
    if (address && !merged.includes(address)) merged.push(address);
  }
  return merged;
}

function serviceToHost(service: Service): DiscoveredHost | null {
  const sid = service.txt?.sid;
  if (!sid) return null;
  const addresses = ipv4Candidates(service);
  const address = addresses[0];
  if (!address || !service.port) return null;
  return {
    id: sid,
    serviceName: service.name,
    hostName: service.txt?.name || service.name,
    host: address,
    addresses,
    port: service.port,
    sessionId: sid,
    token: service.txt?.token || undefined,
    trackTitle: service.txt?.track || undefined,
    lastSeenAt: Date.now(),
  };
}

type JsonFetchOutcome =
  | { ok: true; value: unknown }
  | { ok: false; timedOut: boolean };

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
  controllers: Set<AbortController>,
): Promise<JsonFetchOutcome> {
  const controller = new AbortController();
  controllers.add(controller);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return { ok: false, timedOut: false };
    return { ok: true, value: (await response.json()) as unknown };
  } catch {
    return { ok: false, timedOut: controller.signal.aborted };
  } finally {
    clearTimeout(timer);
    controllers.delete(controller);
  }
}

interface HostProbe {
  host: DiscoveredHost | null;
  timedOut: boolean;
}

async function probeHostAtPort(
  ip: string,
  port: number,
  controllers: Set<AbortController>,
): Promise<HostProbe> {
  const baseUrl = `http://${ip}:${port}`;
  const health = await fetchJsonWithTimeout(
    `${baseUrl}/health`,
    SUBNET_PROBE_TIMEOUT_MS,
    controllers,
  );
  if (!health.ok) return { host: null, timedOut: health.timedOut };
  if (!health.value || typeof health.value !== 'object') {
    return { host: null, timedOut: false };
  }
  const marker = health.value as { ok?: unknown; app?: unknown };
  if (marker.ok !== true || marker.app !== 'jamsync') {
    return { host: null, timedOut: false };
  }

  const descriptor = await fetchJsonWithTimeout(
    `${baseUrl}/session`,
    SESSION_FETCH_TIMEOUT_MS,
    controllers,
  );
  if (!descriptor.ok) return { host: null, timedOut: descriptor.timedOut };
  const parsed = sessionDescriptorSchema.safeParse(descriptor.value);
  if (!parsed.success) return { host: null, timedOut: false };
  const summary = parsed.data;
  return {
    host: {
      id: summary.id,
      serviceName: `subnet:${ip}:${summary.port}`,
      hostName: summary.hostName,
      host: ip,
      addresses: [ip],
      port: summary.port,
      sessionId: summary.id,
      token: summary.token || undefined,
      trackTitle: summary.track?.title || undefined,
      lastSeenAt: Date.now(),
    },
    timedOut: false,
  };
}

async function probeHost(
  ip: string,
  controllers: Set<AbortController>,
): Promise<DiscoveredHost | null> {
  const base = await probeHostAtPort(ip, JAMSYNC_BASE_PORT, controllers);
  if (base.host) return base.host;
  // A timeout on the default port usually means there is no device at this
  // address. Skipping the fallbacks there keeps a full /24 sweep fast; a live
  // host whose default port is closed refuses the connection immediately.
  if (base.timedOut) return null;

  const fallbackPorts = JAMSYNC_PORTS.filter((port) => port !== JAMSYNC_BASE_PORT);
  const attempts = await Promise.all(
    fallbackPorts.map((port) => probeHostAtPort(ip, port, controllers)),
  );
  return attempts.find((attempt) => attempt.host)?.host ?? null;
}

function hostsInLocalSubnets(addresses: string[]): string[] {
  const own = new Set(addresses);
  const prefixes = new Set<string>();
  for (const address of addresses) {
    const parts = address.split('.');
    if (parts.length !== 4) continue;
    prefixes.add(parts.slice(0, 3).join('.'));
  }
  const hosts: string[] = [];
  for (const prefix of prefixes) {
    for (let octet = 1; octet <= 254; octet += 1) {
      const ip = `${prefix}.${octet}`;
      if (!own.has(ip)) hosts.push(ip);
    }
  }
  return hosts;
}

async function probeLocalSubnet(
  controllers: Set<AbortController>,
  isCancelled: () => boolean,
): Promise<DiscoveredHost[]> {
  const addresses = await getLocalIpv4AddressesAsync();
  if (addresses.length === 0) return [];
  const targets = hostsInLocalSubnets(addresses);
  if (targets.length === 0) return [];
  const found = new Map<string, DiscoveredHost>();
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(SUBNET_PROBE_CONCURRENCY, targets.length) },
    async () => {
      while (!isCancelled()) {
        const index = cursor;
        cursor += 1;
        const ip = targets[index];
        if (!ip) return;
        const host = await probeHost(ip, controllers);
        if (host && !isCancelled()) found.set(host.id, host);
      }
    },
  );
  await Promise.all(workers);
  return [...found.values()];
}

export interface DiscoveryHandle {
  stop: () => void;
}

/**
 * Listen for nearby JamSync hosts. The callback fires whenever the list
 * changes (host found, resolved, or removed).
 *
 * If mDNS fails (common on guest Wi-Fi or client-isolated networks), a
 * one-shot HTTP probe of this phone's local /24 runs after ~5 seconds,
 * trying every port a host may bind (including the fallback range).
 */
export function discoverSessions(
  onChange: (hosts: DiscoveredHost[]) => void,
  onError?: (message: string) => void,
): DiscoveryHandle {
  const zeroconf = new Zeroconf();
  const hosts = new Map<string, DiscoveredHost>();
  const controllers = new Set<AbortController>();
  let stopped = false;

  const emit = () => {
    if (stopped) return;
    onChange(
      [...hosts.values()].sort((a, b) => a.hostName.localeCompare(b.hostName)),
    );
  };

  zeroconf.on('resolved', (service) => {
    const host = serviceToHost(service);
    if (!host) return;
    const previous = hosts.get(host.id);
    const addresses = mergeAddresses(host.addresses, previous?.addresses ?? []);
    hosts.set(host.id, {
      ...previous,
      ...host,
      host: addresses[0] ?? host.host,
      addresses,
    });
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

  const fallbackTimer = setTimeout(() => {
    if (stopped) return;
    void probeLocalSubnet(controllers, () => stopped)
      .then((found) => {
        if (stopped || found.length === 0) return;
        for (const host of found) {
          const previous = hosts.get(host.id);
          hosts.set(host.id, { ...previous, ...host });
        }
        emit();
      })
      .catch(() => undefined);
  }, SUBNET_PROBE_DELAY_MS);

  return {
    stop: () => {
      stopped = true;
      clearTimeout(fallbackTimer);
      for (const controller of controllers) {
        try {
          controller.abort();
        } catch {
          // Ignore.
        }
      }
      controllers.clear();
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
