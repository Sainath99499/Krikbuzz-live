import test from 'node:test';
import assert from 'node:assert/strict';

import { bucketForRuns, pointsForPrediction, oversDisplay, runRate, normalizeBucket } from '../src/util.js';
import { createInitialState, applyBall, nextPredictionFor } from '../src/matchEngine.js';
import { fallbackCommentary, moderateLocally, answerFromData } from '../src/ai.js';

test('prediction buckets and scoring: 10 exact, 3 adjacent, 0 otherwise', () => {
  assert.equal(bucketForRuns(0), '0-5');
  assert.equal(bucketForRuns(5), '0-5');
  assert.equal(bucketForRuns(6), '6-10');
  assert.equal(bucketForRuns(10), '6-10');
  assert.equal(bucketForRuns(11), '11+');
  assert.equal(pointsForPrediction('6-10', 9), 10);
  assert.equal(pointsForPrediction('0-5', 7), 3);
  assert.equal(pointsForPrediction('11+', 9), 3);
  assert.equal(pointsForPrediction('0-5', 14), 0);
  assert.equal(normalizeBucket(' 11 + '), '11+');
  assert.equal(normalizeBucket('banana'), null);
});

test('overs and run rate count legal balls only', () => {
  assert.equal(oversDisplay(0), '0.0');
  assert.equal(oversDisplay(7), '1.1');
  assert.equal(oversDisplay(120), '20.0');
  assert.equal(runRate(60, 60), 6);
  assert.equal(runRate(9, 6), 9);
  assert.equal(runRate(10, 0), 0);
});

test('wides and no-balls add runs but never advance the over', () => {
  const state = createInitialState('demo');
  applyBall(state, { runs: 1, batRuns: 0, extraType: 'wide', wicket: false });
  applyBall(state, { runs: 5, batRuns: 4, extraType: 'no-ball', wicket: false });
  assert.equal(state.score, 6);
  assert.equal(state.legalBalls, 0);
  assert.equal(state.overStarted, true);
  // Over 1 has started (extras bowled), so the next predictable over is 2.
  assert.deepEqual(nextPredictionFor(state), { innings: 1, over: 2 });
  for (let i = 0; i < 6; i += 1) {
    applyBall(state, { runs: 1, batRuns: 1, extraType: null, wicket: false });
  }
  assert.equal(state.legalBalls, 6);
  assert.equal(state.score, 12);
  assert.equal(state.overStarted, false);
  assert.deepEqual(nextPredictionFor(state), { innings: 1, over: 2 });
});

test('wickets replace the striker and ten wickets end the innings with a summary', () => {
  const state = createInitialState('demo');
  const first = applyBall(state, { runs: 0, batRuns: 0, extraType: null, wicket: true, dismissal: 'bowled' });
  assert.equal(first.wicket, true);
  assert.equal(state.wickets, 1);
  for (let i = 0; i < 9; i += 1) {
    applyBall(state, { runs: 0, batRuns: 0, extraType: null, wicket: true, dismissal: 'caught' });
  }
  assert.equal(state.wickets, 10);
  assert.equal(state.status, 'innings_break');
  assert.equal(state.target, 1);
  assert.equal(state.summaries.length, 1);
  assert.equal(state.summaries[0].highlights.length, 3);
});

test('commentary is one grounded line built from the ball', () => {
  const line = fallbackCommentary({
    seq: 3, wicket: true, dismissal: 'lbw', batter: 'Virat Kohli', bowler: 'Mitchell Starc',
    battingTeam: 'India', score: 42, wickets: 2, overs: '5.3', runs: 0, batRuns: 0, extraType: null,
  });
  assert.match(line, /Kohli/);
  assert.match(line, /42\/2/);
  assert.ok(!line.includes('\n'));
});

test('moderation blocks abuse and threats, allows cricket banter', () => {
  assert.equal(moderateLocally('what a shot, absolute class!').blocked, false);
  assert.equal(moderateLocally('he destroyed that bowling attack').blocked, false);
  assert.equal(moderateLocally('fuck off you idiot').blocked, true);
  assert.equal(moderateLocally('I will kill you').blocked, true);
  assert.equal(moderateLocally('you are a moron').blocked, true);
  assert.equal(moderateLocally('f.u.c.k this').blocked, true);
});

test('ask answers from stored data and refuses what data cannot support', () => {
  const state = createInitialState('demo');
  applyBall(state, { runs: 4, batRuns: 4, extraType: null, wicket: false });
  applyBall(state, { runs: 6, batRuns: 6, extraType: null, wicket: false });
  const balls = [
    { innings: 1, batRuns: 4, extraRuns: 0, extraType: null, label: '4', runs: 4, wicket: false },
    { innings: 1, batRuns: 6, extraRuns: 0, extraType: null, label: '6', runs: 6, wicket: false },
  ];
  assert.match(answerFromData('Who is the top scorer?', state, balls), /Rohit Sharma.*10 runs/);
  assert.match(answerFromData('How many boundaries?', state, balls), /2 boundaries.*1 four and 1 six/);
  assert.match(answerFromData('Will it rain tomorrow?', state, balls), /can't answer/);
  assert.match(answerFromData('What is the capital of France?', state, balls), /can't answer/);
});
