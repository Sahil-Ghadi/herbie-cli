import { z } from "zod";
import { ToolError } from "../errors.js";
import { defineTool } from "../types.js";

const calculatorParametersSchema = z.object({
  operation: z
    .enum(["add", "subtract", "multiply", "divide", "power", "modulo"])
    .describe("Explicit arithmetic operation to execute."),
  a: z.number().finite().describe("First finite numeric operand."),
  b: z.number().finite().describe("Second finite numeric operand."),
});

export const calculatorTool = defineTool({
  name: "calculator",
  description:
    "Perform an explicit arithmetic operation (add, subtract, multiply, divide, power, modulo) on two finite numbers without evaluating arbitrary code.",
  parameters: calculatorParametersSchema,
  riskLevel: "read_only",
  harmlessDemo: true,
  execute(input, context) {
    let result: number;

    switch (input.operation) {
      case "add":
        result = input.a + input.b;
        break;
      case "subtract":
        result = input.a - input.b;
        break;
      case "multiply":
        result = input.a * input.b;
        break;
      case "divide":
        if (input.b === 0) {
          throw new ToolError("Division by zero is not allowed.", {
            code: "execution_error",
            toolName: "calculator",
            toolCallId: context.toolCallId,
          });
        }
        result = input.a / input.b;
        break;
      case "modulo":
        if (input.b === 0) {
          throw new ToolError("Modulo by zero is not allowed.", {
            code: "execution_error",
            toolName: "calculator",
            toolCallId: context.toolCallId,
          });
        }
        result = input.a % input.b;
        break;
      case "power":
        result = input.a ** input.b;
        break;
    }

    if (!Number.isFinite(result)) {
      throw new ToolError("Arithmetic operation resulted in a non-finite number.", {
        code: "execution_error",
        toolName: "calculator",
        toolCallId: context.toolCallId,
      });
    }

    // Avoid "-0" string artifacts in arithmetic output.
    return Object.is(result, -0) ? "0" : String(result);
  },
});
