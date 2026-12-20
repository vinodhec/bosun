/**
 * What the voice is given to read, when it differs from what the screen shows.
 *
 * News copy writes money short: "ரூ.3,306 கோடி", "₹500", "Rs. 2 lakh". A voice reads "ரூ." as the
 * bare syllable "ரூ", so money is written out in the order a newsreader says it:
 *   ரூ.3,306 கோடி அபராதம்  →  3,306 கோடி ரூபாய் அபராதம்
 * Only the spoken text changes; headline, subtitles and ticker stay as the customer wrote them.
 */
const TA = '\\u0B80-\\u0BFF';
const MARK = `(?:ரூ(?![${TA}])\\.?|₹|(?:Rs|INR)(?![A-Za-z])\\.?)`;
const NOT_IN_WORD = `(?<![${TA}A-Za-z])`;
const NUM = '\\d+(?:,\\d+)*(?:\\.\\d+)?';
const END = `(?![${TA}A-Za-z])`;
const SCALE_TA = `(?:ஆயிரம்|லட்சம்|இலட்சம்|கோடி|மில்லியன்|பில்லியன்|டிரில்லியன்)${END}`;
const SCALE_EN = `(?:thousand|lakhs?|crores?|million|billion|trillion)${END}`;

/** Endings written after a figure ("ரூ.500-க்கு"), joined to ரூபாய் the way they are said. */
const ENDINGS = { 'க்கு': 'ரூபாய்க்கு', 'க்கும்': 'ரூபாய்க்கும்', 'ஐ': 'ரூபாயை', 'யை': 'ரூபாயை', 'இல்': 'ரூபாயில்', 'ல்': 'ரூபாயில்', 'ஆக': 'ரூபாயாக', 'ஆகவும்': 'ரூபாயாகவும்' };
const ENDING = `(?:\\s?[-–]\\s?(${Object.keys(ENDINGS).sort((a, b) => b.length - a.length).join('|')})${END})?`;

// Figure + whole scale words. A scale word with its own ending (கோடியை, லட்சத்து) is left out of the
// match and checked for separately: there ரூபாய் goes in front, which is also how it is said.
const AMOUNT = new RegExp(`${NOT_IN_WORD}${MARK}\\s*(${NUM})(?![\\d])(?:\\s*/[-–])?((?:\\s*(?:${SCALE_TA}|${SCALE_EN}))*)${ENDING}`, 'giu');
const BENT_SCALE = new RegExp(`^\\s*(?:ஆயிரத்|லட்சத்|இலட்சத்|கோடி[${TA}]|மில்லியன[${TA}]|பில்லியன[${TA}]|டிரில்லியன[${TA}])`, 'u');
const AFTER_NUMBER = new RegExp(`(\\d)\\s*${MARK}(?=$|[\\s,;:!?)])`, 'giu');
const LONE_TA = new RegExp(`${NOT_IN_WORD}ரூ(?![${TA}])\\.?`, 'gu');

export function spokenText(text, language = 'ta') {
  const word = language === 'en' ? 'rupees' : 'ரூபாய்';
  return String(text || '')
    .replace(AMOUNT, (m, num, scale, ending, offset, whole) => {
      const rest = whole.slice(offset + m.length);
      if (word !== 'rupees' && BENT_SCALE.test(rest)) return `${word} ${num}${scale}`;
      const said = `${num}${scale.replace(/^(?=\S)/, scale ? ' ' : '')}`;
      const after = /^[\p{L}\d]/u.test(rest) ? ' ' : '';
      return `${said} ${ending && word !== 'rupees' ? ENDINGS[ending] : word}${after}`;
    })
    .replace(AFTER_NUMBER, `$1 ${word}`)
    .replace(LONE_TA, 'ரூபாய்');
}
