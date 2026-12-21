import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScorepanel, askLiveMatch } from '../src/liveMatches.js';

const fixture = {
  scores: [{
    leagues: [{ id: '8044', name: 'Big Bash League' }],
    events: [
      {
        id: '1', name: 'Stars v Heat', shortName: 'STA v HEA', date: '2026-12-21T08:15Z',
        status: { summary: 'Heat need 32 from 36 balls', type: { state: 'in', detail: 'Live' } },
        competitions: [{
          venue: { fullName: 'Junction Oval' },
          competitors: [
            { team: { id: '1', displayName: 'Melbourne Stars', abbreviation: 'STA' }, score: '149', winner: 'false', linescores: [] },
            { team: { id: '2', displayName: 'Brisbane Heat', abbreviation: 'HEA' }, score: '118/5 (13.6/20 ov)', winner: 'false', linescores: [] },
          ],
        }],
      },
      {
        id: '2', name: 'A v B', date: '2026-12-22T08:15Z',
        status: { summary: '', type: { state: 'pre', detail: 'Scheduled' } },
        competitions: [{ competitors: [
          { team: { displayName: 'A' }, score: '' }, { team: { displayName: 'B' }, score: '' },
        ] }],
      },
    ],
  }],
};

test('normalizes ESPN scorepanel, live first', () => {
  const matches = normalizeScorepanel(fixture);
  assert.equal(matches.length, 2);
  assert.equal(matches[0].id, 'espn-1');
  assert.equal(matches[0].state, 'live');
  assert.equal(matches[0].series, 'Big Bash League');
  assert.equal(matches[0].teams[1].score, '118/5 (13.6/20 ov)');
  assert.equal(matches[1].state, 'upcoming');
});

test('ask answers from live data and refuses the rest', () => {
  const [match] = normalizeScorepanel(fixture);
  assert.match(askLiveMatch('What is the score?', match), /118\/5/);
  assert.match(askLiveMatch('Where is it played?', match), /Junction Oval/);
  assert.match(askLiveMatch('Who scored the most runs?', match), /can't answer/);
});
