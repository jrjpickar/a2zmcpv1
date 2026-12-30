// What a person asks Jose to remember, list, forget or change. Pure: no I/O, so the memory turn decides what is stored or removed.
// Forgetting deletes a person's data, so a forget or change only counts when the phrase clearly names memory. When unsure, return null.
import { rememberRequest, STANDING } from '../shared-memory.mjs';

const LEAD = /^\s*(?:(?:hey|hi|ok(?:ay)?|jose|and|also|please|um+|uh+)[,\s]+)*/i;
const ASKED = /^(?:what|which things) (?:do|did|have) (?:you|i) (?:remember(?:ed)?|know|ask(?:ed)? you to remember|told you to remember)(?: (?:about|for) me)?[?.!]*$/i;
const UNDO = /^(?:no[,\s]+)?(?:forget (?:that|it)|don'?t (?:remember|save) (?:that|it)|undo that)[.!]*$/i;
// "Remember to call Art" is a task, not a fact about the person. The other tools own tasks.
const TASK = /^\s*to\s+/i;
const ASK = '(?:(?:can|could|would) you (?:please )?)?';
const NOTE = '(?:my |the |that |your )?(?:note|memory|fact)s?';
// Only these phrases name memory. "forget the Lacy job" or "forget Art's email" name a job or a person, so they stay null.
const FORGET_NOTE = new RegExp('^' + ASK + '(?:forget|delete|remove|erase) ' + NOTE + ' (?:about|that) (.+?)[.!?]*$', 'i');
const FORGET_SAID = new RegExp('^' + ASK + 'forget (?:what|everything) (?:i|you) (?:said|told you|told me|asked (?:you )?to remember)(?: (?:about|that|on))? (.+?)[.!?]*$', 'i');
const FORGET_THAT = new RegExp('^' + ASK + 'forget that (.+?)[.!?]*$', 'i');
// "to say" marks the new text even when the old text has its own "to" ("deliveries to Anaheim").
const CHANGE_NOTE = '^' + ASK + '(?:change|update|correct) ' + NOTE + ' (?:about|that) (.+?) to ';
const CHANGE_SAY = new RegExp(CHANGE_NOTE + 'say (.+?)[.!?]*$', 'i');
const CHANGE = new RegExp(CHANGE_NOTE + '(.+?)[.!?]*$', 'i');
// "Forget that last change order" points at work on the call, not at something remembered.
const WORK = /^(?:last|one|first|second|next|previous|other|whole|job|e-?mail|text|message|change|order|bid|draft|proposal|estimate|lead|thing|stuff|part|idea|question|request)\b/i;
// A bare pronoun or filler word is not a topic: "forget what I said about it" must not wipe everything.
const BAD_TOPIC = /^(?:it|that|this|them|everything|about|the|a|an)$/i;

// "Delete the note about the crane from the Lacy estimate" edits a job record. The Desk owns that.
const RECORD = /\b(?:from|on|in|off) (?:the |my |our |that |this )?(?:[\w'&.-]+ ){0,4}(?:estimate|bid|proposal|change order|co|cost sheet|takeoff|job|lead|e-?mail|draft)\b/i;

const clean = text => String(text || '').trim().replace(/[\s.,;:!?]+$/, '').trim();
const topicOf = text => { const topic = clean(text); return topic.length >= 3 && !BAD_TOPIC.test(topic) && !RECORD.test(topic) ? topic : null; };

function forgetOf(said) {
  const that = FORGET_THAT.exec(said);
  const match = FORGET_NOTE.exec(said) || FORGET_SAID.exec(said) || (that && !WORK.test(that[1]) ? that : null);
  const topic = match && topicOf(match[1]);
  return topic ? { forget: topic } : null;
}

function changeOf(said) {
  const match = CHANGE_SAY.exec(said) || CHANGE.exec(said);
  if (!match) return null;
  const from = topicOf(match[1]), to = clean(match[2]);
  return from && to ? { change: { from, to } } : null;
}

export function memoryRequest(text, lastNote = null) {
  const said = String(text || '').replace(LEAD, '');
  if (lastNote && UNDO.test(said)) return { undo: lastNote };
  if (ASKED.test(said)) return { list: true };
  const change = changeOf(said);
  if (change) return change;
  const forget = forgetOf(said);
  if (forget) return forget;
  const wanted = rememberRequest(said);
  if (wanted) return TASK.test(wanted.text) ? null : wanted;
  return STANDING.test(said) && !/\?\s*$/.test(said) ? { text: said.trim(), scope: 'me' } : null;
}
