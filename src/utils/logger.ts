import pino, { type Logger } from 'pino';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug';

export function createLogger(level: LogLevel = 'info'): Logger {
  return pino({
    level,
    base: { service: 'mei-bot' },
    redact: {
      paths: [
        'apiKey',
        'geminiApiKey',
        'password',
        'masterPassword',
        'chatPassword',
        'passphrase',
        'otp',
        'code',
        'secret',
        'token',
        '*.apiKey',
        '*.password',
        '*.passphrase',
        '*.otp',
        '*.secret',
        '*.token',
      ],
      censor: '[REDACTED]',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}
