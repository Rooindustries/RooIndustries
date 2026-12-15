import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";

const pageOnly = "A file in tests/fixtures/browser is one function the page runs; the fixtures read it as text.";
const testFiles = "src/**/__tests__/**";

export default [
  {
    files: ["src/**/*.{js,jsx,mjs,cjs}", "app/**/*.{js,jsx,mjs,cjs}", "middleware.js"],
    ignores: [testFiles],
    linterOptions: { reportUnusedDisableDirectives: "off" },
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser, ...globals.node },
    },
    plugins: { "react-hooks": reactHooks },
    rules: {},
  },
  {
    files: ["src/**/*.jsx", "app/**/*.jsx"],
    ignores: [testFiles],
    rules: { "react-hooks/rules-of-hooks": "error" },
  },
  {
    files: ["src/lib/sectionNavigator.jsx"],
    rules: { "react-hooks/refs": "error" },
  },
  {
    files: ["scripts/**/*.{js,mjs,cjs}", "tests/**/*.{js,mjs,cjs}"],
    linterOptions: { reportUnusedDisableDirectives: "off" },
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: { ...globals.node } },
    rules: {},
  },
  {
    files: ["scripts/**/*.{js,mjs,cjs}", "tests/fixtures/**/*.{js,mjs,cjs}"],
    ignores: ["tests/fixtures/browser/**", "scripts/lib/own-channel.mjs"],
    rules: { "no-with": "error" },
  },
  {
    files: ["tests/fixtures/browser/**/*.{js,mjs,cjs}"],
    languageOptions: { sourceType: "script" },
    rules: {
      "no-restricted-globals": ["error",
        ...["process", "require", "module", "exports", "global"].map((name) => ({ name, message: pageOnly })),
      ],
      "no-restricted-properties": ["error",
        ...["globalThis", "window", "self"].flatMap((object) => ["process", "require"]
          .map((property) => ({ object, property, message: pageOnly }))),
      ],
      "no-restricted-syntax": ["error",
        ...[
          "Program > :not(ExpressionStatement)",
          "Program > :nth-child(2)",
          "Program > ExpressionStatement > :not(ArrowFunctionExpression, FunctionExpression)",
          "ImportExpression",
          "Identifier[name='arguments']",
        ].map((selector) => ({ selector, message: pageOnly })),
      ],
      "no-with": "error",
    },
  },
  {
    files: [`${testFiles}/*.{js,jsx,mjs,cjs}`],
    linterOptions: { reportUnusedDisableDirectives: "off" },
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser, ...globals.node, ...globals.jest },
    },
    rules: {},
  },
  {
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs" },
  },
];
