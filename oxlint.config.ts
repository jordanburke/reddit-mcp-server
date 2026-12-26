import functype from "ts-builds/oxlint-functype"

export default {
  ...functype,
  overrides: [
    ...functype.overrides,
    {
      // Test files - allow any types for mocking
      files: ["**/__tests__/**/*.{ts,tsx}", "**/*.test.{ts,tsx}", "**/*.spec.{ts,tsx}"],
      rules: { "typescript/no-explicit-any": "off" },
    },
  ],
}
