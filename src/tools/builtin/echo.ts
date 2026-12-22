import { z } from "zod";
import { defineTool } from "../types.js";

const echoParametersSchema = z.object({
  text: z.string().describe("The text to echo back verbatim."),
});

export const echoTool = defineTool({
  name: "echo",
  description: "Return the supplied text verbatim. Useful for verifying tool execution.",
  parameters: echoParametersSchema,
  riskLevel: "read_only",
  harmlessDemo: true,
  execute(input) {
    return input.text;
  },
});
