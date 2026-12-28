// One config for the whole repo. Packages and examples run it with `oxlint --type-aware -c ../../oxlint.config.ts .`.
// coding-kit decides the base rules. `rules` adds what this repo also enforces, and each override says why it differs.
import { defineCodingKitConfig, override } from "coding-kit";

const entryPoints = override({
  files: ["src/index.ts", "src/export.ts", "src/node/export.ts", "src/web/export.ts"],
  rules: { "oxc/no-barrel-file": "off" },
  reason: "A package's public entry re-exports its modules by design.",
});

function bitwise(reason: string): ReturnType<typeof override> {
  return override({ files: ["src/**/*.ts"], rules: { "eslint/no-bitwise": "off" }, reason });
}

// The same names are banned as globals, through globalThis and through node:util.
const sharedCodecs = override({
  files: ["src/**/*.ts"],
  excludeFiles: ["src/**/__tests__/**"],
  rules: {
    "eslint/no-restricted-globals": [
      "error",
      {
        name: "TextDecoder",
        message:
          "Use $newStrictUtf8Decoder or the codecs in @internal/helpers: a default TextDecoder drops a leading U+FEFF and replaces invalid bytes.",
      },
      {
        name: "TextEncoder",
        message: "Use textEncoder or $fromUtf8 from @internal/helpers: TextEncoder silently replaces lone surrogates.",
      },
      {
        name: "atob",
        message:
          "Use $fromBase64 or $fromBase64Url from @internal/helpers: atob is lenient and overflows on large input.",
      },
      { name: "btoa", message: "Use $toBase64 or $toBase64Url from @internal/helpers." },
    ],
    "eslint/no-restricted-properties": [
      "error",
      {
        object: "globalThis",
        property: "TextDecoder",
        message: "Use $newStrictUtf8Decoder or the codecs in @internal/helpers.",
      },
      {
        object: "globalThis",
        property: "TextEncoder",
        message: "Use textEncoder or $fromUtf8 from @internal/helpers.",
      },
      {
        object: "globalThis",
        property: "atob",
        message: "Use $fromBase64 or $fromBase64Url from @internal/helpers.",
      },
      { object: "globalThis", property: "btoa", message: "Use $toBase64 or $toBase64Url from @internal/helpers." },
    ],
    "eslint/no-restricted-imports": [
      "error",
      {
        paths: [
          {
            name: "node:util",
            importNames: ["TextDecoder", "TextEncoder"],
            message: "Use the codecs in @internal/helpers.",
          },
        ],
      },
    ],
  },
  reason: "Codecs live in @internal/helpers, so every package encodes and decodes the same strict way.",
});

// A test fails when the code breaks: assert the exact result, not just that one exists.
const WEAK_MATCHERS = {
  toBeDefined:
    "Passes for any value but undefined; assert the exact value with toBe or toStrictEqual, or its exact shape with toMatch.",
  toBeTruthy: "Passes for any truthy value; assert the exact value with toBe(true) or toStrictEqual(...).",
  toBeFalsy: 'Passes for any falsy value; assert the exact value with toBe(false), toBe(0), toBe("") or toBeNull().',
  "not.toBeUndefined": "Passes for any value but undefined; assert the exact value with toBe or toStrictEqual.",
  "not.toBeNull": "Passes for any value but null; assert the exact value with toBe or toStrictEqual.",
  "not.toThrow": "Passes for any result that does not throw; assert what the call returns or changes instead.",
  "not.toThrowError": "Passes for any result that does not throw; assert what the call returns or changes instead.",
  "resolves.toBeDefined":
    "Passes for any value but undefined; assert the exact resolved value with resolves.toBe or resolves.toStrictEqual.",
  "resolves.toBeTruthy":
    "Passes for any truthy value; assert the exact resolved value with resolves.toBe or resolves.toStrictEqual.",
  "resolves.toBeFalsy":
    "Passes for any falsy value; assert the exact resolved value with resolves.toBe or resolves.toStrictEqual.",
  "resolves.not.toBeUndefined":
    "Passes for any value but undefined; assert the exact resolved value with resolves.toBe or resolves.toStrictEqual.",
  "resolves.not.toBeNull":
    "Passes for any value but null; assert the exact resolved value with resolves.toBe or resolves.toStrictEqual.",
  "resolves.not.toThrow":
    "Passes for any promise that resolves; assert the resolved value with resolves.toBe or resolves.toStrictEqual.",
  "rejects.toBeDefined": "Passes for any rejection; assert the exact error with rejects.toThrow(message).",
  "rejects.toBeTruthy": "Passes for any truthy rejection; assert the exact error with rejects.toThrow(message).",
};

const config = defineCodingKitConfig({
  runtime: ["node"],
  style: "plain",
  schema: "none",
  kind: "cli",
  packages: {
    "packages/cipher-kit": {
      runtime: ["node", "cloudflare-workers", "browser"],
      kind: "library",
      overrides: [entryPoints, sharedCodecs, bitwise("The constant-time compare XORs bytes.")],
    },
    "packages/compress-kit": {
      runtime: ["node", "cloudflare-workers", "browser"],
      kind: "library",
      overrides: [entryPoints, sharedCodecs],
    },
    "packages/generate-certs": {
      runtime: ["node"],
      kind: "library",
      overrides: [entryPoints, sharedCodecs, bitwise("DER encoding and file permission bits are bit math.")],
    },
    "packages/get-client-ip": {
      runtime: ["node"],
      kind: "library",
      overrides: [entryPoints, sharedCodecs, bitwise("IP address and CIDR math works on bits.")],
    },
    "packages/internal-helpers": {
      runtime: ["node", "cloudflare-workers", "browser"],
      kind: "library",
      overrides: [entryPoints, bitwise("The byte and hex decoders work on bits.")],
    },
    "packages/modern-cookies": {
      runtime: ["node"],
      kind: "library",
      overrides: [entryPoints, sharedCodecs],
    },
  },
  // `local` holds this repo's own rules, in tools/lint-rules; the override below scopes them.
  jsPlugins: [{ name: "local", specifier: "./tools/lint-rules/src/index.ts" }],
  ignorePatterns: [
    { files: ["**/dist/**", "**/.turbo/**", "**/coverage/**"], reason: "Build output, caches and coverage reports." },
  ],
  rules: {
    // ── Correctness ──────────────────────────────────────────────────────────
    "typescript/require-await": "error",
    "typescript/no-non-null-assertion": "error",
    "typescript/strict-boolean-expressions": ["error", { allowNumber: false }],
    "typescript/prefer-nullish-coalescing": "error",
    "typescript/prefer-optional-chain": "error",
    "typescript/prefer-readonly": "error",
    "typescript/consistent-type-assertions": ["error", { assertionStyle: "as", objectLiteralTypeAssertions: "never" }],
    "typescript/no-dynamic-delete": "error",
    "typescript/no-invalid-void-type": "error",
    "typescript/no-extraneous-class": ["error", { allowWithDecorator: true }],
    "import/no-duplicates": "error",
    "import/no-unassigned-import": ["error", { allow: ["reflect-metadata"] }],
    "oxc/no-barrel-file": "error",
    "eslint/no-promise-executor-return": "error",
    "eslint/no-return-assign": "error",
    "eslint/no-implicit-coercion": "error",
    "eslint/no-void": "error",
    "eslint/no-param-reassign": "error",
    "eslint/no-shadow": "error",
    "eslint/radix": "error",
    "eslint/no-bitwise": "error",
    "promise/param-names": "error",
    "regexp/no-missing-g-flag": "error",
    "regexp/no-unused-capturing-group": "error",
    "unicorn/no-document-cookie": "error",
    "unicorn/prefer-type-error": "error",
    "unicorn/throw-new-error": "error",

    // ── Performance ──────────────────────────────────────────────────────────
    "eslint/no-await-in-loop": "error",
    "oxc/no-map-spread": "error",
    "typescript/prefer-includes": "error",
    "typescript/prefer-regexp-exec": "error",
    "unicorn/no-array-for-each": "error",
    "unicorn/no-useless-iterator-to-array": "error",
    "unicorn/prefer-array-flat-map": "error",
    "unicorn/prefer-array-index-of": "error",
    "unicorn/prefer-array-some": "error",
    "unicorn/prefer-math-min-max": "error",
    "unicorn/prefer-modern-math-apis": "error",
    "unicorn/prefer-regexp-test": "error",
    "unicorn/prefer-set-has": "error",
    "unicorn/prefer-string-replace-all": "error",
    "unicorn/prefer-string-slice": "error",

    // ── Size (library-sized limits) ──────────────────────────────────────────
    "eslint/max-depth": ["error", { max: 3 }],
    "eslint/max-params": ["error", { max: 4 }],
    "eslint/max-nested-callbacks": ["error", { max: 3 }],
    "eslint/max-lines-per-function": ["error", { max: 60, skipBlankLines: true, skipComments: true }],
    "eslint/max-lines": ["error", { max: 400, skipBlankLines: true, skipComments: true }],
    "unicorn/max-nested-calls": "error",

    // ── Readability and consistency ──────────────────────────────────────────
    "eslint/no-else-return": "error",
    "eslint/no-lone-blocks": "error",
    "eslint/no-lonely-if": "error",
    "eslint/no-multi-assign": "error",
    "eslint/no-negated-condition": "error",
    "eslint/no-nested-ternary": "error",
    "eslint/no-regex-spaces": "error",
    "eslint/no-unneeded-ternary": "error",
    "eslint/no-useless-computed-key": "error",
    "eslint/no-useless-concat": "error",
    "eslint/no-useless-return": "error",
    "eslint/no-warning-comments": "error",
    "eslint/one-var": ["error", "never"],
    "eslint/prefer-template": "error",
    "eslint/yoda": "error",
    "import/consistent-type-specifier-style": ["error", "prefer-top-level"],
    "oxc/branches-sharing-code": "error",
    "typescript/consistent-type-definitions": ["error", "interface"],
    "unicorn/catch-error-name": ["error", { name: "error" }],
    "unicorn/explicit-length-check": "error",
    "unicorn/filename-case": "error",
    "unicorn/no-static-only-class": "error",
    "unicorn/no-typeof-undefined": "error",
    "unicorn/no-unreadable-array-destructuring": "error",
    "unicorn/no-unreadable-iife": "error",
    "unicorn/no-useless-undefined": "error",
    "unicorn/numeric-separators-style": "error",
    "unicorn/prefer-at": "error",
    "unicorn/prefer-code-point": "error",
    "unicorn/prefer-global-this": "error",
    "unicorn/prefer-number-properties": "error",
    "unicorn/prefer-string-trim-start-end": "error",
    "unicorn/switch-case-braces": "error",
    "unicorn/text-encoding-identifier-case": "error",

    // ── Tests ────────────────────────────────────────────────────────────────
    "vitest/consistent-test-filename": [
      "error",
      {
        pattern: String.raw`(?:^|.*[\\/])__tests__[\\/][^\\/]+\.test\.ts$`,
        allTestPattern: String.raw`\.(test|spec)\.[cm]?[jt]sx?$`,
      },
    ],
    "vitest/no-test-return-statement": "error",
    "vitest/prefer-hooks-on-top": "error",
  },
  overrides: [
    override({
      files: ["**/*.{ts,mjs,cjs}"],
      rules: {
        "eslint/complexity": ["error", { max: 10 }],
        "typescript/restrict-plus-operands": [
          "error",
          {
            allowAny: false,
            allowBoolean: false,
            allowNullish: false,
            allowNumberAndString: false,
            allowRegExp: false,
          },
        ],
        "typescript/restrict-template-expressions": [
          "error",
          {
            allowAny: false,
            allowArray: false,
            allowBoolean: false,
            allowNullish: false,
            allowNumber: true,
            allowRegExp: false,
            allowNever: false,
          },
        ],
        "typescript/switch-exhaustiveness-check": [
          "error",
          { considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: true },
        ],
      },
      reason: "Small libraries that format untrusted input hold stricter limits than the kit's defaults.",
    }),
    override({
      files: ["packages/*/src/**/*.ts"],
      rules: {
        "node/no-process-env": "error",
        "import/no-default-export": "error",
        "typescript/no-unnecessary-type-parameters": "off",
      },
      reason:
        "Library source reads no environment and has named exports only. Public APIs take a caller-chosen result type (`decryptObj<T>`), and dropping it breaks callers.",
    }),
    override({
      files: ["packages/*/src/**/*.ts"],
      excludeFiles: ["**/__tests__/**"],
      rules: { "local/no-plain-secret-compare": "error" },
      reason: "Library code compares secrets, tokens, digests and signatures in constant time.",
    }),
    override({
      files: ["**/__tests__/**/*.ts"],
      rules: {
        "eslint/max-lines-per-function": "off",
        "eslint/max-lines": ["error", { max: 800, skipBlankLines: true, skipComments: true }],
        "eslint/max-nested-callbacks": "off",
        "eslint/no-await-in-loop": "off",
        "typescript/no-unsafe-type-assertion": "off",
        "typescript/consistent-type-assertions": "off",
        // Tests pass undefined on purpose to check runtime validation; this rule's autofix deletes those arguments.
        "unicorn/no-useless-undefined": "off",
        // The rule matches the whole modifier chain, so `resolves.`, `rejects.` and `toThrowError` forms are listed too.
        "vitest/no-restricted-matchers": ["error", WEAK_MATCHERS],
      },
      reason:
        "Tests are long, flat, ordered scenarios that feed malformed input through casts, and each asserts the exact result.",
    }),
    override({
      files: ["scripts/**/*.cjs"],
      rules: { "import/no-commonjs": "off", "typescript/no-require-imports": "off" },
      reason: "The smoke test checks the published CommonJS entry with require().",
    }),
    override({
      files: ["scripts/*/**"],
      rules: {
        "typescript/no-unsafe-argument": "off",
        "typescript/no-unsafe-return": "off",
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-call": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/no-unsafe-type-assertion": "off",
        "typescript/consistent-type-assertions": "off",
        "typescript/restrict-template-expressions": "off",
        "typescript/no-unnecessary-condition": "off",
        "typescript/strict-boolean-expressions": "off",
        "typescript/no-floating-promises": "off",
      },
      reason:
        "These fixtures import the packed packages, which do not resolve in the repo, so type-aware rules see `any`. `pnpm smoke` type-checks them instead.",
    }),
  ],
});

// Only `oxlint-disable` comments count, so an `eslint-disable` left by a tool or a paste hides nothing.
export default { ...config, options: { ...config.options, respectEslintDisableDirectives: false } };
