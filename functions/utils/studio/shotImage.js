/**
 * A picture for a news shot that has none (founder, 17 Dec 2026: "if no picture create one with nano
 * banana 3"). When a shot arrives without images, or every image failed to fetch, the shot worker
 * (shots.js processShot) asks the picture model for ONE news-photo style picture from the headline and
 * the news text and shows it behind the text; the customer sees `generated_image: true`.
 *
 *   shotImagePrompt()     pure; the instruction sent to the model
 *   generateShotImage()   one generateContent call → { bytes, mimeType, model }, or throws ShotImageError
 *
 * Model: geminiImageModel() (utils/gemini.js; default gemini-nano-banana-3, env GEMINI_IMAGE_MODEL), on
 * the same geminiClient() as the voices: Vertex AI in the functions' own project via the runtime service
 * account, location VERTEX_LOCATION (global). No key, no secret.
 */
import { geminiClient, geminiImageModel } from '../gemini.js';

// The picture is shown in the frame's picture window (shotRender.js: 1000×780, about 4:3), not over the
// whole 1080×1920 frame. A 9:16 picture there is shrunk to a narrow strip over a blurred copy of itself
// (checked with a live picture, 17 Dec 2026); 4:3 fills the window edge to edge.
export const SHOT_IMAGE_ASPECT = '4:3';
export const SHOT_IMAGE_TIMEOUT_MS = 90_000;  // a picture usually takes 10–30 s; the worker has 540 s
const MAX_PROMPT_TEXT = 1200;                 // characters of the news text passed to the model

export class ShotImageError extends Error {
  constructor(message, { reason = 'error' } = {}) { super(message); this.reason = reason; }
}

/** The prompt: a photo that fits the story, no text or logos, no made-up photos of real people. */
export function shotImagePrompt({ headline, sentences = [], language = 'ta' }) {
  const text = [...String((sentences || []).join(' '))].slice(0, MAX_PROMPT_TEXT).join('');
  const lang = language === 'ta' ? 'Tamil' : 'English';
  return [
    'Create one realistic news photograph to illustrate the news story below, as a photo editor would choose for a TV news bulletin.',
    `The story is in ${lang}; read it, then picture the place, the event or the objects it is about (for a story in Tamil Nadu or India, an Indian setting).`,
    'Rules:',
    '- Landscape 4:3 composition with the main subject in the centre; keep the top-left corner plain (a small date label sits there).',
    '- Absolutely no text, letters, numbers, captions, signs with writing, watermarks, logos or brand marks anywhere in the picture.',
    '- Do not show the face of any real, named or identifiable person (politicians, officials, celebrities, victims or anyone the story names). If the story is about people, show a scene, a crowd from behind or at a distance, hands, silhouettes, or the place instead.',
    '- Nothing graphic: no blood, injuries, bodies or weapons in use.',
    '- Natural light, photographic and neutral, not a cartoon, poster or illustration.',
    '',
    `Headline: ${String(headline || '').trim()}`,
    `News text: ${text}`,
  ].join('\n');
}

/**
 * Make one picture. deps: { ai } (a GoogleGenAI client; default geminiClient()), { model }.
 * Returns { bytes: Buffer, mimeType, model }. Throws ShotImageError with a short reason
 * ('not_configured' | 'api' | 'blocked' | 'empty') so the worker can degrade to the frame alone.
 */
export async function generateShotImage({ headline, sentences, language }, { ai = geminiClient(), model = geminiImageModel(), timeoutMs = SHOT_IMAGE_TIMEOUT_MS } = {}) {
  if (!ai) throw new ShotImageError('Gemini is not configured', { reason: 'not_configured' });
  let resp;
  try {
    resp = await ai.models.generateContent({
      model,
      contents: shotImagePrompt({ headline, sentences, language }),
      config: {
        responseModalities: ['TEXT', 'IMAGE'],
        imageConfig: { aspectRatio: SHOT_IMAGE_ASPECT },
        httpOptions: { timeout: timeoutMs },
      },
    });
  } catch (e) {
    throw new ShotImageError(`picture model: ${String(e?.message || e).slice(0, 200)}`, { reason: 'api' });
  }
  const block = resp?.promptFeedback?.blockReason;
  if (block) throw new ShotImageError(`picture model blocked the prompt: ${block}`, { reason: 'blocked' });
  const cand = resp?.candidates?.[0];
  const part = cand?.content?.parts?.find((p) => p.inlineData?.data && /^image\//.test(p.inlineData.mimeType || 'image/png'));
  if (!part) {
    const why = cand?.finishReason && cand.finishReason !== 'STOP' ? ` (${cand.finishReason})` : '';
    throw new ShotImageError(`picture model returned no picture${why}`, { reason: why ? 'blocked' : 'empty' });
  }
  const bytes = Buffer.from(part.inlineData.data, 'base64');
  if (bytes.length < 1000) throw new ShotImageError('picture model returned too little data', { reason: 'empty' });
  return { bytes, mimeType: part.inlineData.mimeType || 'image/png', model };
}
