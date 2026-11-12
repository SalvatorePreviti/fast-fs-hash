// Generated from the project's canonical style: regenerate it rather than edit it. The formatter skips this file.
import { defineConfig } from "vite-plus";

export default defineConfig({
  "fmt": {
    "printWidth": 120,
    "tabWidth": 2,
    "useTabs": false,
    "endOfLine": "lf",
    "insertFinalNewline": true,
    "semi": true,
    "singleQuote": false,
    "jsxSingleQuote": false,
    "quoteProps": "as-needed",
    "trailingComma": "all",
    "arrowParens": "always",
    "bracketSpacing": true,
    "bracketSameLine": false,
    "proseWrap": "preserve",
    "sortImports": true,
    "ignorePatterns": [
      "vite.style.ts",
      ".clang-format",
      ".clang-tidy"
    ]
  },
  "lint": {
    "jsPlugins": [
      {
        "name": "vite-plus",
        "specifier": "vite-plus/oxlint-plugin"
      }
    ],
    "rules": {
      "vite-plus/prefer-vite-plus-imports": "error",
      "curly": [
        "error",
        "all"
      ],
      "no-lonely-if": "error",
      "no-unused-vars": "error",
      "typescript/consistent-type-imports": [
        "error",
        {
          "fixStyle": "separate-type-imports",
          "disallowTypeAnnotations": false
        }
      ],
      "typescript/explicit-member-accessibility": [
        "error",
        {
          "accessibility": "explicit"
        }
      ],
      "typescript/no-explicit-any": "error",
      "no-cond-assign": "off",
      "typescript/no-unsafe-declaration-merging": "off",
      "prefer-template": "off",
      "no-console": "off",
      "typescript/no-non-null-assertion": "off"
    },
    "options": {
      "typeAware": true,
      "typeCheck": true
    },
    "overrides": [
      {
        "files": [
          "**/*.js",
          "**/*.mjs",
          "**/*.cjs"
        ],
        "rules": {
          "typescript/explicit-member-accessibility": "off"
        }
      }
    ]
  }
});
