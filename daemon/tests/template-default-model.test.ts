import { describe, it, expect } from "vitest";
import { PAIR_PROGRAMMER } from "../src/factory/templates/pairProgrammer/index.js";
import { RLM_CREATIVE } from "../src/factory/templates/rlmCreative/index.js";

describe("template default agent model", () => {
  it.each([
    ["pairProgrammer", PAIR_PROGRAMMER],
    ["rlmCreative", RLM_CREATIVE],
  ])("%s scaffolds an agent on claude-sonnet-5-6", (_name, templates) => {
    const out = templates.agent!("sample-agent");
    expect(out.frontmatter["model"]).toBe("claude-sonnet-5-6");
  });
});
