/**
 * Text to speech for every Studio voice, one call shape for both engines:
 *   synthesize({ voice, text, direction, ... }) → { pcm: Buffer (s16le mono), sampleRate, engine, chars }
 *
 *   gemini      gemini-2.5-flash-preview-tts through geminiClient() (Vertex on the functions'
 *               service account, the path the listing reels already use). 24 kHz PCM.
 *   elevenlabs  POST /v1/text-to-speech/{voiceId}?output_format=pcm_24000 with the
 *               ELEVENLABS_API_KEY secret, eleven_multilingual_v2, language_code 'ta' when the
 *               text is Tamil (retried once without it, as make.py does).
 *
 * Both return raw PCM so the reel and shot renderers feed ffmpeg the same way (-f s16le). Errors
 * throw TtsError; callers decide whether a missing voice is fatal (a shot) or not (a reel goes out
 * silent rather than not at all).
 */
import { geminiClient } from '../gemini.js';
import { hasTamil } from './fonts.js';

export const GEMINI_TTS_MODEL = 'gemini-2.5-flash-preview-tts';
export const ELEVEN_MODEL = 'eleven_multilingual_v2';
export const ELEVEN_SETTINGS = { stability: 0.55, similarity_boost: 0.75, style: 0.15 };
export const NEWS_DIRECTION_TA = 'Read this Tamil news headline in a clear, confident, professional Tamil news-reader voice, at a brisk broadcast pace: ';
export const NEWS_DIRECTION_EN = 'Read this news item in a clear, confident, professional news-reader voice, at a brisk broadcast pace: ';
/** One continuous take of a whole news shot (headline + sentences + follow line), as the ETN shots were read. */
export const BULLETIN_DIRECTION_TA = 'Read this Tamil news bulletin in a clear, confident, professional Tamil news-reader voice, at one steady brisk broadcast pace from the first word to the last (the first line is a headline: read it at exactly the same pace as the rest, not slower; say English names as English names). Read it as a single continuous take: ';
export const BULLETIN_DIRECTION_EN = 'Read this news bulletin in a clear, confident, professional news-reader voice, at one steady brisk broadcast pace from the first word to the last (the first line is a headline: read it at the same pace as the rest, not slower). Read it as a single continuous take: ';

export class TtsError extends Error {
  constructor(message, { engine, retryable = false } = {}) { super(message); this.engine = engine; this.retryable = retryable; }
}

async function geminiTts({ voiceId, text, direction, ai }) {
  const client = ai || geminiClient();
  if (!client) throw new TtsError('Gemini is not configured', { engine: 'gemini' });
  let resp;
  try {
    resp = await client.models.generateContent({
      model: GEMINI_TTS_MODEL,
      contents: (direction || '') + text,
      config: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceId } } } },
    });
  } catch (e) {
    throw new TtsError(`Gemini TTS: ${String(e?.message || e).slice(0, 200)}`, { engine: 'gemini', retryable: true });
  }
  const part = resp?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  if (!part) throw new TtsError('Gemini TTS returned no audio', { engine: 'gemini', retryable: true });
  const rate = Number((String(part.inlineData.mimeType || '').match(/rate=(\d+)/) || [])[1]) || 24000;
  return { pcm: Buffer.from(part.inlineData.data, 'base64'), sampleRate: rate };
}

async function elevenTts({ voiceId, text, apiKey, fetch = globalThis.fetch }) {
  if (!apiKey) throw new TtsError('ElevenLabs is not configured (ELEVENLABS_API_KEY)', { engine: 'elevenlabs' });
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=pcm_24000`;
  const call = async (withLang) => fetch(url, {
    method: 'POST',
    headers: { 'xi-api-key': apiKey, 'content-type': 'application/json', accept: 'audio/pcm' },
    body: JSON.stringify({ text, model_id: ELEVEN_MODEL, ...(withLang ? { language_code: 'ta' } : {}), voice_settings: ELEVEN_SETTINGS }),
  });
  const tamil = hasTamil(text);
  let res = await call(tamil);
  if (!res.ok && tamil && res.status < 500 && res.status !== 401 && res.status !== 429) res = await call(false);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new TtsError(`ElevenLabs HTTP ${res.status}: ${body.slice(0, 200)}`, { engine: 'elevenlabs', retryable: res.status >= 500 || res.status === 429 });
  }
  const pcm = Buffer.from(await res.arrayBuffer());
  if (pcm.length < 2000) throw new TtsError('ElevenLabs returned too little audio', { engine: 'elevenlabs', retryable: true });
  return { pcm, sampleRate: 24000 };
}

/**
 * @param {object} o
 * @param {{engine:string, voiceId:string, number?:number}} o.voice  a catalogue voice
 * @param {string} o.text
 * @param {string} [o.direction]   Gemini only: the speaking-style instruction put before the text
 * @param {object} [o.ai]          Gemini client (tests)
 * @param {string} [o.elevenKey]   defaults to process.env.ELEVENLABS_API_KEY
 * @param {Function} [o.fetch]
 */
export async function synthesize({ voice, text, direction = '', ai = null, elevenKey = process.env.ELEVENLABS_API_KEY, fetch } = {}) {
  const t = String(text || '').trim();
  if (!t) throw new TtsError('nothing to say', { engine: voice?.engine });
  const out = voice?.engine === 'elevenlabs'
    ? await elevenTts({ voiceId: voice.voiceId, text: t, apiKey: elevenKey, fetch })
    : await geminiTts({ voiceId: voice?.voiceId || 'Kore', text: t, direction, ai });
  return { ...out, engine: voice?.engine === 'elevenlabs' ? 'elevenlabs' : 'gemini', chars: t.length };
}

export const pcmSeconds = ({ pcm, sampleRate }) => pcm.length / (2 * sampleRate);
