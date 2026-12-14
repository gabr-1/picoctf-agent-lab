import dns from 'node:dns/promises';
import net from 'node:net';
import type { NetworkPolicyMode } from '../../shared/types.js';
import type { AuthorizedTargetRule, NetworkPolicySpec } from '../interfaces/executionRunner.js';

export const PROTECTED_INTERNAL_CIDRS: readonly string[] = [
  '0.0.0.0/8',       // Unspecified / "this network"
  '10.0.0.0/8',      // RFC1918 private
  '100.64.0.0/10',   // Carrier-grade NAT
  '127.0.0.0/8',     // Loopback
  '169.254.0.0/16',  // Link-local & cloud metadata (169.254.169.254)
  '172.16.0.0/12',   // RFC1918 private
  '192.168.0.0/16',  // RFC1918 private
  '::1/128',         // IPv6 loopback
  '::/128',          // IPv6 unspecified
  'fc00::/7',        // IPv6 unique local addresses
  'fe80::/10',       // IPv6 link-local
];

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  '169.254.169.254',
]);

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

function ipv4ToUint32(ip: string): number {
  const octets = ip.split('.').map((part) => Number.parseInt(part, 10));
  return (
    ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0
  );
}

function isIpv4InCidr(ip: string, cidr: string): boolean {
  const [rangeIp, prefixRaw] = cidr.split('/');
  const prefix = Number.parseInt(prefixRaw, 10);
  if (net.isIPv4(rangeIp) === false || !Number.isFinite(prefix)) {
    return false;
  }
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipv4ToUint32(ip) & mask) === (ipv4ToUint32(rangeIp) & mask);
}

export function isRestrictedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  if (net.isIPv4(ip)) {
    return PROTECTED_INTERNAL_CIDRS.some((cidr) => !cidr.includes(':') && isIpv4InCidr(ip, cidr));
  }
  if (net.isIPv6(ip)) {
    // Check IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:169.254.169.254)
    const mappedMatch = ip.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedMatch && net.isIPv4(mappedMatch[1])) {
      return isRestrictedIpAddress(mappedMatch[1]);
    }
    if (ip === '::1' || ip === '::' || ip === '0:0:0:0:0:0:0:1') {
      return true;
    }
    if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) {
      return true;
    }
    return false;
  }
  return false;
}

export function validateCompetitionTarget(rule: AuthorizedTargetRule): AuthorizedTargetRule {
  let host = rule.host.trim().toLowerCase();
  // Strip optional IPv6 brackets
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (!host || host.includes('*') || host.includes('/')) {
    throw new Error(`Invalid competition target host "${rule.host}": wildcards and CIDR ranges are disallowed.`);
  }
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    throw new Error(`Blocked internal/metadata target host "${rule.host}".`);
  }

  if (net.isIP(host) && isRestrictedIpAddress(host)) {
    throw new Error(`Blocked private, loopback, or metadata IP target "${rule.host}".`);
  }

  if (!net.isIP(host) && !/^[a-z0-9.-]{1,253}$/.test(host)) {
    throw new Error(`Invalid hostname "${rule.host}".`);
  }

  if (!Number.isInteger(rule.port) || rule.port < 1 || rule.port > 65535) {
    throw new Error(`Invalid target port "${rule.port}".`);
  }

  if (rule.protocol !== 'tcp' && rule.protocol !== 'udp') {
    throw new Error(`Unsupported target protocol "${String(rule.protocol)}".`);
  }

  return { host, port: rule.port, protocol: rule.protocol };
}

export async function resolveAndValidateCompetitionTarget(
  rule: AuthorizedTargetRule,
  lookupFn: DnsLookupFn = (hostname, opts) => dns.lookup(hostname, opts)
): Promise<{ target: AuthorizedTargetRule; resolvedIps: string[] }> {
  const validated = validateCompetitionTarget(rule);

  if (net.isIP(validated.host)) {
    if (isRestrictedIpAddress(validated.host)) {
      throw new Error(`Blocked private, loopback, or metadata IP target "${validated.host}".`);
    }
    return { target: validated, resolvedIps: [validated.host] };
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookupFn(validated.host, { all: true });
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'DNS resolution failed';
    throw new Error(`DNS resolution failed for competition target "${validated.host}": ${detail}`, {
      cause: err,
    });
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`DNS resolution returned no addresses for "${validated.host}".`);
  }

  const resolvedIps = addresses.map((a) => a.address.trim());
  for (const ip of resolvedIps) {
    if (isRestrictedIpAddress(ip)) {
      throw new Error(
        `[SECURITY] DNS resolution blocked: "${validated.host}" resolved to restricted IP "${ip}".`
      );
    }
  }

  return { target: validated, resolvedIps };
}

export function createOfflineNetworkPolicy(): NetworkPolicySpec {
  return {
    mode: 'offline',
    defaultEgress: 'deny',
    allowedTargets: [],
    blockedCidrs: PROTECTED_INTERNAL_CIDRS,
  };
}

export function createCompetitionNetworkPolicy(
  targets: AuthorizedTargetRule[]
): NetworkPolicySpec {
  if (targets.length === 0) {
    throw new Error(
      'Restricted competition network mode requires at least one explicitly authorized host:port target.'
    );
  }
  const validated = targets.map(validateCompetitionTarget);
  return {
    mode: 'restricted-competition',
    defaultEgress: 'deny',
    allowedTargets: validated,
    blockedCidrs: PROTECTED_INTERNAL_CIDRS,
  };
}

export function parseAuthorizedTargetsEnv(raw: string | undefined): AuthorizedTargetRule[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      // Format: [protocol://]host:port (protocol defaults to tcp)
      let protocol: 'tcp' | 'udp' = 'tcp';
      let rest = entry;
      if (rest.startsWith('udp://')) {
        protocol = 'udp';
        rest = rest.slice(6);
      } else if (rest.startsWith('tcp://')) {
        rest = rest.slice(6);
      }
      const lastColon = rest.lastIndexOf(':');
      if (lastColon <= 0) {
        throw new Error(`Invalid TERMINAL_ALLOWED_TARGETS entry "${entry}". Expected host:port.`);
      }
      const host = rest.slice(0, lastColon);
      const port = Number.parseInt(rest.slice(lastColon + 1), 10);
      return validateCompetitionTarget({ host, port, protocol });
    });
}

export function buildNetworkPolicyFromEnv(): NetworkPolicySpec {
  const modeRaw = (process.env.TERMINAL_NETWORK_MODE ?? 'offline').trim() as NetworkPolicyMode;
  if (modeRaw === 'offline' || !modeRaw) {
    return createOfflineNetworkPolicy();
  }
  if (modeRaw === 'restricted-competition') {
    const enabled = process.env.TERMINAL_COMPETITION_MODE_ENABLED?.trim() === 'true';
    if (!enabled) {
      // Fail closed to offline unless explicitly opted in
      return createOfflineNetworkPolicy();
    }
    const targets = parseAuthorizedTargetsEnv(process.env.TERMINAL_ALLOWED_TARGETS);
    if (targets.length === 0) {
      return createOfflineNetworkPolicy();
    }
    return createCompetitionNetworkPolicy(targets);
  }
  return createOfflineNetworkPolicy();
}
