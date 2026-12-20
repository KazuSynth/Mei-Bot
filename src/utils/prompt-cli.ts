import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

export async function promptLine(question: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(question);
    return answer.trim();
  } finally {
    rl.close();
  }
}

/**
 * Reads a secret from TTY without echoing characters to the terminal.
 * Works on Arch Linux and Termux (F-Droid).
 */
export async function promptSecret(question: string): Promise<string> {
  if (!stdin.isTTY) {
    return promptLine(question);
  }

  stdout.write(question);
  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');

  return new Promise<string>((resolve, reject) => {
    let buffer = '';

    const cleanup = (): void => {
      stdin.off('data', onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };

    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdout.write('\n');
          cleanup();
          resolve(buffer);
          return;
        }
        if (ch === '\u0003') {
          // Ctrl+C
          stdout.write('\n');
          cleanup();
          reject(new Error('Interrupted by user'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
          }
          continue;
        }
        buffer += ch;
      }
    };

    stdin.on('data', onData);
  });
}
