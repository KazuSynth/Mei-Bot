import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractUrlFromArgs,
  isBlockedIp,
  validatePlatformUrl,
  VideoPlatform,
  type DnsResolver,
} from '../src/security/url-validator.ts';
import { buildYtDlpArgs } from '../src/services/video-downloader.ts';

const publicDns: DnsResolver = async () => [{ address: '93.184.216.34', family: 4 }];

describe('Anti-SSRF URL Validator & yt-dlp hardening', () => {
  it('accepts valid official TikTok and X/Twitter HTTPS URLs with public DNS', async () => {
    const tk = await validatePlatformUrl(
      'https://www.tiktok.com/@pokemon/video/1234567890#frag',
      VideoPlatform.TikTok,
      publicDns,
    );
    assert.equal(tk, 'https://www.tiktok.com/@pokemon/video/1234567890');

    const x = await validatePlatformUrl(
      'https://x.com/Pokemon/status/9876543210',
      VideoPlatform.Twitter,
      publicDns,
    );
    assert.equal(x, 'https://x.com/Pokemon/status/9876543210');

    const yt = await validatePlatformUrl(
      'https://youtu.be/jNQXAC9IVRw',
      VideoPlatform.YouTube,
      publicDns,
    );
    assert.equal(yt, 'https://youtu.be/jNQXAC9IVRw');

    const ytShort = await validatePlatformUrl(
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      VideoPlatform.YouTube,
      publicDns,
    );
    assert.equal(ytShort, 'https://www.youtube.com/shorts/dQw4w9WgXcQ');

    const igReel = await validatePlatformUrl(
      'https://www.instagram.com/reel/C8x123AbCdE/',
      VideoPlatform.Instagram,
      publicDns,
    );
    assert.equal(igReel, 'https://www.instagram.com/reel/C8x123AbCdE/');

    const igMirror = await validatePlatformUrl(
      'https://ddinstagram.com/p/C8x123AbCdE/',
      VideoPlatform.Instagram,
      publicDns,
    );
    assert.equal(igMirror, 'https://ddinstagram.com/p/C8x123AbCdE/');
  });

  it('blocks non-HTTPS schemes, credentials, ports, raw IPs, spoofed hosts, and CLI flags', async () => {
    const maliciousCases: Array<[string, VideoPlatform]> = [
      ['http://www.tiktok.com/@a/video/1', VideoPlatform.TikTok],
      ['file:///etc/passwd', VideoPlatform.TikTok],
      ['https://user:pass@x.com/a/status/1', VideoPlatform.Twitter],
      ['https://x.com:8443/a/status/1', VideoPlatform.Twitter],
      ['https://127.0.0.1/video/1', VideoPlatform.TikTok],
      ['https://tiktok.com.evil.example/video/1', VideoPlatform.TikTok],
      ['https://instagram.com.evil.example/reel/1', VideoPlatform.Instagram],
      ['https://x.com/user/status/1', VideoPlatform.TikTok], // wrong platform
      ['--exec=id', VideoPlatform.TikTok],
      ['https://x.com/a/status/1\n--exec=whoami', VideoPlatform.Twitter],
    ];

    for (const [input, platform] of maliciousCases) {
      await assert.rejects(() => validatePlatformUrl(input, platform, publicDns), `Should reject ${input}`);
    }
  });

  it('blocks DNS responses resolving to private, loopback, link-local, or IPv6-mapped local IPs', async () => {
    const blockedIps = [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.5.10',
      '192.168.1.50',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
    ];

    for (const ip of blockedIps) {
      assert.equal(isBlockedIp(ip), true, `Expected ${ip} to be blocked`);
      const evilDns: DnsResolver = async () => [{ address: ip, family: ip.includes(':') ? 6 : 4 }];
      await assert.rejects(() =>
        validatePlatformUrl('https://x.com/user/status/123', VideoPlatform.Twitter, evilDns),
      );
    }

    assert.equal(isBlockedIp('93.184.216.34'), false);
    assert.equal(isBlockedIp('2606:2800:220:1:248:1893:25c8:1946'), false);
  });

  it('extracts URLs from mobile share captions and builds valid yt-dlp args without --proto', () => {
    assert.equal(
      extractUrlFromArgs('Mira este TikTok! https://vm.tiktok.com/ZM12345/'),
      'https://vm.tiktok.com/ZM12345/',
    );
    const url = 'https://www.tiktok.com/@user/video/12345';
    const args = buildYtDlpArgs('/tmp/session/video.%(ext)s', 35 * 1024 * 1024, url, VideoPlatform.TikTok);
    const igArgs = buildYtDlpArgs(
      '/tmp/session/video.%(ext)s',
      35 * 1024 * 1024,
      'https://www.instagram.com/reel/ABC123/',
      VideoPlatform.Instagram,
    );
    assert.equal(igArgs.includes('instagram,instagram:story,instagram:user'), true);
    assert.equal(args.includes('--proto'), false);
    assert.equal(args.includes('--max-downloads'), false);
    assert.equal(args.includes('--playlist-items'), true);
    assert.equal(args.includes('--match-filter'), true);
    assert.equal(args.includes('--no-exec'), true);
    assert.equal(args.includes('--no-playlist'), true);
    assert.equal(args.includes('--use-extractors'), true);
    assert.equal(args[args.length - 2], '--');
    assert.equal(args[args.length - 1], url);

    const ytArgs = buildYtDlpArgs(
      '/tmp/session/video.%(ext)s',
      35 * 1024 * 1024,
      'https://youtu.be/jNQXAC9IVRw',
      VideoPlatform.YouTube,
    );
    assert.equal(ytArgs.includes('--js-runtimes'), true);
    assert.equal(ytArgs.includes('youtube,youtube:shorts'), true);
  });
});
