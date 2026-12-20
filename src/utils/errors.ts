export class AppError extends Error {
  readonly code: string;
  readonly userMessage: string;
  readonly isOperational: boolean;

  constructor(code: string, message: string, userMessage: string, isOperational = true) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.userMessage = userMessage;
    this.isOperational = isOperational;
  }
}

export class SecurityError extends AppError {
  constructor(code: string, message: string, userMessage = '⚠️ Solicitud bloqueada por seguridad.') {
    super(code, message, userMessage, true);
  }
}

export class ValidationError extends AppError {
  constructor(message: string, userMessage: string) {
    super('VALIDATION_ERROR', message, userMessage, true);
  }
}

export class ExternalToolError extends AppError {
  constructor(tool: string, message: string, userMessage: string) {
    super(`TOOL_${tool.toUpperCase()}_ERROR`, message, userMessage, true);
  }
}

export class RateLimitError extends AppError {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number, userMessage?: string) {
    const safeSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
    super(
      'RATE_LIMITED',
      `Rate limited for ${safeSeconds}s`,
      userMessage ?? `⏳ ¡Un momento! Espera ${safeSeconds}s antes de intentarlo de nuevo.`,
      true,
    );
    this.retryAfterSeconds = safeSeconds;
  }
}
