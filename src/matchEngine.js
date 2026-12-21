import { oversDisplay, runRate } from './util.js';

export const TEAMS = {
  India: {
    short: 'IND',
    players: ['Rohit Sharma', 'Shubman Gill', 'Virat Kohli', 'Shreyas Iyer', 'KL Rahul',
      'Hardik Pandya', 'Rishabh Pant', 'Axar Patel', 'Kuldeep Yadav', 'Jasprit Bumrah', 'Mohammed Siraj'],
    bowlers: ['Jasprit Bumrah', 'Mohammed Siraj', 'Kuldeep Yadav', 'Axar Patel', 'Hardik Pandya'],
  },
  Australia: {
    short: 'AUS',
    players: ['Travis Head', 'Jake Fraser-McGurk', 'Mitchell Marsh', 'Glenn Maxwell', 'Marcus Stoinis',
      'Tim David', 'Matthew Wade', 'Pat Cummins', 'Mitchell Starc', 'Adam Zampa', 'Josh Hazlewood'],
    bowlers: ['Mitchell Starc', 'Josh Hazlewood', 'Adam Zampa', 'Pat Cummins', 'Glenn Maxwell'],
  },
};

export const MAX_OVERS = 20;
export const MAX_LEGAL_BALLS = MAX_OVERS * 6;

export function createInitialState(id = 'demo') {
  const now = new Date().toISOString();
  return {
    id,
    cycle: 1,
    status: 'live', // live | innings_break | complete
    innings: 1,
    battingTeam: 'India',
    bowlingTeam: 'Australia',
    score: 0,
    wickets: 0,
    legalBalls: 0,
    strikerIdx: 0,
    nonStrikerIdx: 1,
    nextBatterIdx: 2,
    bowlerIdx: 0,
    overStarted: false,
    overRuns: 0,
    deliveriesInOver: 0,
    overBallLabels: [],
    target: null,
    firstInningsScore: null,
    result: null,
    batterStats: {},
    bowlerStats: {},
    overHistory: [], // {innings, over, runs}
    inningsBoundaries: 0,
    inningsExtras: 0,
    summaries: [],
    lastSeq: 0,
    paused: false,
    createdAt: now,
    updatedAt: now,
  };
}

function batterKey(state, name) { return `${state.innings}:${state.battingTeam}:${name}`; }
function bowlerKey(state, name) { return `${state.innings}:${state.bowlingTeam}:${name}`; }

export function strikerName(state) { return TEAMS[state.battingTeam].players[state.strikerIdx]; }
export function nonStrikerName(state) { return TEAMS[state.battingTeam].players[state.nonStrikerIdx]; }
export function bowlerName(state) { return TEAMS[state.bowlingTeam].bowlers[state.bowlerIdx]; }

function ensureBatter(state, name) {
  const key = batterKey(state, name);
  if (!state.batterStats[key]) {
    state.batterStats[key] = {
      name, team: state.battingTeam, innings: state.innings,
      runs: 0, balls: 0, fours: 0, sixes: 0, out: false,
    };
  }
  return state.batterStats[key];
}

function ensureBowler(state, name) {
  const key = bowlerKey(state, name);
  if (!state.bowlerStats[key]) {
    state.bowlerStats[key] = {
      name, team: state.bowlingTeam, innings: state.innings,
      balls: 0, runs: 0, wickets: 0,
    };
  }
  return state.bowlerStats[key];
}

/** Weighted T20-ish outcome table. Runs = total team runs added by the delivery. */
export function randomOutcome(rng = Math.random) {
  const roll = rng();
  const table = [
    [0.030, () => ({ runs: 1, batRuns: 0, extraType: 'wide', wicket: false })],
    [0.045, () => ({ runs: 1 + pick(rng, [0, 0, 1, 2, 4]), batRuns: 0, extraType: 'no-ball', wicket: false })],
    [0.090, () => ({ runs: 0, batRuns: 0, extraType: null, wicket: true, dismissal: pick(rng, ['bowled', 'caught', 'lbw', 'caught', 'bowled']) })],
    [0.410, () => ({ runs: 0, batRuns: 0, extraType: null, wicket: false })],
    [0.750, () => ({ runs: 1, batRuns: 1, extraType: null, wicket: false })],
    [0.840, () => ({ runs: 2, batRuns: 2, extraType: null, wicket: false })],
    [0.850, () => ({ runs: 3, batRuns: 3, extraType: null, wicket: false })],
    [0.940, () => ({ runs: 4, batRuns: 4, extraType: null, wicket: false })],
    [1.001, () => ({ runs: 6, batRuns: 6, extraType: null, wicket: false })],
  ];
  for (const [limit, make] of table) {
    if (roll < limit) {
      const outcome = make();
      if (outcome.extraType === 'no-ball') outcome.batRuns = outcome.runs - 1;
      return outcome;
    }
  }
  return { runs: 1, batRuns: 1, extraType: null, wicket: false };
}

function pick(rng, arr) { return arr[Math.floor(rng() * arr.length)]; }

/** Normalise an admin-supplied deterministic ball, e.g. {runs:4} or {wicket:true} or {extraType:'wide'}. */
export function normalizeCustomOutcome(input = {}) {
  const extraType = input.extraType || input.extra || null;
  if (extraType && !['wide', 'no-ball'].includes(extraType)) {
    throw new Error("extraType must be 'wide' or 'no-ball'");
  }
  const wicket = Boolean(input.wicket);
  let runs = input.runs;
  let batRuns = input.batRuns;
  if (extraType === 'wide') {
    runs = runs ?? 1;
    batRuns = 0;
  } else if (extraType === 'no-ball') {
    batRuns = batRuns ?? Math.max(0, (runs ?? 1) - 1);
    runs = 1 + batRuns;
  } else {
    runs = runs ?? (wicket ? 0 : 1);
    batRuns = batRuns ?? runs;
  }
  if (!Number.isInteger(runs) || runs < 0 || runs > 12) throw new Error('runs must be an integer between 0 and 12');
  if (!Number.isInteger(batRuns) || batRuns < 0 || batRuns > runs) throw new Error('batRuns must be an integer no greater than runs');
  return {
    runs, batRuns, extraType, wicket,
    dismissal: wicket ? (input.dismissal || 'bowled') : undefined,
  };
}

export function ballLabel(outcome) {
  if (outcome.wicket) return 'W';
  if (outcome.extraType === 'wide') return outcome.runs > 1 ? `${outcome.runs}wd` : 'wd';
  if (outcome.extraType === 'no-ball') return outcome.batRuns > 0 ? `nb+${outcome.batRuns}` : 'nb';
  return String(outcome.runs);
}

function buildSummary(state) {
  const batters = Object.values(state.batterStats)
    .filter((b) => b.innings === state.innings)
    .sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  const bowlers = Object.values(state.bowlerStats)
    .filter((b) => b.innings === state.innings)
    .sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
  const overs = state.overHistory.filter((o) => o.innings === state.innings);
  const biggestOver = overs.slice().sort((a, b) => b.runs - a.runs)[0];
  const top = batters[0];
  const best = bowlers[0];
  const highlights = [
    top ? `${top.name} top-scored with ${top.runs} off ${top.balls} balls (${top.fours} fours, ${top.sixes} sixes).`
      : 'No batter faced a ball in this innings.',
    best ? `${best.name} was the pick of the bowlers with ${best.wickets}/${best.runs} from ${oversDisplay(best.balls)} overs.`
      : 'No bowler completed a delivery in this innings.',
    biggestOver
      ? `The biggest over was over ${biggestOver.over}, worth ${biggestOver.runs} runs; the innings produced ${state.inningsBoundaries} boundaries and ${state.inningsExtras} extras.`
      : `The innings produced ${state.inningsBoundaries} boundaries and ${state.inningsExtras} extras.`,
  ];
  return {
    cycle: state.cycle,
    innings: state.innings,
    team: state.battingTeam,
    score: state.score,
    wickets: state.wickets,
    overs: oversDisplay(state.legalBalls),
    highlights,
    generatedAt: new Date().toISOString(),
  };
}

function chooseNextBowler(state) {
  const attack = TEAMS[state.bowlingTeam].bowlers;
  for (let step = 1; step <= attack.length; step += 1) {
    const idx = (state.bowlerIdx + step) % attack.length;
    if (idx === state.bowlerIdx) continue;
    const stats = state.bowlerStats[bowlerKey(state, attack[idx])];
    if (!stats || stats.balls < 24) { // max 4 overs per bowler in a T20
      state.bowlerIdx = idx;
      return;
    }
  }
}

/**
 * Apply one delivery to the state (mutates it) and describe what happened.
 * Legal-ball accounting lives here and nowhere else: wides and no-balls add
 * runs but never advance legalBalls, so overs and run rate stay correct.
 */
export function applyBall(state, outcome) {
  const innings = state.innings;
  const overNumber = Math.min(MAX_OVERS, Math.floor(state.legalBalls / 6) + 1);
  const batter = strikerName(state);
  const bowler = bowlerName(state);
  const legal = !outcome.extraType;
  const label = ballLabel(outcome);

  state.overStarted = true;
  state.deliveriesInOver += 1;
  const deliveryInOver = state.deliveriesInOver;
  state.overBallLabels.push(label);
  state.score += outcome.runs;
  state.overRuns += outcome.runs;
  if (outcome.extraType) state.inningsExtras += outcome.runs;
  if (outcome.batRuns === 4 || outcome.batRuns === 6) state.inningsBoundaries += 1;

  const batterStats = ensureBatter(state, batter);
  if (outcome.extraType !== 'wide') batterStats.balls += 1;
  batterStats.runs += outcome.batRuns;
  if (outcome.batRuns === 4) batterStats.fours += 1;
  if (outcome.batRuns === 6) batterStats.sixes += 1;

  const bowlerStats = ensureBowler(state, bowler);
  bowlerStats.runs += outcome.runs;
  if (legal) {
    state.legalBalls += 1;
    bowlerStats.balls += 1;
  }
  if (outcome.wicket) {
    state.wickets += 1;
    batterStats.out = true;
    if (outcome.dismissal !== 'run out') bowlerStats.wickets += 1;
  }

  // Strike rotation: batters cross on odd bat runs (plus any extra wide runs).
  const crossing = outcome.batRuns + (outcome.extraType === 'wide' ? outcome.runs - 1 : 0);
  if (!outcome.wicket && crossing % 2 === 1) {
    [state.strikerIdx, state.nonStrikerIdx] = [state.nonStrikerIdx, state.strikerIdx];
  }
  if (outcome.wicket && state.wickets < 10) {
    state.strikerIdx = state.nextBatterIdx;
    state.nextBatterIdx += 1;
    ensureBatter(state, strikerName(state));
  }

  const overComplete = legal && state.legalBalls % 6 === 0;
  const inningsEnded = state.wickets >= 10
    || state.legalBalls >= MAX_LEGAL_BALLS
    || (state.innings === 2 && state.target !== null && state.score >= state.target);

  let completedOver = null;
  let summary = null;
  if (overComplete || inningsEnded) {
    completedOver = { innings, over: overNumber, runs: state.overRuns };
    state.overHistory.push(completedOver);
  }

  if (inningsEnded) {
    summary = buildSummary(state);
    state.summaries.push(summary);
    if (state.innings === 1) {
      state.firstInningsScore = state.score;
      state.target = state.score + 1;
      state.status = 'innings_break';
    } else {
      state.status = 'complete';
      if (state.score >= state.target) {
        state.result = `${state.battingTeam} won by ${10 - state.wickets} wickets`;
      } else if (state.score === state.target - 1) {
        state.result = 'Match tied';
      } else {
        state.result = `${state.bowlingTeam} won by ${state.target - 1 - state.score} runs`;
      }
    }
  } else if (overComplete) {
    [state.strikerIdx, state.nonStrikerIdx] = [state.nonStrikerIdx, state.strikerIdx];
    chooseNextBowler(state);
    state.overStarted = false;
    state.overRuns = 0;
    state.deliveriesInOver = 0;
    state.overBallLabels = [];
  }

  state.updatedAt = new Date().toISOString();

  return {
    innings,
    over: overNumber,
    overIndex: overNumber - 1,
    ballInOver: legal ? ((state.legalBalls - 1) % 6) + 1 : (state.legalBalls % 6) + 1,
    deliveryInOver,
    legal,
    runs: outcome.runs,
    batRuns: outcome.batRuns,
    extraRuns: outcome.runs - outcome.batRuns,
    extraType: outcome.extraType,
    wicket: outcome.wicket,
    dismissal: outcome.wicket ? (outcome.dismissal || 'bowled') : null,
    batter,
    bowler,
    battingTeam: state.battingTeam,
    bowlingTeam: state.bowlingTeam,
    label,
    score: state.score,
    wickets: state.wickets,
    legalBalls: state.legalBalls,
    overs: oversDisplay(state.legalBalls),
    runRate: runRate(state.score, state.legalBalls),
    overComplete,
    inningsEnded,
    completedOver,
    summary,
  };
}

/** Move from innings break into innings 2. Called just before the next ball. */
export function startSecondInnings(state) {
  const target = state.target;
  const firstInningsScore = state.firstInningsScore;
  [state.battingTeam, state.bowlingTeam] = [state.bowlingTeam, state.battingTeam];
  state.innings = 2;
  state.status = 'live';
  state.score = 0;
  state.wickets = 0;
  state.legalBalls = 0;
  state.strikerIdx = 0;
  state.nonStrikerIdx = 1;
  state.nextBatterIdx = 2;
  state.bowlerIdx = 0;
  state.overStarted = false;
  state.overRuns = 0;
  state.deliveriesInOver = 0;
  state.overBallLabels = [];
  state.inningsBoundaries = 0;
  state.inningsExtras = 0;
  state.target = target;
  state.firstInningsScore = firstInningsScore;
  state.updatedAt = new Date().toISOString();
}

/** Start a fresh demo match. lastSeq is preserved so sequence numbers never go backwards. */
export function startNewCycle(state) {
  const fresh = createInitialState(state.id);
  fresh.cycle = state.cycle + 1;
  fresh.lastSeq = state.lastSeq;
  fresh.createdAt = state.createdAt;
  fresh.paused = state.paused;
  return fresh;
}

/** The next over fans can predict, or null when no over remains to predict. */
export function nextPredictionFor(state) {
  if (state.status === 'complete') return null;
  if (state.status === 'innings_break') return { innings: 2, over: 1 };
  const completedOvers = Math.floor(state.legalBalls / 6);
  if (!state.overStarted) {
    return completedOvers < MAX_OVERS ? { innings: state.innings, over: completedOvers + 1 } : null;
  }
  const currentOver = completedOvers + 1;
  return currentOver < MAX_OVERS ? { innings: state.innings, over: currentOver + 1 } : null;
}

function batterCard(state, name) {
  const stats = state.batterStats[batterKey(state, name)]
    || { name, team: state.battingTeam, innings: state.innings, runs: 0, balls: 0, fours: 0, sixes: 0, out: false };
  return {
    ...stats,
    strikeRate: stats.balls ? Math.round((stats.runs / stats.balls) * 10000) / 100 : 0,
  };
}

export function publicMatch(state) {
  const completedOvers = Math.floor(state.legalBalls / 6);
  const ballsRemaining = state.innings === 2 ? MAX_LEGAL_BALLS - state.legalBalls : null;
  const runsNeeded = state.innings === 2 && state.target !== null
    ? Math.max(0, state.target - state.score) : null;
  const bowler = bowlerName(state);
  const bowlerStats = state.bowlerStats[bowlerKey(state, bowler)]
    || { name: bowler, team: state.bowlingTeam, innings: state.innings, balls: 0, runs: 0, wickets: 0 };
  return {
    id: state.id,
    cycle: state.cycle,
    status: state.status,
    innings: state.innings,
    battingTeam: state.battingTeam,
    bowlingTeam: state.bowlingTeam,
    teams: [state.battingTeam, state.bowlingTeam],
    score: state.score,
    wickets: state.wickets,
    legalBalls: state.legalBalls,
    overs: oversDisplay(state.legalBalls),
    oversCompleted: completedOvers,
    currentOver: Math.min(MAX_OVERS, completedOvers + 1),
    overStarted: state.overStarted,
    overRuns: state.overRuns,
    recentBallLabels: [...state.overBallLabels],
    runRate: runRate(state.score, state.legalBalls),
    target: state.target,
    firstInningsScore: state.firstInningsScore,
    runsNeeded,
    ballsRemaining,
    requiredRunRate: runsNeeded !== null && ballsRemaining > 0
      ? Math.round((runsNeeded / (ballsRemaining / 6)) * 100) / 100 : null,
    striker: batterCard(state, strikerName(state)),
    nonStriker: batterCard(state, nonStrikerName(state)),
    bowler: { ...bowlerStats, overs: oversDisplay(bowlerStats.balls) },
    nextPrediction: nextPredictionFor(state),
    result: state.result,
    summaries: state.summaries,
    inningsSummary: state.summaries[state.summaries.length - 1] || null,
    batterStats: Object.values(state.batterStats).sort((a, b) => b.runs - a.runs),
    bowlerStats: Object.values(state.bowlerStats)
      .map((b) => ({ ...b, overs: oversDisplay(b.balls) }))
      .sort((a, b) => b.wickets - a.wickets || a.runs - b.runs),
    lastSeq: state.lastSeq,
    paused: state.paused,
    updatedAt: state.updatedAt,
  };
}
