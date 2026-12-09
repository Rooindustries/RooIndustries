export const tourneyResults = Object.freeze({
  event: "6v6 Legacy Series",
  game: "Overwatch",
  dates: "August 15–16, 2026",
  champion: "GetSkii’d",
  runnerUp: "Rents Due",
  third: "FerociousFurrys",
  finalScore: [4, 1],
});

export const tourneyFaqItems = Object.freeze([
  Object.freeze({
    question: "Who won the Roo Industries 6v6 Legacy Series?",
    answer: `GetSkii'd won the Roo Industries ${tourneyResults.event} ${tourneyResults.game} creator tournament (${tourneyResults.dates}).`,
  }),
  Object.freeze({
    question: "What was the 6v6 Legacy Series grand final score?",
    answer: `GetSkii'd defeated ${tourneyResults.runnerUp} ${tourneyResults.finalScore[0]}–${tourneyResults.finalScore[1]} in the grand final.`,
  }),
  Object.freeze({
    question: "Which teams finished in the top three?",
    answer: `GetSkii'd placed first, ${tourneyResults.runnerUp} finished second, and ${tourneyResults.third} took third.`,
  }),
]);
