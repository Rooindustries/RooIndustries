import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";

const pageOnly = "A file in tests/fixtures/browser is one function the page runs; the fixtures read it as text.";

export default [
  {
    files: ["src/**/*.{js,jsx,mjs,cjs}", "app/**/*.{js,jsx,mjs,cjs}", "middleware.js"],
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
    files: ["src/server/api/payment/**/*.js", "src/server/api/ref/bookingEmails.js"],
    ignores: ["src/server/api/payment/providerPaymentState.js"],
    rules: {
      "no-restricted-syntax": ["error",
        ...[
          "TemplateLiteral.arguments:first-child:not(:has(TemplateElement[value.raw=/\\]\\s*\\[0\\]/]))",
          "Identifier.arguments:first-child",
        ].map((selector) => ({
          selector: `CallExpression[callee.object.name='client'][callee.property.name='fetch']:not(:has(Property[key.name='onOversized'])) > ${selector}`,
          message: "Recovery reads of several records must pass onOversized, so one large record cannot stop the run.",
        })),
      ],
    },
  },
  {
    files: ["src/**/*.jsx", "app/**/*.jsx"],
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
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs" },
  },
];
