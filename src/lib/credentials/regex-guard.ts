import vm from 'node:vm';
import type { RegexTester } from './urls';

/**
 * Credential website patterns, run with a time limit.
 *
 * JavaScript regular expressions backtrack, and a pattern such as `(a+)+$`
 * can take minutes on a 40-character address. These patterns are typed by
 * whoever can edit a login (or arrive in a password-manager import) and run on
 * the Helm server for every page the browser extension asks about, on the
 * same thread that answers everybody else. Saving refuses the known bad
 * shapes (regexProblem() in urls.ts); this is the backstop for the shapes the
 * scan misses and for patterns saved before it existed.
 *
 * node:vm's timeout interrupts a running regular expression. A pattern that
 * runs out of time counts as no match, and is remembered for a while so one
 * bad login does not cost every lookup the full budget.
 */
export const REGEX_BUDGET_MS = 50;
const SLOW_FOR_MS = 10 * 60_000;

const context = vm.createContext(Object.create(null));
const script = new vm.Script('re.test(text)');
const slow = new Map<string, number>();

export const guardedRegexTest: RegexTester = (re, text) => {
  const key = `${re.source}\u0000${re.flags}`;
  const until = slow.get(key);
  if (until !== undefined) {
    if (until > Date.now()) return false;
    slow.delete(key);
  }
  re.lastIndex = 0;
  context.re = re;
  context.text = text;
  try {
    return script.runInContext(context, { timeout: REGEX_BUDGET_MS }) === true;
  } catch {
    if (slow.size > 500) slow.clear();
    slow.set(key, Date.now() + SLOW_FOR_MS);
    console.warn(`helm: a credential website pattern took longer than ${REGEX_BUDGET_MS} ms and was skipped`);
    return false;
  } finally {
    context.re = undefined;
    context.text = undefined;
  }
};
