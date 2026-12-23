"use strict";

/**
 * ESLint 10 uses flat configuration. Keep the existing parse-only policy for
 * JavaScript files; TypeScript is checked separately by the typecheck script.
 */
module.exports = [
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "coverage/**",
      "coverage-direct/**"
    ]
  },
  {
    files: ["**/*.js", "**/*.cjs", "**/*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module"
    },
    rules: {}
  }
];
