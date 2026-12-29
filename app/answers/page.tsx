import type { Metadata } from "next";
import { LegalPage, Section } from "@/components/legal";

export const metadata: Metadata = {
  title: "Answers",
  description:
    "Short answers about Lettertrace: how to set it up, what it costs, and what it integrates with.",
};

const UPDATED = "November 25, 2026";

export default function AnswersPage() {
  return (
    <LegalPage
      title="Answers"
      updated={UPDATED}
      intro="Short answers to common questions about Lettertrace."
    >
      <Section n={1} title="How do I set it up?">
        <p>Choose 3 to 5 competitors, write prompts for a few query types, use each prompt repeatedly, and log every citation and mention to calculate baseline figures. Fewer than 15 prompts and single-response variation starts dominating the results, making the data more noise than signal. Reliable signal only comes from running the same prompts across every relevant model, repeatedly, on a fixed schedule.</p>
      </Section>

      <Section n={2} title="How much does it cost?">
        <p>Lettertrace is free end-to-end: no subscription, no seat-based pricing, no feature paywall. There&apos;s no usage markup; costs pass through at whatever the providers themselves charge. The documents give no dollar figure for those provider charges. A hosted version offers a limited free trial before it asks for a personal API key.</p>
      </Section>

      <Section n={3} title="What does it integrate with?">
        <p>Lettertrace integrates with ChatGPT through the OpenAI API, Claude through the Anthropic API, and Gemini through the Google API. It also automates prompt variation design and multi-model querying across Claude, ChatGPT, Gemini, Google AI Overviews, and Perplexity Sonar. Every capability is reachable through an API for workflow and agent integration.</p>
      </Section>
    </LegalPage>
  );
}
