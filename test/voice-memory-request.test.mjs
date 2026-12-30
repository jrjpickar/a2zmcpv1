// Table tests for memoryRequest: what a person asks Jose to remember, list, forget or change.
// Expectations come from the contract, not from the parser. A failing row is a real bug to report.
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryRequest } from '../netlify/functions/lib/voice/memory-request.mjs';

// [spoken text, lastNote, expected result]
const CASES = [
  // undo: only with a last note
  ['forget that', 'note:abc', { undo: 'note:abc' }],
  ['no forget that', 'note:abc', { undo: 'note:abc' }],
  ['undo that', 'note:abc', { undo: 'note:abc' }],
  ['forget it', 'note:abc', { undo: 'note:abc' }],
  ['forget that', null, null],
  ['forget it', null, null],

  // list
  ['what do you remember about me?', null, { list: true }],
  ['what did you remember for me', null, { list: true }],
  ['what do you know about me', null, { list: true }],

  // forget, only when the phrase names memory
  ['forget that I handle Anaheim', null, { forget: 'I handle Anaheim' }],
  ['forget what I said about Anaheim', null, { forget: 'Anaheim' }],
  ['forget everything I told you about Art\'s phone', null, { forget: 'Art\'s phone' }],
  ['forget my note about Art\'s phone', null, { forget: 'Art\'s phone' }],
  ['delete the memory about Garden Grove.', null, { forget: 'Garden Grove' }],
  ['remove that fact about Oak St.', null, { forget: 'Oak St' }],
  ['forget my note about deliveries to Anaheim', null, { forget: 'deliveries to Anaheim' }],

  // change, the old text may contain " to "
  ['change my note about Art\'s phone to 714 555 0100', null, { change: { from: 'Art\'s phone', to: '714 555 0100' } }],
  ['update the note about Anaheim to say Garden Grove', null, { change: { from: 'Anaheim', to: 'Garden Grove' } }],
  ['correct my memory about the gate code to say 4471', null, { change: { from: 'the gate code', to: '4471' } }],
  ['change my note about deliveries to Anaheim to say deliveries go to Garden Grove', null,
    { change: { from: 'deliveries to Anaheim', to: 'deliveries go to Garden Grove' } }],

  // remember (stored as a fact for the speaker)
  ['Remember I need to buy chairs for the office', null, { text: 'I need to buy chairs for the office', scope: 'me' }],
  ['remember that Art prefers texts', null, { text: 'Art prefers texts', scope: 'me' }],

  // ordinary talk from the existing voice memory test, plus contract nulls: never a request
  ['I like that', null, null],
  ['never mind', null, null],
  ['call me back later', null, null],
  ['always', null, null],
  ['what do you know about Lacy Construction', null, null],
  ['Remember to call Art', null, null],
  ['I prefer the second one', null, null],
  ['do you remember the Main St job?', null, null],
  ['forget about the Lacy job', null, null],
  ['forget the Lacy job', null, null],
  ['forget Art\'s email', null, null],
  ['forget Art\'s address', null, null],
  ['forget what I said about it', null, null],
  ['change the Lacy job to won', null, null],
  ['change the price to 500', null, null],
  ['remove the second line', null, null],

  // construction office talk: jobs, change orders, emails, texts, prices, scheduling, forget about ...
  ['send Art the revised change order for the Lacy job', null, null],
  ['what is the price on 2x6 framing lumber this week', null, null],
  ['move the Hernandez drywall crew to Thursday', null, null],
  ['did the inspector call back about the Main St permit', null, null],
  ['draft an email to the owner about the schedule slip', null, null],
  ['text Bobby that the dumpster arrives at seven', null, null],
  ['how many change orders are open on Anaheim', null, null],
  ['what is the total on estimate twelve', null, null],
  ['forget about the Hernandez invoice', null, null],
  ['forget about the roof bid for now', null, null],
  ['forget about the Oak St permit', null, null],
  ['forget the change order for the roof', null, null],
  ['schedule the demo crew for Monday morning', null, null],
  ['add a line for hauling to the bid', null, null],
  ['what is left on the Garden Grove submittal list', null, null],
  ['mark the Lacy job as won', null, null],
  ['change the Lacy job status to lost', null, null],
  ['remove the second line from the proposal', null, null],
  ['email the RFI to the architect today', null, null],
  ['is the concrete pour still on for tomorrow', null, null],
  ['what is the crew size on the Anaheim tear out', null, null],
  ['call the sub about the framing delay', null, null],
  ['what time is the site walk on Friday', null, null],
  ['text the foreman the new delivery window', null, null],
  ['log the hours for the demo crew', null, null],
  ['what did Art say about the change order', null, null],
  ['the dumpster rental price is four hundred', null, null],

  // speech to text: no punctuation, lower case, "um" or "hey Jose" at the start
  ['hey jose forget that I handle anaheim', null, { forget: 'I handle anaheim' }],
  ['hey jose forget my note about art s phone', null, { forget: 'art s phone' }],
  ['hey jose what do you remember about me', null, { list: true }],
  ['hey jose change my note about deliveries to anaheim to say garden grove', null,
    { change: { from: 'deliveries to anaheim', to: 'garden grove' } }],
  ['hey jose remember I need to buy chairs for the office', null, { text: 'I need to buy chairs for the office', scope: 'me' }],
  ['um forget my note about art s phone', null, { forget: 'art s phone' }],
  ['um what do you remember about me', null, { list: true }],
  ['um forget that I handle anaheim', null, { forget: 'I handle anaheim' }],
  ['um send art the revised change order for the lacy job', null, null],
  ['hey jose forget about the lacy job', null, null],
  ['um change the price to 500', null, null],
];

for (const [text, lastNote, want] of CASES) {
  test(`memoryRequest(${JSON.stringify(text)}, ${JSON.stringify(lastNote)})`, () => {
    assert.deepEqual(memoryRequest(text, lastNote), want);
  });
}

test('"forget that" plus work on the call is not a memory request', () => {
  for (const text of ['forget that last change order', 'forget that one', 'forget that email', 'Forget that job for now', 'forget that bid']) assert.equal(memoryRequest(text), null, text);
});

test('a note on a job record belongs to the Desk, not to memory', () => {
  for (const text of ['Change the note on the Lacy estimate to say Tuesday start', 'Delete the note about the crane rental from the Lacy estimate', 'remove the note about plywood on the change order', 'Delete the note for the Vermont job']) assert.equal(memoryRequest(text), null, text);
  assert.deepEqual(memoryRequest('delete my note about the crane rental'), { forget: 'the crane rental' });
});
