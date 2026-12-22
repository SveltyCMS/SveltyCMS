/**
 * @file tests/unit/widgets/core/required-constraint.test.ts
 * @description Table-driven required/optional contract shared by the core widgets.
 *
 * Each widget keeps its own format/min/max/pattern tests; this suite pins only the
 * shared `required` behaviour: required fields reject absent/empty values, optional
 * fields accept their empty representation.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("@src/paraglide/messages", async () => (await import("../test-utils")).WIDGET_MESSAGES);
import { safeParse, type BaseIssue, type BaseSchema } from "valibot";
import DateTimeWidget from "@widgets/core/date-time";
import EmailWidget from "@widgets/core/email";
import InputWidget from "@widgets/core/input";
import NumberWidget from "@widgets/core/number";
import RadioWidget from "@widgets/core/radio";
import SelectWidget from "@widgets/core/select";
import SlugWidget from "@widgets/core/slug";
import { getSchema } from "../test-utils";

interface RequiredConstraintCase {
  name: string;
  makeSchema: (required: boolean) => BaseSchema<unknown, unknown, BaseIssue<unknown>>;
  requiredRejects: unknown[];
  optionalAccepts: unknown;
}

const cases: RequiredConstraintCase[] = [
  {
    name: "DateTime",
    makeSchema: (required) => getSchema(DateTimeWidget({ label: "Birthday", required })),
    requiredRejects: [null],
    optionalAccepts: null,
  },
  {
    name: "Email",
    makeSchema: (required) => getSchema(EmailWidget({ label: "Email", required })),
    requiredRejects: ["", null],
    optionalAccepts: null,
  },
  {
    name: "Input",
    makeSchema: (required) =>
      getSchema(InputWidget({ label: "Title", translated: false, required })),
    requiredRejects: ["", null],
    optionalAccepts: "",
  },
  {
    name: "Number",
    makeSchema: (required) => getSchema(NumberWidget({ label: "Age", required })),
    requiredRejects: [null],
    optionalAccepts: null,
  },
  {
    name: "Radio",
    makeSchema: (required) =>
      getSchema(
        RadioWidget({
          label: "Color",
          required,
          options: [{ label: "Red", value: "red" }],
        }),
      ),
    requiredRejects: [null],
    optionalAccepts: null,
  },
  {
    name: "Select",
    makeSchema: (required) =>
      getSchema(SelectWidget({ label: "Category", required, options: ["A"] })),
    requiredRejects: [null],
    optionalAccepts: null,
  },
  {
    name: "Slug",
    makeSchema: (required) => getSchema(SlugWidget({ label: "Slug", required })),
    requiredRejects: ["", null],
    optionalAccepts: "",
  },
];

describe.each(cases)(
  "$name widget — required constraint",
  ({ makeSchema, requiredRejects, optionalAccepts }) => {
    it("rejects absent/empty values when required and accepts them when optional", () => {
      const requiredSchema = makeSchema(true);
      for (const value of requiredRejects) {
        expect(safeParse(requiredSchema, value).success).toBe(false);
      }
      expect(safeParse(makeSchema(false), optionalAccepts).success).toBe(true);
    });
  },
);
