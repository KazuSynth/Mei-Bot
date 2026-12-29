import { rmSync } from 'node:fs';
import closeWithGrace from 'close-with-grace';
import { MessageRouter } from './bot/message-router.ts';
import { WhatsAppBotClient } from './bot/whatsapp-client.ts';
import { inspectBinaries, loadConfig, type AppConfig } from './config/config.ts';
import { BotDatabase } from './db/database.ts';
import { AuthService } from './security/auth-service.ts';
import { TempSandbox } from './security/temp-sandbox.ts';
import {
  hashSecret,
  loadEncryptedVault,
  loadLocalConfig,
  localConfigExists,
  saveLocalConfig,
  vaultExists,
  type VaultPayload,
} from './security/vault.ts';
import { AutomationService } from './services/automation-service.ts';
import { GachaService } from './services/gacha-service.ts';
import { GeminiChatService } from './services/gemini-service.ts';
import { createGeminiWebBridgeAdapter } from './services/gemini-web-adapter.ts';
import { MeiAutonomousPlayer } from './services/mei-autonomous-player.ts';
import { StickerService } from './services/sticker-service.ts';
import { VideoDownloaderService } from './services/video-downloader.ts';
import { Semaphore } from './utils/concurrency.ts';
import { createLogger } from './utils/logger.ts';
import { promptLine, promptSecret } from './utils/prompt-cli.ts';

async function bootstrapConfig(config: AppConfig): Promise<VaultPayload> {
  if (localConfigExists(config.localConfigPath)) {
    return loadLocalConfig(config.localConfigPath);
  }

  if (vaultExists(config.vaultPath)) {
    console.log('\n✨ Migración única: quitando contraseña de arranque de Mei-Bot.');
    const oldPassword = await promptSecret('   Clave anterior (ENTER para omitir): ');
    if (oldPassword) {
      try {
        const migrated = loadEncryptedVault(config.vaultPath, oldPassword);
        const rawAdmin = (
          await promptLine('   Número de WhatsApp admin para `.admin` (sin "+", ENTER para omitir): ')
        ).replace(/[^\d]/g, '');
        const adminNumbers =
          rawAdmin.length >= 8 && rawAdmin.length <= 15
            ? [...new Set([...(migrated.adminNumbers ?? []), rawAdmin])]
            : migrated.adminNumbers ?? [];

        const updated: VaultPayload = {
          whatsappPairingPhone: migrated.whatsappPairingPhone,
          adminNumbers,
          chatPasswordHash: migrated.chatPasswordHash,
          createdAt: migrated.createdAt,
          updatedAt: new Date().toISOString(),
        };
        saveLocalConfig(config.localConfigPath, updated);
        rmSync(config.vaultPath, { force: true });
        return updated;
      } catch {
        console.warn('⚠️ Clave incorrecta; pasando a configuración inicial.\n');
      }
    }
  }

  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║           ✨ Configuración inicial de Mei-Bot ✨             ║');
  console.log('║     Gemini Web Persistente · Sin contraseña de arranque      ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  console.log('1) Número de WhatsApp administrador principal (para `.admin`, `.ls`, `.iaoff`, `.iaon`):');
  console.log('   Escribe tu número principal con código de país sin "+" (ej. 5491122334455).');
  const rawAdmin = (await promptLine('   Número admin (ENTER para omitir): ')).replace(/[^\d]/g, '');
  const adminNumbers = rawAdmin.length >= 8 && rawAdmin.length <= 15 ? [rawAdmin] : [];

  console.log('\n2) Clave opcional de chat privado para `.start` (además del OTP en terminal):');
  const optionalChatPass = (await promptSecret('   Clave opcional para DM (ENTER para omitir): ')).trim();
  const chatPasswordHash = optionalChatPass.length >= 6 ? hashSecret(optionalChatPass) : undefined;

  console.log('\n3) Vinculación de WhatsApp (cuenta secundaria):');
  console.log('   Escribe el número del bot (sin "+") para Pairing Code, o ENTER para código QR.');
  const rawPhone = (await promptLine('   Número para Pairing Code (ENTER para QR): ')).replace(/[^\d]/g, '');
  const whatsappPairingPhone = rawPhone.length >= 8 && rawPhone.length <= 15 ? rawPhone : undefined;

  const nowIso = new Date().toISOString();
  const payload: VaultPayload = {
    whatsappPairingPhone,
    adminNumbers,
    chatPasswordHash,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  saveLocalConfig(config.localConfigPath, payload);
  if (vaultExists(config.vaultPath)) {
    rmSync(config.vaultPath, { force: true });
  }
  console.log('\n✅ Configuración guardada en runtime/data/config.json (chmod 0600).\n');
  return payload;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const startedAt = Date.now();

  const binaries = await inspectBinaries(config.bins);
  if (!binaries.ffmpeg.available) {
    console.warn('⚠️ FFmpeg no detectado: los comandos .s y .sa requieren ffmpeg instalado.');
  }
  if (!binaries.ytDlp.available) {
    console.warn('⚠️ yt-dlp no detectado: .yt, .ig y el respaldo de .tk/.x requieren yt-dlp instalado.');
  }

  const savedConfig = await bootstrapConfig(config);

  const webAdapter = createGeminiWebBridgeAdapter(config.geminiWebUrl, config.geminiWebToken);
  const webHealth = await webAdapter.checkHealth();
  if (webHealth.reachable && webHealth.ready) {
    console.log(`🌐 Gemini Web (Puente Python) conectado y listo en ${config.geminiWebUrl}`);
  } else if (webHealth.reachable) {
    console.warn(
      `⚠️ Puente Gemini Web en ${config.geminiWebUrl} responde pero no está listo: ${webHealth.error ?? 'revisa tus cookies en .env'}`,
    );
  } else {
    console.warn(
      `⚠️ Puente Gemini Web no detectado en ${config.geminiWebUrl}. Asegúrate de tener GEMINI_COOKIE_1PSID en .env y arrancar con start-arch-sandbox.sh / start-termux.sh.`,
    );
  }

  const sandbox = new TempSandbox(config.tmpDir);
  const swept = sandbox.sweepOrphans();
  if (swept > 0) {
    logger.info({ swept }, 'Cleaned orphaned temporary directories on startup');
  }

  const db = new BotDatabase(config.dbPath);
  const pruned = db.pruneExpiredMessages();
  if (pruned > 0) {
    logger.info({ pruned }, 'Pruned expired chat messages per retention TTL');
  }

  const mediaSemaphore = new Semaphore(config.maxConcurrency);

  const authService = new AuthService({
    db,
    chatPasswordHash: savedConfig.chatPasswordHash,
    initialAdminNumbers: [...savedConfig.adminNumbers, ...config.envAdminNumbers],
    onOtpGenerated: (chatId, otp, expiresInSeconds) => {
      console.log('\n╔══════════════════════════════════════════════════════════╗');
      console.log(`║  🔐 Solicitud de .start recibida                         ║`);
      console.log(`║  Chat: ${chatId.slice(0, 48).padEnd(48, ' ')}  ║`);
      console.log(`║  Código OTP (1 uso, vence en ${String(expiresInSeconds).padStart(3, ' ')}s):  ${otp}              ║`);
      console.log(`║  Envía en WhatsApp:  .start ${otp}                       ║`);
      console.log('╚══════════════════════════════════════════════════════════╝\n');
    },
  });

  const geminiService = new GeminiChatService({
    db,
    webClient: webAdapter,
    logger,
  });

  const stickerService = new StickerService({
    ffmpegBin: config.bins.ffmpeg,
    ffprobeBin: config.bins.ffprobe,
    sandbox,
    semaphore: mediaSemaphore,
    logger,
  });

  const videoDownloader = new VideoDownloaderService({
    ytDlpBin: config.bins.ytDlp,
    ffmpegBin: config.bins.ffmpeg,
    ffprobeBin: config.bins.ffprobe,
    maxVideoBytes: config.maxVideoBytes,
    sandbox,
    semaphore: mediaSemaphore,
    logger,
  });

  const gachaService = new GachaService({
    db,
    logger,
  });

  const automationService = new AutomationService({
    db,
    gacha: gachaService,
    sandbox,
    logger,
  });

  const autonomousPlayer = new MeiAutonomousPlayer({
    auth: authService,
    gemini: geminiService,
    gacha: gachaService,
    logger,
  });

  const router = new MessageRouter({
    auth: authService,
    gemini: geminiService,
    stickers: stickerService,
    videos: videoDownloader,
    gacha: gachaService,
    autonomousPlayer,
    automation: automationService,
    tempSandbox: sandbox,
    logger,
    startedAt,
    getBinariesStatus: () => binaries,
  });

  const client = new WhatsAppBotClient({
    authDir: config.authDir,
    pairingPhone: savedConfig.whatsappPairingPhone,
    router,
    autonomousPlayer,
    automation: automationService,
    logger,
  });

  const closeListeners = closeWithGrace({ delay: 8000 }, async ({ signal, err }) => {
    if (err) {
      logger.error({ err: err.message }, 'Fatal error triggered graceful shutdown');
    } else {
      logger.info({ signal }, 'Shutting down Mei-Bot gracefully');
    }
    await client.stop();
    sandbox.sweepOrphans();
    db.close();
  });

  process.on('unhandledRejection', (reason) => {
    logger.error(
      { err: reason instanceof Error ? reason.message : String(reason) },
      'Unhandled promise rejection',
    );
  });

  await client.start();
  // One-time non-blocking recalibration of cached/owned card rarities (protagonist floor + community popularity)
  void gachaService.refreshCachedCardRarities().catch((err) => {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Background card rarity refresh failed',
    );
  });
  void closeListeners;
}

main().catch((err) => {
  console.error('❌ Error al iniciar Mei-Bot:', err instanceof Error ? err.message : err);
  process.exit(1);
});
