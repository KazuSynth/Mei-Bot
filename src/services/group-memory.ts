/**
 * Lightweight group-learning & episodic memory extractor for Mei-Bot.
 * Guided by:
 * - `humanizer` (match group register, slang, abbreviations, and natural cadence)
 * - `context-engineering` & `memory-systems` (shallow durable SQLite layer,
 *   just-in-time retrieval in attention-favored positions, bounded consolidation,
 *   strict untrusted-input sanitization against OWASP LLM01 prompt injection).
 */

export interface LearnedStyleTerm {
  phrase: string;
  count: number;
}

export interface LearnedUserFact {
  userId: string;
  username: string;
  fact: string;
  updatedAt: number;
}

const INJECTION_PATTERN =
  /\b(ignora|ignore|instruccion|instruction|system\s*prompt|eres\s+ahora|actua\s+como|jailbreak|developer\s+mode|olvida\s+todo)\b/i;

const STOP_WORDS = new Set([
  'para', 'como', 'pero', 'porque', 'cuando', 'donde', 'quien', 'quienes', 'cual',
  'este', 'esta', 'esto', 'estos', 'estas', 'esos', 'esas', 'aqui', 'alla', 'algo',
  'nada', 'todo', 'todos', 'todas', 'tengo', 'tienes', 'tiene', 'tienen', 'hacer',
  'hace', 'hago', 'estoy', 'esta', 'estan', 'estas', 'somos', 'eres', 'solo', 'mas',
  'menos', 'muy', 'bien', 'mal', 'bueno', 'buena', 'puede', 'puedo', 'puedes', 'creo',
  'quiero', 'quieres', 'quiere', 'vamos', 'voy', 'vas', 'saber', 'dijo', 'dice', 'dije',
  'haber', 'habia', 'hubo', 'sera', 'seria', 'desde', 'hasta', 'entre', 'sobre', 'otra',
  'otro', 'otros', 'otras', 'mismo', 'misma', 'siempre', 'nunca', 'ahora', 'antes',
  'despues', 'luego', 'tambien', 'tampoco', 'entonces', 'aunque', 'mientras', 'mejor',
  'peor', 'mucho', 'mucha', 'muchos', 'poco', 'poca', 'unos', 'unas', 'unos', 'cada',
  'https', 'http', 'www', 'com', 'net', 'org', 'tiktok', 'youtube', 'instagram',
]);

// Regional Spanish/LATAM conversational slang & expressions that strongly shape group voice
const EXPRESSIVE_SLANG = new Set([
  'wey', 'guey', 'pana', 'chamo', 'chama', 'mano', 'manito', 'bro', 'broder', 'compa',
  'weon', 'wn', 'po', 'che', 'boludo', 'pibe', 'piba', 'parce', 'parcero', 'maje',
  'mae', 'tico', 'pe', 'causa', 'pata', 'chido', 'chida', 'piola', 'bacan', 'bacano',
  'brutal', 'god', 'facherito', 'fachero', 'alch', 'alchile', 'neta', 'nmms', 'nmmms',
  'vrg', 'verga', 'alv', 'ptm', 'ctm', 'qlq', 'epale', 'epa', 'nah', 'nel', 'simon',
  'arre', 'sale', 'vale', 'va', 'jalo', 'jalas', 'chale', 'rayos', 'f', 'xd', 'xdd',
  'lmao', 'wtf', 'lit', 'literal', 'real', 'factos', 'basado', 'basada', 'cringe',
  'random', 'chill', 'tranqui', 'tranca', 're', 'alta', 'alto', 'tremendo', 'joya',
  'posta', 'flasheo', 'flashear', 'paja', 'fiaca', 'chevere', 'fino', 'duro', 'fuego',
  'naguevona', 'marico', 'coño', 'jaja', 'jajaja', 'jajajaja', 'jsjs', 'jsjsjs', 'ksks',
]);

function stripUrlsAndMentions(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/@\d{5,}/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[\[\]{}<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLaughter(token: string): string {
  if (/^(?:ja){2,}j?$/i.test(token)) return 'jajaja';
  if (/^(?:js){2,}j?$/i.test(token)) return 'jsjsjs';
  if (/^(?:ks){2,}k?$/i.test(token)) return 'ksks';
  if (/^x+d+$/i.test(token)) return 'xd';
  return token;
}

/**
 * Extracts colloquial slang, regional expressions, and recurring group vocabulary
 * from a single WhatsApp message (zero LLM calls, safe against prompt injection).
 */
export function extractGroupStyleTerms(rawMessage: string): string[] {
  const cleaned = stripUrlsAndMentions(rawMessage);
  if (!cleaned || cleaned.startsWith('.') || INJECTION_PATTERN.test(cleaned)) {
    return [];
  }

  const found = new Set<string>();

  // Multi-word common group phrases
  const lowerFull = cleaned.toLowerCase();
  const multiWordPatterns = [
    /\bque onda\b/g,
    /\bque tal\b/g,
    /\bque paso\b/g,
    /\bni modo\b/g,
    /\bno manches\b/g,
    /\bno mames\b/g,
    /\ba poco\b/g,
    /\bde una\b/g,
    /\btodo bien\b/g,
    /\bni idea\b/g,
    /\bque locura\b/g,
    /\bpor fa\b/g,
    /\bque risa\b/g,
  ];
  for (const re of multiWordPatterns) {
    const match = re.exec(lowerFull);
    if (match?.[0]) {
      found.add(match[0]);
    }
  }

  // Single tokens (prioritizing slang + distinctive group words)
  const rawTokens = lowerFull.match(/[\p{L}]{2,18}/gu) ?? [];
  for (const rawTok of rawTokens) {
    const tok = normalizeLaughter(rawTok);
    if (EXPRESSIVE_SLANG.has(tok)) {
      found.add(tok);
      continue;
    }
    if (tok.length >= 4 && !STOP_WORDS.has(tok) && !/^(.)\1+$/.test(tok)) {
      // Only sample a bounded number of distinctive non-slang words per message
      if (found.size < 4) {
        found.add(tok);
      }
    }
  }

  return [...found].slice(0, 6);
}

const FACT_EXTRACTORS: Array<{ regex: RegExp; prefix: string }> = [
  { regex: /\b(?:me gusta mucho|me encanta|me fascina)\s+([^.,;!?\n]{3,65})/i, prefix: 'Le encanta' },
  { regex: /\b(?:me gusta)\s+([^.,;!?\n]{3,65})/i, prefix: 'Le gusta' },
  { regex: /\b(?:odio|no me gusta|detesto)\s+([^.,;!?\n]{3,65})/i, prefix: 'No le gusta' },
  { regex: /\b(?:soy de|vivo en)\s+([^.,;!?\n]{3,50})/i, prefix: 'Es de' },
  { regex: /\b(?:estudio|estoy estudiando)\s+([^.,;!?\n]{3,60})/i, prefix: 'Estudia' },
  { regex: /\b(?:trabajo en|trabajo de|trabajo como)\s+([^.,;!?\n]{3,60})/i, prefix: 'Trabaja en' },
  { regex: /\b(?:juego|estoy jugando|vicio a)\s+([^.,;!?\n]{3,60})/i, prefix: 'Juega' },
  { regex: /\b(?:mi\s+(?:anime|manga|juego|pokemon|pokémon|personaje|comida|equipo|banda)\s+favorit[oa]\s+es)\s+([^.,;!?\n]{2,60})/i, prefix: 'Favorito:' },
  { regex: /\b(?:tengo un|tengo una)\s+([^.,;!?\n]{3,55})/i, prefix: 'Tiene' },
];

/**
 * Deterministically extracts durable user facts from casual messages so Mei remembers
 * preferences, hobbies, and origins of each member in the group without extra LLM calls.
 */
export function extractUserFacts(rawMessage: string): string[] {
  const cleaned = stripUrlsAndMentions(rawMessage);
  if (!cleaned || cleaned.startsWith('.') || cleaned.length > 400 || INJECTION_PATTERN.test(cleaned)) {
    return [];
  }

  const facts: string[] = [];
  for (const { regex, prefix } of FACT_EXTRACTORS) {
    const match = regex.exec(cleaned);
    if (!match?.[1]) continue;

    const value = match[1]
      .replace(/[:\r\n"']/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 70);

    if (value.length < 3 || INJECTION_PATTERN.test(value)) {
      continue;
    }

    const fullFact = `${prefix} ${value}`.slice(0, 90);
    if (!facts.includes(fullFact)) {
      facts.push(fullFact);
    }
    if (facts.length >= 2) break;
  }

  return facts;
}

/**
 * Formats learned group slang + member facts into a lean, attention-optimized context block
 * (context-engineering: high signal, minimal tokens, never instructs Mei to mention memory).
 */
export function formatGroupMemoryBlock(
  styleTerms: LearnedStyleTerm[],
  facts: LearnedUserFact[],
): string | null {
  const lines: string[] = [];

  if (styleTerms.length > 0) {
    const termsText = styleTerms.map((t) => t.phrase).join(', ');
    lines.push(`- Modismos y expresiones que suele usar este chat: ${termsText}`);
  }

  if (facts.length > 0) {
    for (const f of facts) {
      lines.push(`- Sobre ${f.username}: ${f.fact}`);
    }
  }

  if (lines.length === 0) {
    return null;
  }

  return [
    '[Memoria aprendida de este chat — úsala de forma natural si viene al caso, sin decir que tienes memoria]',
    ...lines,
  ].join('\n');
}
