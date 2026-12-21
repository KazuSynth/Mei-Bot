import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { SecurityError, ValidationError } from '../utils/errors.ts';

export const VideoPlatform = {
  TikTok: 'tiktok',
  Twitter: 'twitter',
  YouTube: 'youtube',
  Instagram: 'instagram',
} as const;

export type VideoPlatform = (typeof VideoPlatform)[keyof typeof VideoPlatform];

const ALLOWED_HOSTS: Record<VideoPlatform, ReadonlySet<string>> = {
  tiktok: new Set([
    'tiktok.com',
    'www.tiktok.com',
    'm.tiktok.com',
    'vm.tiktok.com',
    'vt.tiktok.com',
    'lite.tiktok.com',
  ]),
  twitter: new Set([
    'x.com',
    'www.x.com',
    'mobile.x.com',
    'twitter.com',
    'www.twitter.com',
    'mobile.twitter.com',
    'vxtwitter.com',
    'fxtwitter.com',
    't.co',
  ]),
  youtube: new Set([
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'youtu.be',
    'music.youtube.com',
    'youtube-nocookie.com',
    'www.youtube-nocookie.com',
  ]),
  instagram: new Set([
    'instagram.com',
    'www.instagram.com',
    'm.instagram.com',
    'ddinstagram.com',
    'www.ddinstagram.com',
    'instagramez.com',
    'www.instagramez.com',
    'kkinstagram.com',
    'www.kkinstagram.com',
  ]),
};

export type DnsResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsResolver: DnsResolver = (hostname) => lookup(hostname, { all: true, verbatim: true });

/**
 * Extracts the first HTTP(S) URL from text (e.g. mobile share captions like
 * "Mira este video https://vm.tiktok.com/ZM..."), or returns the first token if none matched.
 */
export function extractUrlFromArgs(rawArgs: string): string {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return '';
  }
  const match = /https?:\/\/[^\s<>'"]+/.exec(trimmed);
  if (match) {
    return match[0].replace(/[),.;!?]+$/, '');
  }
  return trimmed.split(/\s+/)[0]?.trim() ?? '';
}

export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    return isBlockedIpv4(ip);
  }
  if (family === 6) {
    return isBlockedIpv6(ip);
  }
  // Unparseable IP is rejected fail-closed
  return true;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];

  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && parts[2] === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && parts[2] === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // Multicast + reserved + broadcast

  return false;
}

function isBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().split('%')[0] ?? '';

  if (ip === '::' || ip === '::1') return true; // unspecified / loopback

  // IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (isIP(mapped) === 4) {
      return isBlockedIpv4(mapped);
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1] ?? '0', 16);
      const lo = Number.parseInt(hexMatch[2] ?? '0', 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(ipv4);
    }
    return true;
  }

  const firstHextetStr = ip.split(':')[0] ?? '';
  const firstHextet = Number.parseInt(firstHextetStr || '0', 16);

  // fc00::/7 Unique Local Addresses
  if ((firstHextet & 0xfe00) === 0xfc00) return true;
  // fe80::/10 Link-Local
  if ((firstHextet & 0xffc0) === 0xfe80) return true;
  // ff00::/8 Multicast
  if ((firstHextet & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 Documentation
  if (ip.startsWith('2001:db8:')) return true;

  return false;
}

function parseSafeHttpsUrl(rawInput: string): URL {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new ValidationError(
      'Invalid URL length',
      'Por favor envía un enlace válido.',
    );
  }

  if (trimmed.startsWith('-') || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new SecurityError(
      'UNSAFE_URL_CHARS',
      'URL contains whitespace, control characters, or leading dash',
      '⚠️ Ese enlace tiene caracteres no permitidos.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(
      'Malformed URL',
      'No pude reconocer ese enlace. Asegúrate de copiar la URL completa (https://...).',
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new SecurityError(
      'NON_HTTPS_URL',
      `Rejected non-HTTPS scheme: ${parsed.protocol}`,
      '⚠️ Solo acepto enlaces seguros con https://.',
    );
  }

  if (parsed.username || parsed.password) {
    throw new SecurityError(
      'URL_CREDENTIALS',
      'Rejected URL containing embedded credentials',
      '⚠️ No se permiten credenciales dentro del enlace.',
    );
  }

  if (parsed.port && parsed.port !== '443') {
    throw new SecurityError(
      'NON_STANDARD_PORT',
      `Rejected non-standard port: ${parsed.port}`,
      '⚠️ Puerto no permitido en el enlace.',
    );
  }

  if (isIP(parsed.hostname.toLowerCase()) !== 0) {
    throw new SecurityError(
      'RAW_IP_URL',
      `Rejected raw IP host: ${parsed.hostname}`,
      '⚠️ No se permiten direcciones IP directas.',
    );
  }

  return parsed;
}

export function validatePlatformUrlSyntax(rawInput: string, platform: VideoPlatform): URL {
  const parsed = parseSafeHttpsUrl(rawInput);
  const host = parsed.hostname.toLowerCase();

  const allowed = ALLOWED_HOSTS[platform];
  if (!allowed.has(host)) {
    const label =
      platform === VideoPlatform.TikTok
        ? 'TikTok'
        : platform === VideoPlatform.Twitter
          ? 'X / Twitter'
          : platform === VideoPlatform.YouTube
            ? 'YouTube'
            : 'Instagram';
    throw new SecurityError(
      'DISALLOWED_HOST',
      `Host "${host}" is not allowed for ${platform}`,
      `⚠️ Ese enlace no pertenece a un dominio oficial permitido de ${label}.`,
    );
  }

  if (parsed.pathname === '/' || parsed.pathname.length < 2) {
    throw new ValidationError(
      'Missing video path',
      'El enlace debe apuntar a un video o publicación específica.',
    );
  }

  return parsed;
}

async function assertPublicDns(hostname: string, resolver: DnsResolver): Promise<void> {
  let records: Array<{ address: string; family: number }>;
  try {
    records = await resolver(hostname);
  } catch {
    throw new SecurityError(
      'DNS_RESOLUTION_FAILED',
      `Could not resolve host ${hostname}`,
      '⚠️ No pude resolver el dominio del enlace. Intenta de nuevo en un momento.',
    );
  }

  if (records.length === 0) {
    throw new SecurityError(
      'DNS_EMPTY',
      `No DNS records for ${hostname}`,
      '⚠️ El dominio no devolvió direcciones válidas.',
    );
  }

  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new SecurityError(
        'SSRF_PRIVATE_IP',
        `Blocked private/reserved IP ${record.address} for ${hostname}`,
        '⚠️ Enlace bloqueado por protección anti-SSRF.',
      );
    }
  }
}

export async function validatePlatformUrl(
  rawInput: string,
  platform: VideoPlatform,
  resolver: DnsResolver = defaultDnsResolver,
): Promise<string> {
  const parsed = validatePlatformUrlSyntax(rawInput, platform);
  await assertPublicDns(parsed.hostname, resolver);
  parsed.hash = '';
  return parsed.toString();
}

/**
 * Validates any resolved CDN/download URL returned by a trusted extractor API (TikWM / FxTwitter)
 * before fetching bytes, enforcing HTTPS + non-private DNS (anti-SSRF).
 */
export async function validatePublicHttpsMediaUrl(
  rawUrl: string,
  resolver: DnsResolver = defaultDnsResolver,
): Promise<string> {
  const parsed = parseSafeHttpsUrl(rawUrl);
  await assertPublicDns(parsed.hostname, resolver);
  parsed.hash = '';
  return parsed.toString();
}

/**
 * Validates that a URL uses HTTPS on an exact allowlisted hostname and resolves strictly
 * to public IP addresses (anti-SSRF, e.g. `cdn.myanimelist.net` and `api.jikan.moe`).
 */
export async function validateAllowedHostHttpsUrl(
  rawUrl: string,
  allowedHosts: ReadonlySet<string>,
  resolver: DnsResolver = defaultDnsResolver,
): Promise<string> {
  const parsed = parseSafeHttpsUrl(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(host)) {
    throw new SecurityError(
      'DISALLOWED_HOST',
      `Host "${host}" is not in allowed host list`,
      '⚠️ Dominio bloqueado por seguridad anti-SSRF.',
    );
  }
  await assertPublicDns(host, resolver);
  parsed.hash = '';
  return parsed.toString();
}
