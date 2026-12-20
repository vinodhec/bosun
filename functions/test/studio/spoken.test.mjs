// What the news voice reads for money: short forms are written out, everything else is untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spokenText } from '../../utils/studio/spoken.js';
import { splitSentences } from '../../utils/studio/shotRender.js';

const ta = [
  ['பிபிசிஎல் நிறுவனத்திற்கு ரூ.3,306 கோடி அபராதம்', 'பிபிசிஎல் நிறுவனத்திற்கு 3,306 கோடி ரூபாய் அபராதம்'],
  ['நிறுவனத்திற்கு ரூ.3,306.03 கோடி அபராதம் விதிக்க', 'நிறுவனத்திற்கு 3,306.03 கோடி ரூபாய் அபராதம் விதிக்க'],
  ['ரூ. 500 அபராதம்', '500 ரூபாய் அபராதம்'],
  ['ரூ 500', '500 ரூபாய்'],
  ['₹2,50,000 பரிசு', '2,50,000 ரூபாய் பரிசு'],
  ['Rs.500 கட்டணம்', '500 ரூபாய் கட்டணம்'],
  ['விலை ரூ.500.', 'விலை 500 ரூபாய்.'],
  ['ரூ.500, ரூ.1000 நோட்டுகள்', '500 ரூபாய், 1000 ரூபாய் நோட்டுகள்'],
  ['ரூ.1.5 லட்சம் கோடி முதலீடு', '1.5 லட்சம் கோடி ரூபாய் முதலீடு'],
  ['ரூ.500/- மட்டும்', '500 ரூபாய் மட்டும்'],
  ['ரூ.500-க்கு விற்பனை', '500 ரூபாய்க்கு விற்பனை'],
  ['ரூ.5 கோடி-க்கு', '5 கோடி ரூபாய்க்கு'],
  ['ரூ.10 கோடியை வழங்கினார்', 'ரூபாய் 10 கோடியை வழங்கினார்'],
  ['ரூ.10 லட்சத்து 50 ஆயிரம்', 'ரூபாய் 10 லட்சத்து 50 ஆயிரம்'],
  ['ரூ.500கோடி திட்டம்', '500 கோடி ரூபாய் திட்டம்'],
  ['(ரூ.500)', '(500 ரூபாய்)'],
  ['500 ரூ. கொடுத்தார்', '500 ரூபாய் கொடுத்தார்'],
];
for (const [from, to] of ta) test(`spoken: ${from}`, () => assert.equal(spokenText(from), to));

test('spoken: words that only contain ரூ, and copy without money, are untouched', () => {
  for (const s of ['கரூர் மாவட்டம்', '500 ரூபாய் பரிசு', 'ரூபாய் மதிப்பு', 'திருவாரூர் 12 பேர்', '36 டன் தங்கம், 7.2 பில்லியன் டாலர்', 'INRIA 2026', '']) assert.equal(spokenText(s), s);
});

test('spoken: English copy says rupees', () => {
  assert.equal(spokenText('BPCL fined Rs. 3,306 crore by the state', 'en'), 'BPCL fined 3,306 crore rupees by the state');
  assert.equal(spokenText('It costs ₹500.', 'en'), 'It costs 500 rupees.');
});

test('a sentence is not cut after ரூ. or Rs.', () => {
  assert.deepEqual(splitSentences('அபராதம் ரூ. 500 விதிக்கப்பட்டது. அவர் சென்றார்.'), ['அபராதம் ரூ. 500 விதிக்கப்பட்டது.', 'அவர் சென்றார்.']);
  assert.deepEqual(splitSentences('He paid Rs. 500 today. He left.'), ['He paid Rs. 500 today.', 'He left.']);
});
