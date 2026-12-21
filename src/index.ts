import { rmSync } from 'node:fs';
import closeWithGrace from 'close-with-grace';
import { MessageRouter } from './bot/message-router.ts';
import { WhatsAppBotClient } from './bot/whatsapp-client.ts';
import { AiProvider, inspectBinaries, loadConfig, type AppConfig } from './config/config.ts';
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
import { GachaService } from './services/gacha-service.ts';
import { createGoogleGenAiAdapter, GeminiChatService } from './services/gemini-service.ts';
import { createGeminiWebBridgeAdapter } from './services/gemini-web-adapter.ts';
import { createOpenAiCompatibleLocalAdapter } from './services/local-llm-adapter.ts';
import { StickerService } from './services/sticker-service.ts';
import { VideoDownloaderService } from './services/video-downloader.ts';
import { Semaphore } from './utils/concurrency.ts';
import { createLogger } from './utils/logger.ts';
import { promptLine, promptSecret } from './utils/prompt-cli.ts';

async function bootstrapConfig(config: AppConfig): Promise<VaultPayload> {
  // 1) Fast password-free startup when local config already exists
  if (localConfigExists(config.localConfigPath)) {
    return loadLocalConfig(config.localConfigPath);
  }

  const defaultLocalUrl = config.isTermux ? 'http://127.0.0.1:8080/v1' : config.localLlmUrl;

  // 2) One-time automatic migration if user previously had an encrypted vault.enc.json
  if (vaultExists(config.vaultPath)) {
    console.log('\n✨ Migración única: quitando contraseña de arranque de Mei-Bot.');
    console.log('   Ingresa tu clave anterior UNA última vez para conservar tus datos (o ENTER para configurar de nuevo).');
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
          ...migrated,
          aiProvider: AiProvider.Local,
          localLlmUrl: defaultLocalUrl,
          localLlmModel: config.localLlmModel,
          adminNumbers,
          updatedAt: new Date().toISOString(),
        };
        saveLocalConfig(config.localConfigPath, updated);
        rmSync(config.vaultPath, { force: true });
        console.log('✅ ¡Listo! Ya no se volverá a pedir contraseña y la IA local quedó activada.\n');
        return updated;
      } catch {
        console.warn('⚠️ Clave incorrecta; pasando a configuración inicial.\n');
      }
    }
  }

  // 3) First-time setup (Local AI default — no startup password, Gemini API key optional)
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║           ✨ Configuración inicial de Mei-Bot ✨             ║');
  console.log('║   IA Local (Arch / Redmi 9T) · Sin contraseña de arranque    ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  console.log(`1) Motor de IA local (por defecto: ${config.localLlmModel} en ${defaultLocalUrl}):`);
  console.log('   Presiona ENTER para aceptar los valores recomendados para laptop / Redmi 9T.');
  const inputUrl = (await promptLine(`   URL servidor local [${defaultLocalUrl}]: `)).trim() || defaultLocalUrl;
  const inputModel =
    (await promptLine(`   Modelo local [${config.localLlmModel}]: `)).trim() || config.localLlmModel;

  console.log('\n2) API Key de Gemini (OPCIONAL, por si quieres alternar con `.admin ia gemini`):');
  const rawGeminiKey = (await promptSecret('   Gemini API Key (ENTER para usar solo IA local): ')).trim();
  const geminiApiKey = rawGeminiKey.length >= 10 ? rawGeminiKey : undefined;

  console.log('\n3) Número de WhatsApp administrador (para `.admin`, `.iaoff`, `.iaon`):');
  console.log('   Escribe tu número principal con código de país sin "+" (ej. 5491122334455).');
  const rawAdmin = (await promptLine('   Número admin (ENTER para omitir): ')).replace(/[^\d]/g, '');
  const adminNumbers = rawAdmin.length >= 8 && rawAdmin.length <= 15 ? [rawAdmin] : [];

  console.log('\n4) Clave opcional de chat privado para `.start` (además del OTP en terminal):');
  const optionalChatPass = (await promptSecret('   Clave opcional para DM (ENTER para omitir): ')).trim();
  const chatPasswordHash = optionalChatPass.length >= 6 ? hashSecret(optionalChatPass) : undefined;

  console.log('\n5) Vinculación de WhatsApp (cuenta secundaria):');
  console.log('   Escribe el número del bot (sin "+") para Pairing Code, o ENTER para código QR.');
  const rawPhone = (await promptLine('   Número para Pairing Code (ENTER para QR): ')).replace(/[^\d]/g, '');
  const whatsappPairingPhone = rawPhone.length >= 8 && rawPhone.length <= 15 ? rawPhone : undefined;

  const nowIso = new Date().toISOString();
  const payload: VaultPayload = {
    aiProvider: AiProvider.Local,
    localLlmUrl: inputUrl,
    localLlmModel: inputModel,
    geminiApiKey,
    geminiModel: config.geminiModel,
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
    console.warn('⚠️ yt-dlp no detectado: .yt y el respaldo de .tk/.x requieren yt-dlp instalado.');
  }

  const savedConfig = await bootstrapConfig(config);

  const localUrl = process.env.MEI_LOCAL_LLM_URL || savedConfig.localLlmUrl || config.localLlmUrl;
  const localModel =
    process.env.MEI_LOCAL_LLM_MODEL || savedConfig.localLlmModel || config.localLlmModel;

  const webAdapter = createGeminiWebBridgeAdapter(config.geminiWebUrl, config.geminiWebToken);
  const webHealth = await webAdapter.checkHealth();
  if (webHealth.reachable && webHealth.ready) {
    console.log(`🌐 Gemini Web (Puente Python) conectado y listo en ${config.geminiWebUrl}`);
  } else if (webHealth.reachable) {
    console.warn(`⚠️ Puente Gemini Web en ${config.geminiWebUrl} responde pero no está listo: ${webHealth.error ?? 'error de sesión'}`);
  }

  const defaultProvider: AiProvider =
    (process.env.MEI_AI_PROVIDER as AiProvider | undefined) ??
    (webHealth.reachable && webHealth.ready ? AiProvider.GeminiWeb : savedConfig.aiProvider ?? config.aiProvider);

  const localAdapter = createOpenAiCompatibleLocalAdapter(localUrl);
  const localHealth = await localAdapter.checkHealth();
  if (localHealth.reachable) {
    console.log(`🧠 IA Local conectada en ${localUrl} (modelo: ${localModel})`);
  } else if (!(webHealth.reachable && webHealth.ready)) {
    console.warn(`⚠️ IA Local no detectada en ${localUrl}.`);
    console.warn(
      config.isTermux
        ? '   Iníciala en otra sesión de Termux con: bash scripts/start-local-ai-termux.sh'
        : '   En Arch Linux instálala/iníciala con: ./scripts/setup-local-ai-arch.sh (o `ollama serve`)',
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

  const webConfigured = webHealth.reachable || process.env.MEI_AI_PROVIDER === AiProvider.GeminiWeb;

  const geminiService = new GeminiChatService({
    db,
    client: savedConfig.geminiApiKey ? createGoogleGenAiAdapter(savedConfig.geminiApiKey) : undefined,
    webClient: webConfigured ? webAdapter : undefined,
    localClient: localAdapter,
    defaultProvider,
    model: savedConfig.geminiModel || config.geminiModel,
    localModel,
    logger,
  });

  if (
    webConfigured &&
    process.env.MEI_AI_PROVIDER === AiProvider.GeminiWeb
  ) {
    geminiService.setActiveProvider(AiProvider.GeminiWeb);
  }

  if (localHealth.reachable && geminiService.getActiveProvider() === AiProvider.Local) {
    console.log(`🔥 Precargando ${localModel} en RAM (keep_alive 60m) para respuestas rápidas...`);
    void geminiService.warmupLocalModel().then((warmed) => {
      if (warmed) {
        console.log(`✅ Modelo ${localModel} listo y caliente en memoria.`);
      }
    });
  }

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

  const router = new MessageRouter({
    auth: authService,
    gemini: geminiService,
    stickers: stickerService,
    videos: videoDownloader,
    gacha: gachaService,
    logger,
    startedAt,
    getBinariesStatus: () => binaries,
  });

  const client = new WhatsAppBotClient({
    authDir: config.authDir,
    pairingPhone: savedConfig.whatsappPairingPhone,
    router,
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
  void closeListeners;
}

main().catch((err) => {
  console.error('❌ Error al iniciar Mei-Bot:', err instanceof Error ? err.message : err);
  process.exit(1);
});
