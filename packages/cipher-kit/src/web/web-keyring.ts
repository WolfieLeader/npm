import { $err, $ok } from "@internal/helpers";
import type { Result } from "@internal/helpers";

import { $validateKeyringInput, $validateKeyringShape } from "~/helpers/envelope.js";
import type { KeyringInput } from "~/helpers/types.js";

import { $isWebSecretKey } from "./web-secret-key.js";
import type { WebSecretKey } from "./web-secret-key.js";

declare const __brand: unique symbol;

export type WebKeyring = {
  readonly platform: "web";
  readonly active: string;
  readonly keys: Readonly<Record<string, WebSecretKey>>;
} & { readonly [__brand]: "keyring-web" };

function $hasWebKeyringShape(x: unknown): x is WebKeyring {
  return $validateKeyringShape(x, "web", $isWebSecretKey);
}

export function $isWebKeyring(x: unknown): WebKeyring | null {
  return $hasWebKeyringShape(x) ? x : null;
}

export function $createKeyring(input: KeyringInput<WebSecretKey>): Result<{ result: WebKeyring }> {
  const validated = $validateKeyringInput(input, $isWebSecretKey, "web createKeyring");
  if (validated.error) return $err(validated.error);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- mints the brand, which has no runtime value to check
  const keyring = Object.freeze({
    platform: "web",
    active: validated.active,
    keys: validated.keys,
  }) as WebKeyring;
  return $ok({ result: keyring });
}
