import { expect, it } from "vitest";
import { isEnglish } from "../../src/memory/languages.js";

// WHY: in a prompt that is not English, a word that is in no source file is normal. Taken as English, it is evidence against the code.
it("knows a text that is not English, also in another script", () => {
  for (const t of ["where is the session cookie signed", "the request takes 40 µs here", "why is λ so slow in the sampler", "where is the naïve façade", "fix lint"]) expect(isEnglish(t), t).toBe(true);
  for (const t of ["Wie wird das Cookie signiert?", "Как подписывается cookie?", "修复 createServerActionClient 的错误", "クッキーはどこで署名されますか", "Πού υπογράφεται το cookie;"]) expect(isEnglish(t), t).toBe(false);
});
