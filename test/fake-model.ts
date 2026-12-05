// A scripted fake model and a sample job, shared by the engine tests.
import type { Generate, GenerateRequest, Job, Role } from "../src/types.js";

export const INVENTED = "Fees were abolished in 1990.";
export const HEADINGS = ["What the fee is", "How payment works", "Where to get help"];

export const SOURCE = [
  "The service fee is 25 dollars per month. You pay the fee on the first day of each month.",
  "Students under 26 pay half the fee. If you miss a payment, a reminder is sent after 14 days.",
  "Use the [fee calculator](https://tools.org.example/calc) to see what you will pay. Compare plans on [a partner site](https://partner.example/plans).",
  ...Array.from({ length: 30 }, (_, n) => `Detail ${n + 1} of the fee rules applies to all members.`),
].join("\n\n");

export const job = (over: Partial<Job> = {}): Job => ({
  id: "fees",
  title: "Membership fees",
  sources: [{ title: "Fees", url: "https://org.example/fees", markdown: SOURCE }],
  related: [{ title: "Cancelling", path: "/guides/cancelling", description: "How to leave" }],
  ...over,
});

export interface FakeOptions {
  /** Sections whose check flags this many sentences (forces rewrites) */
  rejectSections?: string[];
  /** Throw on the nth write call (1-based), once */
  failWriteAt?: number;
  /** What the coverage check reports missing: [fact, section number] */
  coverageMissing?: [string, number][];
}

export function fakeModel(o: FakeOptions = {}) {
  const calls: GenerateRequest[] = [];
  let writes = 0;
  const generate: Generate = async (req) => {
    calls.push(req);
    const role: Role = req.role;
    if (role === "outline") {
      return JSON.stringify({ sections: HEADINGS.map((heading) => ({ heading, covers: heading, sources: [0] })) });
    }
    if (role === "write" || role === "rewrite") {
      writes++;
      if (writes === o.failWriteAt) throw new Error("API down");
      const heading = req.prompt.match(/Start with the line "## (.+)"/)?.[1];
      if (!heading) return "The service fee is 25 dollars per month. Students under 26 pay half the fee. Payments are due monthly.";
      const body = Array.from({ length: 5 }, (_, n) => `${heading} rule ${n + 1} applies to every member of the plan.`).join(" ");
      const extra = heading === HEADINGS[1] ? ` ${INVENTED} See [a blog](https://spam.example/tips) for tips.` : "";
      return `## ${heading}\n\n${body}${extra}`;
    }
    if (role === "check") {
      const checked = req.prompt.split("Text to check:")[1] ?? "";
      const heading = checked.match(/^## (.+)$/m)?.[1] ?? "";
      if (o.rejectSections?.includes(heading)) {
        return JSON.stringify({ unsupported: Array.from({ length: 5 }, (_, n) => `${heading} rule ${n + 1} applies to every member of the plan.`) });
      }
      return JSON.stringify({ unsupported: req.prompt.includes(INVENTED) ? [INVENTED] : [] });
    }
    if (role === "coverage") {
      return JSON.stringify({ missing: (o.coverageMissing ?? []).map(([fact, section]) => ({ fact, section })) });
    }
    return JSON.stringify({ corrections: [] });
  };
  return { generate, calls };
}
