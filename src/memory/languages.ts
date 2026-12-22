/** Frequent words that say nothing about the subject. In a search for words they find unrelated text. */
export const ENGLISH = new Set((
  "a an and are as at be been but by can could did do does for from had has have how i if in into is it its " +
  "me my no not of on or our should so than that the their them then there these they this to was we were what " +
  "when where which who why will with would you your").split(" "));

/** The same for German, French, Spanish, Italian and Dutch. */
export const OTHER = new Set((
  "der die das den dem des ein eine einen einem einer eines und oder aber nicht ist sind war wird werden wurde hat haben kann kannst können muss müssen soll sollen ich du wir ihr sie mein meine meinen meiner unser unsere unseren " +
  "wie wo wann warum wieso wer welche welcher welches welchen wenn dann dass weil damit auf aus bei beim mit nach von vom vor zum zur für über unter durch ohne zwischen auch noch nur schon hier dort mehr immer wieder bitte danke mach machen macht gibt geht " +
  "le la les une est sont pas que qui dans pour avec sur par comment pourquoi quand quel quelle quels cette mes nous vous elle être fait faire peut aussi mais donc " +
  "el los las una del por para con sin como cómo qué cuál cuándo dónde son está están este esta mis pero también hay hace hacer puede " +
  "il gli che per non sono perché quando dove quale questo questa nel nella della delle dei anche het een van voor niet wat waar waarom hoe naar deze dit zijn wordt worden kan maar ook").split(" "));

/** Words such as "die" and "pour" are in both languages, so the larger number decides. */
export function isEnglish(text: string): boolean {
  if (/(?:(?!\p{Script=Latin})\p{L}){2}/u.test(text)) return false; // Russian, Greek, Chinese. One letter is a symbol: "40 µs".
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  return words.filter((w) => OTHER.has(w)).length <= words.filter((w) => ENGLISH.has(w)).length;
}
