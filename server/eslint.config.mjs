import tseslint from "typescript-eslint";

// Run with explicit file paths: npm run lint -- src/path.ts
// No formatting rules or automatic rewrite of legacy code.
export default [
  { ignores: ["node_modules/**", "dist/**", "backups/**", "uploads/**"] },
  {
    files: ["src/**/*.ts", "scripts/**/*.ts", "test/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
    },
    rules: {
      "constructor-super": "error",
      "for-direction": "error",
      "no-async-promise-executor": "error",
      "no-constant-binary-expression": "error",
      "no-dupe-args": "error",
      "no-duplicate-case": "error",
      "no-unsafe-finally": "error",
      "use-isnan": "error",
      "valid-typeof": "error",
    },
  },
];
