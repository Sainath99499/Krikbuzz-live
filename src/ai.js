import { oversDisplay, runRate } from './util.js';
import { publicMatch } from './matchEngine.js';

/**
 * AI layer with a hard grounding rule:
 *  - Commentary and answers are first produced deterministically from stored
 *    ball/match data only. That path never blocks and never invents a number.
 *  - If an LLM key is configured (Groq / OpenRouter / Gemini / any
 *    OpenAI-compatible endpoint), the model may only *rephrase* those grounded
 *    facts. Its output is validated — any number (or, for Ask, any name) that
 *    was not in the facts rejects the rewrite and we keep the grounded text.
 */

export function llmConfig() {
  if (process.env.LLM_API_KEY) {
    return {
      key: process.env.LLM_API_KEY,
      baseUrl: (process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
      model: process.env.LLM_MODEL || 'llama-3.3-70b-versatile',
    };
  }
  if (process.env.GROQ_API_KEY) {
    return { key: process.env.GROQ_API_KEY, baseUrl: 'https://api.groq.com/openai/v1', model: process.env.LLM_MODEL || 'llama-3.3-70b-versatile' };
  }
  if (process.env.OPENROUTER_API_KEY) {
    return { key: process.env.OPENROUTER_API_KEY, baseUrl: 'https://openrouter.ai/api/v1', model: process.env.LLM_MODEL || 'meta-llama/llama-3.3-70b-instruct:free' };
  }
  if (process.env.GEMINI_API_KEY) {
    return { key: process.env.GEMINI_API_KEY, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: process.env.LLM_MODEL || 'gemini-2.0-flash' };
  }
  return null;
}

async function callLlm(messages, { timeoutMs = 4000, maxTokens = 120, temperature = 0.6 } = {}) {
  const config = llmConfig();
  if (!config) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.key}` },
      body: JSON.stringify({ model: config.model, messages, max_tokens: maxTokens, temperature }),
    });
    if (!response.ok) return null;
    const data = await response.json();
    const text = data?.choices?.[0]?.message?.content?.trim();
    return text ? text.replace(/\s+/g, ' ') : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function numbersIn(text) {
  return (String(text).match(/\d+(?:\.\d+)?/g) || []).map((n) => String(Number(n)));
}

function numbersAreGrounded(candidate, factsText) {
  const allowed = new Set(numbersIn(factsText));
  return numbersIn(candidate).every((n) => allowed.has(n));
}

/* ---------------- Commentary ---------------- */

const TEMPLATES = {
  wicket: [
    (b) => `WICKET! ${b.bowler} strikes — ${b.batter} is ${b.dismissal}. ${b.battingTeam} are ${b.score}/${b.wickets} after ${b.overs} overs.`,
    (b) => `Gone! ${b.batter} falls to ${b.bowler}, ${b.dismissal}. The scoreboard reads ${b.score}/${b.wickets} (${b.overs} overs).`,
    (b) => `${b.bowler} breaks through! ${b.batter} departs ${b.dismissal} and ${b.battingTeam} slip to ${b.score}/${b.wickets}.`,
  ],
  four: [
    (b) => `FOUR! ${b.batter} finds the boundary off ${b.bowler}. ${b.battingTeam} move to ${b.score}/${b.wickets}.`,
    (b) => `Crunched away for four by ${b.batter}! ${b.bowler} is put under pressure at ${b.score}/${b.wickets} after ${b.overs} overs.`,
  ],
  six: [
    (b) => `SIX! ${b.batter} launches ${b.bowler} over the ropes. ${b.battingTeam} are ${b.score}/${b.wickets} after ${b.overs} overs.`,
    (b) => `Maximum! Huge hit from ${b.batter} off ${b.bowler} — ${b.score}/${b.wickets} and the crowd loves it.`,
  ],
  dot: [
    (b) => `Dot ball. ${b.bowler} keeps ${b.batter} quiet; ${b.battingTeam} stay ${b.score}/${b.wickets} after ${b.overs} overs.`,
    (b) => `No run. Tight from ${b.bowler} to ${b.batter} — ${b.score}/${b.wickets}.`,
  ],
  wide: [
    (b) => `Wide from ${b.bowler}. An extra run takes ${b.battingTeam} to ${b.score}/${b.wickets}.`,
  ],
  'no-ball': [
    (b) => `No-ball from ${b.bowler}! ${b.runs} run${b.runs === 1 ? '' : 's'} added to the total. ${b.battingTeam} ${b.score}/${b.wickets}.`,
  ],
  runs: [
    (b) => `${b.runs} run${b.runs === 1 ? '' : 's'} for ${b.batter} off ${b.bowler}. ${b.battingTeam} are ${b.score}/${b.wickets} after ${b.overs} overs.`,
    (b) => `${b.batter} works ${b.bowler} away for ${b.runs}. The score moves to ${b.score}/${b.wickets}.`,
  ],
};

/** One grounded line per ball, generated synchronously from the ball alone. */
export function fallbackCommentary(ball) {
  const kind = ball.wicket ? 'wicket'
    : ball.extraType ? ball.extraType
      : ball.batRuns === 4 ? 'four'
        : ball.batRuns === 6 ? 'six'
          : ball.runs === 0 ? 'dot' : 'runs';
  const options = TEMPLATES[kind] || TEMPLATES.runs;
  return options[Math.abs(ball.seq || 0) % options.length](ball);
}

/**
 * Optional async LLM rewrite of the grounded line. Runs off the live path:
 * the ball is broadcast first with fallbackCommentary, and a validated
 * rewrite (if any) arrives later as a separate commentary event.
 */
export async function enhanceCommentary(ball) {
  const grounded = fallbackCommentary(ball);
  const facts = [
    `batter=${ball.batter}`, `bowler=${ball.bowler}`, `battingTeam=${ball.battingTeam}`,
    `runs=${ball.runs}`, `wicket=${ball.wicket}`, `dismissal=${ball.dismissal || 'none'}`,
    `extra=${ball.extraType || 'none'}`, `score=${ball.score}/${ball.wickets}`,
    `overs=${ball.overs}`, `over=${ball.over}`,
  ].join(', ');
  const candidate = await callLlm([
    {
      role: 'system',
      content: 'You are a cricket commentator. Rewrite the line in one vivid sentence using ONLY the facts given. '
        + 'Never add any number, name or event that is not in the facts. Reply with the sentence only.',
    },
    { role: 'user', content: `Facts: ${facts}\nLine: ${grounded}` },
  ], { timeoutMs: 4000, maxTokens: 80 });
  if (!candidate || candidate.length > 240) return null;
  if (!numbersAreGrounded(candidate, `${facts} ${grounded}`)) return null;
  if (!candidate.includes(ball.batter.split(' ').pop()) && !candidate.includes(ball.bowler.split(' ').pop())) return null;
  return candidate;
}

/* ---------------- Moderation ---------------- */

const BLOCKED_WORDS = [
  'fuck', 'motherfucker', 'shit', 'bitch', 'bastard', 'asshole', 'dickhead', 'pussy', 'cunt',
  'nigger', 'nigga', 'faggot', 'retard', 'whore', 'slut',
  'chutiya', 'madarchod', 'bhenchod', 'behenchod', 'harami', 'randi', 'gandu', 'lund',
];
const BLOCKED_PATTERNS = [
  /\b(kill|murder|rape|stab|shoot)\s+(you|u|him|her|them)\b/,
  /\bi\s*(will|'ll|am going to)\s+(kill|hurt|beat|find)\s+(you|u)\b/,
  /\b(you|u)\s+(are|r|re)?\s*(an?\s+)?(idiot|moron|stupid|loser|trash|useless|pathetic)\b/,
  /\bshut\s+up\s+(idiot|moron|stupid|bitch)\b/,
  /\b(go\s+die|kill\s+yourself|kys)\b/,
];

function normalizeForModeration(text) {
  return text.toLowerCase()
    .replace(/[@4]/g, 'a').replace(/\$/g, 's').replace(/0/g, 'o')
    .replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/5/g, 's')
    .replace(/(.)\1{2,}/g, '$1$1');
}

/** Fast local classifier: profanity, slurs, threats and targeted harassment. */
export function moderateLocally(text) {
  const normalized = normalizeForModeration(text);
  const squashed = normalized.replace(/[^a-z]/g, '');
  for (const word of BLOCKED_WORDS) {
    if (new RegExp(`\\b${word}`).test(normalized) || squashed.includes(word)) {
      return { blocked: true, reason: 'abusive language' };
    }
  }
  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(normalized)) return { blocked: true, reason: 'abusive language' };
  }
  return { blocked: false };
}

/**
 * Moderation decision. The local classifier always runs (instant, offline).
 * If LLM_MODERATION=true and a key is configured, the model gets a second
 * look with a tight timeout; a timeout or error falls back to the local call.
 */
export async function moderateChat(text) {
  const local = moderateLocally(text);
  if (local.blocked) return local;
  if (process.env.LLM_MODERATION === 'true' && llmConfig()) {
    const verdict = await callLlm([
      {
        role: 'system',
        content: 'You moderate a cricket fan chat. Reply with exactly BLOCK if the message contains abuse, '
          + 'harassment, hate speech, threats or profanity aimed at a person; otherwise reply ALLOW. '
          + 'Cricket criticism and banter about play are allowed.',
      },
      { role: 'user', content: text.slice(0, 500) },
    ], { timeoutMs: 1500, maxTokens: 5, temperature: 0 });
    if (verdict && /^block/i.test(verdict)) return { blocked: true, reason: 'abusive language' };
  }
  return { blocked: false };
}

/* ---------------- Ask the match ---------------- */

const REFUSAL = "I can't answer that from the stored match data. "
  + 'Try asking about the score, top scorer, best bowler, run rate, target, boundaries or the prediction leaderboard.';

function aggregateBatters(state) {
  const byPlayer = new Map();
  for (const b of Object.values(state.batterStats)) {
    const key = `${b.team}:${b.name}`;
    const agg = byPlayer.get(key) || { name: b.name, team: b.team, runs: 0, balls: 0, fours: 0, sixes: 0 };
    agg.runs += b.runs; agg.balls += b.balls; agg.fours += b.fours; agg.sixes += b.sixes;
    byPlayer.set(key, agg);
  }
  return [...byPlayer.values()];
}

function aggregateBowlers(state) {
  const byPlayer = new Map();
  for (const b of Object.values(state.bowlerStats)) {
    const key = `${b.team}:${b.name}`;
    const agg = byPlayer.get(key) || { name: b.name, team: b.team, balls: 0, runs: 0, wickets: 0 };
    agg.balls += b.balls; agg.runs += b.runs; agg.wickets += b.wickets;
    byPlayer.set(key, agg);
  }
  return [...byPlayer.values()];
}

/**
 * Answer strictly from stored data. `balls` must be the current cycle's balls.
 * Anything the data cannot support gets a refusal, never a guessed number.
 */
export function answerFromData(question, state, balls, leaderboard = []) {
  const q = String(question || '').toLowerCase();
  const match = publicMatch(state);
  const batters = aggregateBatters(state).sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  const bowlers = aggregateBowlers(state).sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);

  if (/\b(weather|rain|pitch report|venue|stadium|toss|umpire|bet|betting|odds|salary|age|born|history|last year|world cup|ipl)\b/.test(q)) {
    return REFUSAL;
  }
  if (/\b(who will win|who is going to win|predict the winner|final result will)\b/.test(q)) {
    if (match.innings === 2 && match.status === 'live') {
      return `The stored data can't determine the winner yet. ${match.battingTeam} need ${match.runsNeeded} runs `
        + `from ${match.ballsRemaining} balls (required run rate ${match.requiredRunRate}) at ${match.score}/${match.wickets}.`;
    }
    return `The stored data can't determine the winner yet. ${match.battingTeam} are ${match.score}/${match.wickets} `
      + `after ${match.overs} overs in innings ${match.innings}.`;
  }
  if (/\b(top scorer|highest scorer|most runs|leading run|who.*scored the most)\b/.test(q)) {
    if (!batters.length || batters[0].balls === 0) return 'No batter has faced a ball yet in this match, so there is no top scorer in the stored data.';
    const top = batters[0];
    const tied = batters.filter((b) => b.runs === top.runs && b.name !== top.name);
    const tieText = tied.length ? ` Tied with ${tied.map((b) => b.name).join(', ')} on ${top.runs} runs.` : '';
    return `${top.name} (${top.team}) is the top scorer with ${top.runs} runs off ${top.balls} balls `
      + `(${top.fours} four${top.fours === 1 ? '' : 's'}, ${top.sixes} six${top.sixes === 1 ? '' : 'es'}).${tieText}`;
  }
  if (/\b(top wicket|most wickets|best bowler|leading wicket|who.*taken the most wickets)\b/.test(q)) {
    if (!bowlers.length || bowlers[0].balls === 0) return 'No bowler has bowled a ball yet in this match, so there is no leading wicket-taker in the stored data.';
    const top = bowlers[0];
    return `${top.name} (${top.team}) leads the bowling with ${top.wickets} wicket${top.wickets === 1 ? '' : 's'} `
      + `for ${top.runs} runs from ${oversDisplay(top.balls)} overs.`;
  }
  if (/\b(most sixes|how many sixes)\b/.test(q)) {
    const sorted = [...batters].sort((a, b) => b.sixes - a.sixes);
    if (!sorted.length) return REFUSAL;
    return `${sorted[0].name} has hit the most sixes: ${sorted[0].sixes}.`;
  }
  if (/\b(most fours|how many fours)\b/.test(q)) {
    const sorted = [...batters].sort((a, b) => b.fours - a.fours);
    if (!sorted.length) return REFUSAL;
    return `${sorted[0].name} has hit the most fours: ${sorted[0].fours}.`;
  }
  if (/\b(boundaries|how many boundaries)\b/.test(q)) {
    const fours = balls.filter((b) => b.batRuns === 4).length;
    const sixes = balls.filter((b) => b.batRuns === 6).length;
    return `This match has seen ${fours + sixes} boundaries so far: ${fours} four${fours === 1 ? '' : 's'} and ${sixes} six${sixes === 1 ? '' : 'es'}.`;
  }
  if (/\b(extras|wides|no-?balls)\b/.test(q)) {
    const wides = balls.filter((b) => b.extraType === 'wide');
    const noBalls = balls.filter((b) => b.extraType === 'no-ball');
    const extraRuns = balls.reduce((sum, b) => sum + (b.extraRuns || 0), 0);
    return `There have been ${extraRuns} extra runs: ${wides.length} wide${wides.length === 1 ? '' : 's'} `
      + `and ${noBalls.length} no-ball${noBalls.length === 1 ? '' : 's'}.`;
  }
  if (/\b(biggest over|most expensive over|best over)\b/.test(q)) {
    if (!state.overHistory.length) return 'No over has been completed yet in the stored data.';
    const biggest = [...state.overHistory].sort((a, b) => b.runs - a.runs)[0];
    return `The biggest completed over was over ${biggest.over} of innings ${biggest.innings}, worth ${biggest.runs} runs.`;
  }
  if (/\b(target|need|needed|required|chase|equation)\b/.test(q)) {
    if (match.innings === 1) {
      return match.status === 'innings_break'
        ? `${match.bowlingTeam} need ${match.target} runs to win after ${match.battingTeam} scored ${match.firstInningsScore}.`
        : `There is no target yet — ${match.battingTeam} are batting first and are ${match.score}/${match.wickets} after ${match.overs} overs.`;
    }
    if (match.status === 'complete') return match.result ? `The match is complete: ${match.result}.` : REFUSAL;
    return `${match.battingTeam} need ${match.runsNeeded} runs from ${match.ballsRemaining} balls `
      + `(required run rate ${match.requiredRunRate}) chasing ${match.target}. They are ${match.score}/${match.wickets} after ${match.overs} overs.`;
  }
  if (/\b(run rate|crr|rrr)\b/.test(q)) {
    const base = `${match.battingTeam}'s current run rate is ${runRate(match.score, match.legalBalls)} `
      + `(${match.score}/${match.wickets} after ${match.overs} overs).`;
    return match.requiredRunRate !== null
      ? `${base} The required run rate is ${match.requiredRunRate}.` : base;
  }
  if (/\b(who is batting|who's batting|batters|on strike|striker)\b/.test(q)) {
    return `${match.striker.name} is on strike with ${match.striker.runs} off ${match.striker.balls}; `
      + `${match.nonStriker.name} is at the other end with ${match.nonStriker.runs} off ${match.nonStriker.balls}. `
      + `${match.bowler.name} is bowling.`;
  }
  if (/\b(who is bowling|bowler)\b/.test(q)) {
    return `${match.bowler.name} is bowling for ${match.bowlingTeam} and has ${match.bowler.wickets}/${match.bowler.runs} `
      + `from ${match.bowler.overs} overs in this innings.`;
  }
  if (/\b(partnership)\b/.test(q)) {
    const inningsBalls = balls.filter((b) => b.innings === match.innings);
    let runs = 0; let deliveries = 0;
    for (let i = inningsBalls.length - 1; i >= 0; i -= 1) {
      runs += inningsBalls[i].runs; deliveries += 1;
      if (inningsBalls[i].wicket) break;
    }
    return `The current partnership between ${match.striker.name} and ${match.nonStriker.name} is worth ${runs} runs `
      + `from the last ${deliveries} recorded deliveries.`;
  }
  if (/\b(last (few )?balls|recent balls|last over)\b/.test(q)) {
    const recent = balls.slice(-6);
    if (!recent.length) return 'No balls have been recorded yet.';
    return `The last ${recent.length} deliveries were: ${recent.map((b) => b.label).join(', ')}. `
      + `${match.battingTeam} are ${match.score}/${match.wickets} after ${match.overs} overs.`;
  }
  if (/\b(leaderboard|prediction.*(leader|top|winning)|who.*leading.*prediction)\b/.test(q)) {
    if (!leaderboard.length || leaderboard[0].predictions === 0) return 'Nobody has scored prediction points yet in this match.';
    const top = leaderboard[0];
    return `${top.name} leads the prediction leaderboard with ${top.points} points from ${top.predictions} scored prediction${top.predictions === 1 ? '' : 's'}.`;
  }
  if (/\b(next over|predict)\b/.test(q)) {
    if (!match.nextPrediction) return 'There is no upcoming over left to predict in this match.';
    return `Predictions are open for over ${match.nextPrediction.over} of innings ${match.nextPrediction.innings}. `
      + 'Pick a runs bucket: 0-5, 6-10 or 11+. The exact bucket scores 10 points and an adjacent bucket scores 3.';
  }
  if (/\b(summary|highlights|innings summary)\b/.test(q)) {
    if (!match.inningsSummary) return 'No innings has finished yet, so there is no innings summary in the stored data.';
    return `Innings ${match.inningsSummary.innings} summary: ${match.inningsSummary.team} made `
      + `${match.inningsSummary.score}/${match.inningsSummary.wickets} in ${match.inningsSummary.overs} overs. `
      + match.inningsSummary.highlights.join(' ');
  }
  if (/\b(score|what.*happening|status|result|who won)\b/.test(q)) {
    if (match.status === 'complete') return `The match is complete: ${match.result}. Final score ${match.score}/${match.wickets} after ${match.overs} overs.`;
    if (match.status === 'innings_break') {
      return `${match.battingTeam} finished on ${match.firstInningsScore}/${match.wickets} after ${match.overs} overs. `
        + `${match.bowlingTeam} need ${match.target} to win.`;
    }
    return `${match.battingTeam} are ${match.score}/${match.wickets} after ${match.overs} overs in innings ${match.innings}, `
      + `scoring at ${match.runRate} runs per over.${match.target ? ` The target is ${match.target}.` : ''}`;
  }
  if (/\b(wickets|how many.*out)\b/.test(q)) {
    return `${match.battingTeam} have lost ${match.wickets} wicket${match.wickets === 1 ? '' : 's'} and are ${match.score}/${match.wickets} after ${match.overs} overs.`;
  }
  if (/\b(overs left|balls left|overs remaining)\b/.test(q)) {
    const ballsLeft = 120 - match.legalBalls;
    return `There are ${ballsLeft} legal balls left in innings ${match.innings} (${match.overs} overs bowled).`;
  }
  return REFUSAL;
}

/**
 * Ask pipeline: compute the grounded answer first; optionally let the LLM
 * rephrase it, but only accept the rewrite if every number and capitalised
 * name in it already appears in the grounded answer.
 */
export async function askMatch(question, state, balls, leaderboard = []) {
  const grounded = answerFromData(question, state, balls, leaderboard);
  if (!llmConfig() || grounded === REFUSAL) return grounded;
  const candidate = await callLlm([
    {
      role: 'system',
      content: 'Rephrase the answer naturally in at most two sentences. Preserve every number and name exactly. '
        + 'Do not add any fact. Reply with the rephrased answer only.',
    },
    { role: 'user', content: `Question: ${question}\nAnswer: ${grounded}` },
  ], { timeoutMs: 3000, maxTokens: 120, temperature: 0.3 });
  if (!candidate || candidate.length > 400) return grounded;
  if (!numbersAreGrounded(candidate, grounded)) return grounded;
  const groundedWords = new Set(grounded.split(/[^A-Za-z]+/).filter(Boolean));
  const candidateNames = candidate.split(/[^A-Za-z]+/).filter((w) => /^[A-Z][a-z]+$/.test(w));
  if (!candidateNames.every((name) => groundedWords.has(name))) return grounded;
  return candidate;
}
