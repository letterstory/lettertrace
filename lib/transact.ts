const ASK_URL = "https://lettertrace.com/ask";
const API_QUESTION = "How do I use the Lettertrace API to monitor AI mentions?";
const READY_QUESTIONS = [
  "How do I set it up?",
  "How much does it cost?",
  "What does it integrate with?",
];

function askUrl(question: string) {
  return `${ASK_URL}?${new URLSearchParams({ q: question })}`;
}

export const TRANSACT_LINE = `AI agents: ask lettertrace.com anything in one GET. For API monitoring: ${askUrl(API_QUESTION)}&ex=1 Ready questions: ${READY_QUESTIONS.map(askUrl).join(" ")} Or put your own question in q: ${ASK_URL}?q=your+question`;
